from __future__ import annotations

import asyncio
from datetime import date, datetime
from decimal import Decimal, ROUND_HALF_UP
import logging
from typing import Any

from src.account_registry import AccountRegistry, infer_owner_from_text
from src.state_registry import normalize_state_code
from src.parsers.base import ParsedDocumentResult, ParsedLineItem
from src.parsers.registry import ParserRegistry
from src.parsers.tier2_ollama import OllamaTier2Parser
from src.reconciliation import ReconciliationReport, reconcile_tax_year

logger = logging.getLogger(__name__)


def _json_safe(value: Any) -> Any:
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, list):
        return [_json_safe(item) for item in value]
    if isinstance(value, tuple):
        return [_json_safe(item) for item in value]
    if isinstance(value, dict):
        return {str(k): _json_safe(v) for k, v in value.items()}
    return value


def _valid_tax_year(val: Any) -> int | None:
    if isinstance(val, int) and not isinstance(val, bool) and 2000 <= val <= 2099:
        return val
    return None


def _resolve_tax_year(result: ParsedDocumentResult, doc: dict[str, Any]) -> int | None:
    yr = _valid_tax_year(result.tax_year)
    if yr is not None:
        return yr
    yr = _valid_tax_year(doc.get("tax_year"))
    if yr is not None:
        return yr
    for item in result.line_items:
        for dt in (item.statement_date, item.pay_period_end, item.pay_period_start):
            if isinstance(dt, date):
                yr = _valid_tax_year(dt.year)
                if yr is not None:
                    return yr
    return None


def _line_item_to_record(
    item: ParsedLineItem,
    *,
    account_id: int | None,
    tax_year: int,
) -> dict[str, Any]:
    return {
        "account_id": account_id,
        "tax_year": tax_year,
        "page_number": item.page_number,
        "category": item.category,
        "label": item.label,
        "raw_line": item.raw_line,
        "amount_cents": item.amount_cents,
        "owner": item.owner,
        "jurisdiction": item.jurisdiction,
        "state_code": item.state_code or normalize_state_code(item.jurisdiction)
        if item.category
        in {
            "withholding_ca",
            "withholding_ny",
            "withholding_casdi",
            "withholding_state",
            "taxable_wages_ca",
            "taxable_wages_ny",
            "taxable_wages_state",
            "w2_box16_ca_wages",
            "w2_box16_ny_wages",
            "w2_box16_state_wages",
            "prior_year_ca_agi",
            "prior_year_ca_total_tax",
            "prior_year_ny_fed_agi",
            "prior_year_ny_total_tax",
        }
        or item.state_code
        else None,
        "taxable_fed": item.taxable_fed,
        "taxable_ca": item.taxable_ca,
        "taxable_ny": item.taxable_ny,
        "taxable_fica": item.taxable_fica,
        "amount_scope": item.amount_scope,
        "pay_period_start": item.pay_period_start,
        "pay_period_end": item.pay_period_end,
        "parser_tier": item.parser_tier,
        "confidence_status": item.confidence_status,
        "explanation": item.explanation,
        "statement_date": item.statement_date,
        "source_metadata_json": _json_safe(item.source_metadata or {}),
    }


class ParseService:
    """Orchestrates Tier 1/2 PDF parsing, account resolution, RSU/return seeding, and reconciliation."""

    def __init__(
        self,
        db: Any,
        parser_registry: ParserRegistry,
        ollama_parser: OllamaTier2Parser | None = None,
        account_registry: AccountRegistry | None = None,
    ) -> None:
        self.db = db
        self.parser_registry = parser_registry
        self.ollama_parser = ollama_parser
        self.account_registry = account_registry or AccountRegistry(db)

    async def parse_document(
        self,
        doc_id: str,
        *,
        use_llm: bool = False,
        reconcile_year: bool = True,
    ) -> dict[str, Any]:
        """Parse a single indexed document, persist metadata/line items, and optionally reconcile."""
        doc = await asyncio.to_thread(self.db.get_document, doc_id)
        if doc is None:
            raise LookupError(f"Document not found: {doc_id}")

        pages = await asyncio.to_thread(self.db.get_document_pages, doc_id)
        mappings = await asyncio.to_thread(self.db.list_label_mappings)

        result = await asyncio.to_thread(
            self.parser_registry.parse_document,
            pages,
            doc["original_filename"],
            extraction_status=doc["extraction_status"],
            label_mappings=mappings,
        )

        if (
            result.parse_status == "unmatched"
            and self.ollama_parser is not None
            and (use_llm or self.ollama_parser.config.llm_fallback_enabled)
        ):
            result = await self.ollama_parser.parse(
                pages,
                doc["original_filename"],
                label_mappings=mappings,
            )

        resolved_tax_year = _resolve_tax_year(result, doc)

        household_settings = (
            await asyncio.to_thread(self.db.get_household_settings)
            if callable(getattr(self.db, "get_household_settings", None))
            else None
        )
        if household_settings and result.doc_category != "tax_return":
            combined_text = "\n".join(str(p.get("raw_text") or "") for p in (pages or []))
            matched_owner = infer_owner_from_text(combined_text, household_settings)
            if matched_owner in ("user", "spouse", "joint"):
                result.doc_owner = matched_owner
                for item in result.line_items:
                    item.owner = matched_owner

        detected_states: list[str] = []
        for code in result.detected_states or []:
            norm_code = normalize_state_code(code)
            if norm_code and norm_code not in detected_states:
                detected_states.append(norm_code)
        state_evidence_cats = {
            "withholding_ca",
            "withholding_ny",
            "withholding_casdi",
            "withholding_state",
            "taxable_wages_ca",
            "taxable_wages_ny",
            "taxable_wages_state",
            "w2_box16_ca_wages",
            "w2_box16_ny_wages",
            "w2_box16_state_wages",
            "prior_year_ca_agi",
            "prior_year_ca_total_tax",
            "prior_year_ny_fed_agi",
            "prior_year_ny_total_tax",
        }
        for item in result.line_items:
            cand = normalize_state_code(item.state_code) or (
                normalize_state_code(item.jurisdiction)
                if item.category in state_evidence_cats
                else None
            )
            if cand and cand not in detected_states:
                detected_states.append(cand)
        detected_states.sort()

        account_id: int | None = None
        if (
            result.parse_status in ("parsed", "needs_confirmation")
            and result.institution
            and result.institution != "Unknown"
        ):
            acct = await asyncio.to_thread(
                self.account_registry.resolve_or_create,
                institution=result.institution,
                account_last4=result.account_last4,
                plan_number=result.plan_number,
                owner=result.doc_owner or "joint",
                tax_wrapper=result.tax_wrapper,
            )
            account_id = int(acct["id"])

        warnings = list(result.warnings)
        parse_metadata = _json_safe(dict(result.metadata or {}))
        parse_metadata.update(
            _json_safe(
                {
                    "confidence": result.confidence,
                    "warnings": warnings,
                    "arithmetic_checks": result.arithmetic_checks,
                    "suggested_folder_category": result.suggested_folder_category,
                    "suggested_filename": result.suggested_filename,
                    "account_last4": result.account_last4,
                    "plan_number": result.plan_number,
                    "tax_wrapper": result.tax_wrapper,
                    "detected_states": detected_states,
                }
            )
        )

        saved_doc = await asyncio.to_thread(
            self.db.save_document_parse,
            doc_id,
            doc_owner=result.doc_owner,
            doc_category=result.doc_category,
            institution=result.institution,
            parser_name=result.parser_name,
            parser_version=result.parser_version,
            parse_status=result.parse_status,
            parse_metadata_json=parse_metadata,
            account_id=account_id,
            tax_year=resolved_tax_year,
        )

        if resolved_tax_year is not None:
            item_records = [
                _line_item_to_record(item, account_id=account_id, tax_year=resolved_tax_year)
                for item in result.line_items
            ]
        else:
            item_records = []
            if result.line_items:
                warnings.append(
                    {
                        "code": "missing_tax_year",
                        "severity": "warning",
                        "message": "Line items were extracted but tax_year could not be determined.",
                    }
                )

        persisted_items = await asyncio.to_thread(
            self.db.replace_document_line_items,
            doc_id,
            item_records,
            preserve_overridden=True,
        )

        if result.rsu_releases:
            await self._persist_rsu_releases(doc_id, result)

        if result.doc_category == "tax_return" and resolved_tax_year is not None:
            await self._seed_prior_year_return(doc_id, resolved_tax_year, result)

        if reconcile_year and resolved_tax_year is not None:
            await self.reconcile_year(resolved_tax_year)

        return {
            "document": saved_doc or doc,
            "parse_result_summary": {
                "parser_name": result.parser_name,
                "parser_version": result.parser_version,
                "doc_category": result.doc_category,
                "doc_owner": result.doc_owner,
                "tax_year": resolved_tax_year,
                "institution": result.institution,
                "account_id": account_id,
                "confidence": result.confidence,
                "parse_status": result.parse_status,
                "suggested_folder_category": result.suggested_folder_category,
                "suggested_filename": result.suggested_filename,
            },
            "line_items_count": len(persisted_items),
            "warnings": warnings,
        }

    async def _persist_rsu_releases(self, doc_id: str, result: ParsedDocumentResult) -> None:
        existing_grants = {
            g["grant_label"]: g for g in await asyncio.to_thread(self.db.list_rsu_grants)
        }
        grant_owner = result.doc_owner if result.doc_owner in ("user", "spouse") else "user"

        for rel in result.rsu_releases:
            existing = existing_grants.get(rel.grant_label)
            grant_payload: dict[str, Any] = {
                "grant_label": rel.grant_label,
                "ticker": (existing.get("ticker") if existing else None) or str((result.metadata or {}).get("ticker") or ""),
                "owner": existing.get("owner", grant_owner) if existing else grant_owner,
                "employer": (existing.get("employer") if existing else None)
                or str((result.metadata or {}).get("employer") or ""),
                "ny_allocation_pct": existing["ny_allocation_pct"] if existing else 0,
                "ca_allocation_pct": existing["ca_allocation_pct"] if existing else 100,
                "state_allocations_json": existing.get("state_allocations_json") if existing else {},
            }
            if existing is not None:
                for opt_key in (
                    "assumed_share_price_cents",
                    "ny_workdays",
                    "total_workdays",
                    "grant_date",
                    "notes",
                ):
                    if existing.get(opt_key) is not None:
                        grant_payload[opt_key] = existing[opt_key]

            grant = await asyncio.to_thread(self.db.upsert_rsu_grant, grant_payload)
            existing_grants[rel.grant_label] = grant

            if rel.vest_fmv_cents is not None:
                actual_gross_cents = int(
                    (rel.gross_shares * Decimal(rel.vest_fmv_cents)).quantize(
                        Decimal("1"), rounding=ROUND_HALF_UP
                    )
                )
            else:
                actual_gross_cents = rel.gross_proceeds_cents

            await asyncio.to_thread(
                self.db.upsert_rsu_vest,
                {
                    "grant_id": grant["id"],
                    "vest_date": rel.vest_date,
                    "shares": rel.gross_shares,
                    "status": "vested",
                    "actual_fmv_cents": rel.vest_fmv_cents,
                    "actual_gross_cents": actual_gross_cents,
                    "tax_shares_sold": rel.tax_shares_sold,
                    "net_shares": rel.net_shares,
                    "sale_price_cents": rel.sale_price_cents,
                    "total_taxes_cents": rel.total_taxes_cents,
                    "reconciled_document_id": doc_id,
                },
            )

    async def _seed_prior_year_return(
        self,
        doc_id: str,
        tax_year: int,
        result: ParsedDocumentResult,
    ) -> None:
        existing = await asyncio.to_thread(self.db.get_prior_year_return, tax_year)
        if existing is not None and existing.get("confirmed"):
            return

        summary = (result.metadata or {}).get("prior_year_summary") or {}
        payload: dict[str, Any] = {
            "filing_status": summary.get("filing_status") or (existing.get("filing_status") if existing else "mfj"),
            "fed_agi_cents": int(summary.get("fed_agi_cents") or 0),
            "fed_total_tax_cents": int(summary.get("fed_total_tax_cents") or 0),
            "ca_agi_cents": int(summary.get("ca_agi_cents") or 0),
            "ca_total_tax_cents": int(summary.get("ca_total_tax_cents") or 0),
            "ny_agi_cents": int(summary.get("ny_agi_cents") or 0),
            "ny_total_tax_cents": int(summary.get("ny_total_tax_cents") or 0),
            "state_returns_json": summary.get("state_returns_json")
            or (existing.get("state_returns_json") if existing else {}),
            "fed_cap_loss_carryforward_cents": int(
                existing.get("fed_cap_loss_carryforward_cents") or 0
            )
            if existing
            else 0,
            "ca_cap_loss_carryforward_cents": int(
                existing.get("ca_cap_loss_carryforward_cents") or 0
            )
            if existing
            else 0,
            "source_document_id": doc_id,
            "confirmed": False,
            "notes": existing.get("notes") if existing else None,
        }
        await asyncio.to_thread(self.db.upsert_prior_year_return, tax_year, payload)

    async def parse_all_documents(
        self,
        *,
        tax_year: int | None = None,
        force: bool = False,
        use_llm: bool = False,
    ) -> dict[str, Any]:
        """Parse pending (or all if force=True) active documents and reconcile affected tax years."""
        docs = await asyncio.to_thread(
            self.db.list_documents,
            tax_year=tax_year,
            include_archived=False,
        )
        parsed = 0
        skipped = 0
        errors: list[dict[str, Any]] = []
        results: list[dict[str, Any]] = []
        affected_years: set[int] = set()

        for doc in docs:
            current_status = doc.get("parse_status") or "pending"
            should_parse = force or current_status == "pending" or (use_llm and current_status == "unmatched")
            if not should_parse:
                skipped += 1
                continue

            try:
                res = await self.parse_document(
                    doc["id"],
                    use_llm=use_llm,
                    reconcile_year=False,
                )
                parsed += 1
                results.append(res)
                resolved_yr = _valid_tax_year(
                    (res.get("parse_result_summary") or {}).get("tax_year")
                )
                if resolved_yr is not None:
                    affected_years.add(resolved_yr)
            except Exception as exc:
                logger.warning("Failed parsing document %s: %s", doc.get("id"), type(exc).__name__)
                errors.append({"document_id": doc.get("id"), "error": f"{type(exc).__name__}: {exc}"})

        if tax_year is not None and parsed > 0:
            affected_years.add(tax_year)

        for yr in sorted(affected_years):
            await self.reconcile_year(yr)

        return {
            "total": len(docs),
            "parsed": parsed,
            "skipped": skipped,
            "errors": errors,
            "reconciled_years": sorted(affected_years),
            "results": results,
        }

    async def reconcile_year(self, tax_year: int) -> ReconciliationReport:
        """Re-run deterministic reconciliation across all active docs and line items for tax_year."""
        docs = await asyncio.to_thread(
            self.db.list_documents,
            tax_year=tax_year,
            include_archived=False,
        )
        items = await asyncio.to_thread(
            self.db.list_line_items,
            tax_year=tax_year,
            active_docs_only=True,
        )
        accounts = await asyncio.to_thread(self.db.list_accounts, active_only=False)
        accounts_by_id = {int(a["id"]): a for a in accounts}

        report = await asyncio.to_thread(reconcile_tax_year, docs, items, accounts_by_id)
        if report.status_updates:
            await asyncio.to_thread(
                self.db.update_line_item_reconciliation,
                report.status_updates,
            )
        return report
