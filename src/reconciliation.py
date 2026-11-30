from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from typing import Any

EXCLUDED_WRAPPERS = frozenset({"tax_deferred_401k_ira", "roth", "529", "credit_card"})
EXCLUDED_DOC_CATEGORIES = frozenset({"retirement_401k", "retirement_ira", "roth", "plan_529", "credit_card"})
MONTHLY_STATEMENT_CATEGORIES = frozenset({"bank_statement", "brokerage_statement"})
YEAR_END_1099_CATEGORIES = frozenset(
    {"form_1099_int", "form_1099_div", "form_1099_b", "form_1099_consolidated"}
)
_PAYSLIP_WAGE_OR_TAX_CATEGORIES = frozenset(
    {
        "wage_regular",
        "wage_imputed",
        "rsu_income",
        "taxable_wages_fed",
        "taxable_wages_ca",
        "taxable_wages_ny",
        "taxable_wages_oasdi",
        "taxable_wages_medicare",
        "pretax_401k",
        "pretax_hsa",
        "pretax_sec125",
        "pretax_commuter",
        "withholding_fed",
        "withholding_fed_extra",
        "withholding_ca",
        "withholding_ny",
        "withholding_oasdi",
        "withholding_medicare",
        "withholding_casdi",
    }
)


@dataclass
class ReconciliationReport:
    """Deterministic precedence, deduplication, and warning output for one tax year."""

    status_updates: dict[int, tuple[str, str]] = field(default_factory=dict)
    warnings: list[dict[str, Any]] = field(default_factory=list)
    metrics: dict[str, Any] = field(default_factory=dict)


def _to_date(val: Any) -> date | None:
    if isinstance(val, date):
        return val
    if isinstance(val, str) and val:
        try:
            return date.fromisoformat(val[:10])
        except ValueError:
            return None
    return None


def _is_ytd_payslip(doc: dict[str, Any], doc_items: list[dict[str, Any]]) -> bool:
    meta = doc.get("parse_metadata_json") or {}
    if "ytd_taxes_available" in meta:
        return bool(meta["ytd_taxes_available"])
    return any(item.get("amount_scope") == "ytd" for item in doc_items)


def _period_key(item: dict[str, Any], doc: dict[str, Any]) -> tuple[str, str]:
    start = _to_date(item.get("pay_period_start"))
    end = _to_date(item.get("pay_period_end"))
    if start and end:
        return (start.isoformat(), end.isoformat())
    meta = doc.get("parse_metadata_json") or {}
    lbl = str(meta.get("pay_period_label") or doc.get("id") or "")
    return (lbl, lbl)


def reconcile_tax_year(
    documents: list[dict[str, Any]],
    line_items: list[dict[str, Any]],
    accounts_by_id: dict[int, dict[str, Any]],
) -> ReconciliationReport:
    """Apply Phase 2 precedence/dedup rules across a tax year's active documents and line items."""
    report = ReconciliationReport()
    active_docs = [d for d in documents if d.get("status", "active") == "active"]
    docs_by_id: dict[str, dict[str, Any]] = {str(d["id"]): d for d in active_docs}

    items_by_doc: dict[str, list[dict[str, Any]]] = {}
    for item in line_items:
        doc_id = str(item.get("document_id") or "")
        if doc_id in docs_by_id:
            items_by_doc.setdefault(doc_id, []).append(item)

    # Initialize non-user-excluded items to active
    for item in line_items:
        item_id = item.get("id")
        if item_id is None:
            continue
        if item.get("confidence_status") == "excluded" or item.get("reconciliation_status") == "excluded_user":
            report.status_updates[int(item_id)] = (
                "excluded_user",
                str(item.get("reconciliation_note") or "Excluded manually by user"),
            )
        else:
            report.status_updates[int(item_id)] = ("active", "Included in calculations")

    # 1. Wrapper / non-taxable account exclusion
    for item in line_items:
        item_id = item.get("id")
        if item_id is None or report.status_updates.get(int(item_id), ("", ""))[0] == "excluded_user":
            continue
        doc = docs_by_id.get(str(item.get("document_id") or ""), {})
        acct = accounts_by_id.get(item.get("account_id") or doc.get("account_id") or -1, {})
        wrapper = str(acct.get("tax_wrapper") or "")
        doc_cat = str(doc.get("doc_category") or "")
        if wrapper in EXCLUDED_WRAPPERS or doc_cat in EXCLUDED_DOC_CATEGORIES:
            report.status_updates[int(item_id)] = (
                "excluded_wrapper",
                f"Excluded automatically ({wrapper or doc_cat} is non-taxable)",
            )

    # 2. Identify W-2s and Year-End 1099s
    w2_owners: set[str] = set()
    w2_categories_by_owner: dict[str, set[str]] = {}
    accounts_with_1099: set[int] = set()
    for doc in active_docs:
        cat = str(doc.get("doc_category") or "")
        if cat == "w2" and doc.get("doc_owner"):
            doc_owner = str(doc["doc_owner"])
            w2_owners.add(doc_owner)
            owner_cats = w2_categories_by_owner.setdefault(doc_owner, set())
            for wi in items_by_doc.get(str(doc["id"]), []):
                owner_cats.add(str(wi.get("category") or ""))
        if cat in YEAR_END_1099_CATEGORIES and doc.get("account_id") is not None:
            accounts_with_1099.add(int(doc["account_id"]))

    def _is_superseded_by_w2(own: str, item_cat: str) -> bool:
        if own not in w2_owners or item_cat not in _PAYSLIP_WAGE_OR_TAX_CATEGORIES:
            return False
        if item_cat in ("pretax_commuter", "withholding_casdi"):
            return item_cat in w2_categories_by_owner.get(own, set())
        return True

    # 3. Group payslips by (owner, institution)
    ytd_payslip_groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    monthly_payslip_groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    latest_primary_ytd_end_date: date | None = None

    for doc in active_docs:
        if doc.get("doc_category") != "payslip":
            continue
        doc_id = str(doc["id"])
        doc_items = items_by_doc.get(doc_id, [])
        owner = str(doc.get("doc_owner") or "user")
        inst = str(doc.get("institution") or "Employer")
        key = (owner, inst)
        if _is_ytd_payslip(doc, doc_items):
            ytd_payslip_groups.setdefault(key, []).append(doc)
        else:
            monthly_payslip_groups.setdefault(key, []).append(doc)

    # 3a. YTD Payslips (Workday): W-2 > latest YTD > older YTD / period rows
    for (owner, _inst), group_docs in ytd_payslip_groups.items():
        latest_doc_id: str | None = None
        latest_end: date | None = None
        for doc in group_docs:
            for item in items_by_doc.get(str(doc["id"]), []):
                end = _to_date(item.get("pay_period_end")) or _to_date(item.get("statement_date"))
                if end and (latest_end is None or end > latest_end):
                    latest_end = end
                    latest_doc_id = str(doc["id"])
        if latest_end and owner == "user":
            if latest_primary_ytd_end_date is None or latest_end > latest_primary_ytd_end_date:
                latest_primary_ytd_end_date = latest_end

        for doc in group_docs:
            doc_id = str(doc["id"])
            for item in items_by_doc.get(doc_id, []):
                item_id = int(item["id"])
                if report.status_updates[item_id][0].startswith("excluded"):
                    continue
                item_cat = str(item.get("category") or "")
                if _is_superseded_by_w2(owner, item_cat):
                    report.status_updates[item_id] = (
                        "superseded_by_w2",
                        "Superseded by year-end W-2 for the same person/tax year",
                    )
                    continue
                scope = str(item.get("amount_scope") or "period")
                item_end = _to_date(item.get("pay_period_end")) or _to_date(item.get("statement_date"))
                if scope == "ytd" and doc_id == latest_doc_id and (latest_end is None or item_end == latest_end):
                    report.status_updates[item_id] = (
                        "active",
                        f"Latest YTD snapshot as of {latest_end.isoformat()}" if latest_end else "Latest YTD snapshot",
                    )
                else:
                    report.status_updates[item_id] = (
                        "superseded_by_newer_ytd",
                        f"Superseded by latest YTD payslip ({latest_end.isoformat()})"
                        if latest_end
                        else "Superseded by latest YTD snapshot",
                    )

    # 3b. Monthly Payslips without YTD taxes (Cal Employee Connect)
    for (owner, inst), group_docs in monthly_payslip_groups.items():
        # Deduplicate multiple files covering the exact same pay period (keep latest parsed/created)
        docs_by_period: dict[tuple[str, str], dict[str, Any]] = {}
        for doc in group_docs:
            doc_items = items_by_doc.get(str(doc["id"]), [])
            pkey = _period_key(doc_items[0], doc) if doc_items else (str(doc["id"]), str(doc["id"]))
            docs_by_period[pkey] = doc
        winning_doc_ids = {str(d["id"]) for d in docs_by_period.values()}

        observed_months: set[tuple[int, int]] = set()
        observed_gross_sum_cents = 0
        max_ytd_gross_cents = 0
        max_ytd_period: tuple[int, int] | None = None
        doc_tax_year: int | None = None

        for doc in group_docs:
            doc_id = str(doc["id"])
            doc_tax_year = doc.get("tax_year") or doc_tax_year
            meta = doc.get("parse_metadata_json") or {}
            is_winner = doc_id in winning_doc_ids
            for item in items_by_doc.get(doc_id, []):
                item_id = int(item["id"])
                if report.status_updates[item_id][0].startswith("excluded"):
                    continue
                item_cat = str(item.get("category") or "")
                if _is_superseded_by_w2(owner, item_cat):
                    report.status_updates[item_id] = (
                        "superseded_by_w2",
                        "Superseded by year-end W-2 for the same person/tax year",
                    )
                elif not is_winner:
                    report.status_updates[item_id] = (
                        "superseded_by_newer_ytd",
                        "Duplicate statement for same monthly pay period",
                    )
                else:
                    report.status_updates[item_id] = (
                        "active",
                        "Summed period-by-period (statement omits YTD tax withheld)",
                    )

            if is_winner:
                lbl = str(meta.get("pay_period_label") or "")
                if "/" in lbl:
                    parts = lbl.split("/", 1)
                    try:
                        pm = int(parts[0])
                        py = 2000 + int(parts[1]) if len(parts[1]) == 2 else int(parts[1])
                        observed_months.add((py, pm))
                        ytd_g = int(meta.get("ytd_gross_cents") or 0)
                        if ytd_g >= max_ytd_gross_cents:
                            max_ytd_gross_cents = ytd_g
                            max_ytd_period = (py, pm)
                    except ValueError:
                        pass
                observed_gross_sum_cents += int(meta.get("gross_cents") or 0)

        # Missing month & YTD gross gap detection (only if W-2 isn't already present)
        if owner not in w2_owners and observed_months:
            target_year = doc_tax_year or max(y for y, _ in observed_months)
            max_m = max((m for y, m in observed_months if y == target_year), default=1)
            missing: list[str] = []
            # Check if Jan check shows prior Dec carryover (SCO Dec pay issues Jan 1 -> counts in new tax year)
            for doc in docs_by_period.values():
                meta = doc.get("parse_metadata_json") or {}
                if str(meta.get("pay_period_label") or "").startswith("01/"):
                    jan_gross = int(meta.get("gross_cents") or 0)
                    jan_ytd = int(meta.get("ytd_gross_cents") or 0)
                    if jan_ytd > jan_gross and (target_year - 1, 12) not in observed_months:
                        missing.append(f"12/{str(target_year - 1)[-2:]}")
            for m in range(1, max_m + 1):
                if (target_year, m) not in observed_months:
                    missing.append(f"{m:02d}/{str(target_year)[-2:]}")
            if missing:
                report.warnings.append(
                    {
                        "code": "missing_monthly_payslips",
                        "severity": "warning",
                        "title": f"Missing {inst} monthly payslips ({', '.join(missing)})",
                        "message": (
                            f"{inst} payslips do not print YTD Federal/CA tax withheld, so taxes are summed "
                            f"month-by-month. Missing periods ({', '.join(missing)}) will understate YTD income "
                            f"and tax withheld until uploaded."
                        ),
                        "details": {"owner": owner, "institution": inst, "missing_periods": missing},
                    }
                )
            gap_cents = max_ytd_gross_cents - observed_gross_sum_cents
            if max_ytd_gross_cents > 0 and gap_cents > 100:
                report.warnings.append(
                    {
                        "code": "monthly_ytd_gross_gap",
                        "severity": "warning",
                        "title": f"{inst} YTD Gross exceeds observed payslips by ${gap_cents / 100:,.2f}",
                        "message": (
                            f"Latest observed YTD Gross is ${max_ytd_gross_cents / 100:,.2f}"
                            f"{f' (as of {max_ytd_period[1]:02d}/{max_ytd_period[0]})' if max_ytd_period else ''}, "
                            f"while summed observed payslips total ${observed_gross_sum_cents / 100:,.2f}. "
                            f"Upload the missing monthly PDFs to capture the remaining withholding."
                        ),
                        "details": {
                            "owner": owner,
                            "institution": inst,
                            "ytd_gross_cents": max_ytd_gross_cents,
                            "observed_gross_cents": observed_gross_sum_cents,
                            "gap_cents": gap_cents,
                        },
                    }
                )

    # 4. 1099 > Monthly Statement superseding per account
    for doc in active_docs:
        if doc.get("doc_category") in MONTHLY_STATEMENT_CATEGORIES:
            acct_id = doc.get("account_id")
            if acct_id is not None and int(acct_id) in accounts_with_1099:
                for item in items_by_doc.get(str(doc["id"]), []):
                    item_id = int(item["id"])
                    if not report.status_updates[item_id][0].startswith("excluded"):
                        report.status_updates[item_id] = (
                            "superseded_by_1099",
                            "Superseded by year-end Form 1099 for this account",
                        )

    # 5. Shareworks vs employer payslip RSU deduplication (date-aware)
    for doc in active_docs:
        if doc.get("doc_category") != "rsu_statement":
            continue
        for item in items_by_doc.get(str(doc["id"]), []):
            item_id = int(item["id"])
            if report.status_updates[item_id][0].startswith("excluded"):
                continue
            if item.get("category") not in ("rsu_income", "rsu_withholding_total"):
                continue
            if "user" in w2_owners:
                report.status_updates[item_id] = (
                    "matched_rsu_dedup",
                    "Included in year-end employer W-2",
                )
                continue
            stmt_date = _to_date(item.get("statement_date"))
            if latest_primary_ytd_end_date is not None and stmt_date is not None and stmt_date <= latest_primary_ytd_end_date:
                report.status_updates[item_id] = (
                    "matched_rsu_dedup",
                    f"Already reflected in employer YTD payslip through {latest_primary_ytd_end_date.isoformat()}",
                )
            elif latest_primary_ytd_end_date is not None and stmt_date is not None and stmt_date > latest_primary_ytd_end_date:
                report.status_updates[item_id] = (
                    "active",
                    f"Post-latest-payslip RSU vest ({stmt_date.isoformat()} > {latest_primary_ytd_end_date.isoformat()}); "
                    "included until newer payslip syncs",
                )

    # 6. Collect document-level educational & confirmation warnings
    for doc in active_docs:
        pstatus = doc.get("parse_status")
        if pstatus == "unreadable_scan":
            report.warnings.append(
                {
                    "code": "unreadable_scan",
                    "severity": "error",
                    "title": f"Unreadable scan: {doc.get('original_filename')}",
                    "message": "PDF contains zero extractable text characters; manual entry or OCR is needed.",
                    "details": {"document_id": str(doc["id"])},
                }
            )
        elif pstatus == "needs_confirmation":
            report.warnings.append(
                {
                    "code": "needs_confirmation",
                    "severity": "info",
                    "title": f"Needs confirmation: {doc.get('original_filename')}",
                    "message": "Extracted via local LLM or prior-year return parser; review and confirm lines.",
                    "details": {"document_id": str(doc["id"])},
                }
            )
        elif pstatus == "unmatched":
            report.warnings.append(
                {
                    "code": "unmatched_document",
                    "severity": "warning",
                    "title": f"Unclassified statement: {doc.get('original_filename')}",
                    "message": "Did not match a Tier 1 parser; routed to Needs Review or eligible for Local LLM parse.",
                    "details": {"document_id": str(doc["id"])},
                }
            )

        meta = doc.get("parse_metadata_json") or {}
        if meta.get("noncovered_basis_trap"):
            report.warnings.append(
                {
                    "code": "noncovered_1099b_trap",
                    "severity": "warning",
                    "title": f"Noncovered 1099-B Basis Trap ({doc.get('original_filename')})",
                    "message": meta.get("noncovered_basis_message")
                    or "IRS-reported basis is $0.00; using informational cost basis + wash sales to avoid double taxation.",
                    "details": {
                        "document_id": str(doc["id"]),
                        "proceeds_cents": meta.get("proceeds_cents"),
                        "informational_basis_cents": meta.get("informational_basis_cents"),
                        "adjusted_gain_cents": meta.get("adjusted_gain_cents"),
                    },
                }
            )

    report.metrics["latest_primary_payslip_end"] = (
        latest_primary_ytd_end_date.isoformat() if latest_primary_ytd_end_date else None
    )
    return report
