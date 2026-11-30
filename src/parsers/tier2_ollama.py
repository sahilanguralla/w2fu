from __future__ import annotations

import asyncio
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import math
from pathlib import Path
import re
from typing import Any

import aiohttp

from src.config import AppConfig
from src.parsers.base import (
    ParsedDocumentResult,
    ParsedLineItem,
    apply_label_mapping,
    normalize_ws,
    parse_dollars_to_cents,
)
from src.security import strip_pii_for_llm

ALLOWED_TIER2_CATEGORIES: frozenset[str] = frozenset(
    {
        "wage_regular",
        "rsu_income",
        "interest_taxable",
        "interest_us_treasury",
        "interest_tax_exempt",
        "dividend_ordinary",
        "dividend_qualified",
        "cap_gain_short_term",
        "cap_gain_long_term",
        "pretax_401k",
        "pretax_hsa",
        "pretax_sec125",
        "withholding_fed",
        "withholding_ca",
        "withholding_ny",
        "other_informational",
    }
)

_ALLOWED_OWNERS: frozenset[str] = frozenset({"user", "spouse", "joint"})
_MAX_PAGES = 8
_MAX_CHARS_PER_PAGE = 4000
_ARITHMETIC_TOLERANCE_CENTS = 100
_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)

_SYSTEM_PROMPT = (
    "You are a strict financial and tax document parser. "
    "Return ONLY valid JSON matching this exact schema:\n"
    "{\n"
    '  "tax_year": int | null,\n'
    '  "doc_category": str,\n'
    '  "doc_owner": "user" | "spouse" | "joint" | null,\n'
    '  "institution": str,\n'
    '  "summary_total_dollars": float | null,\n'
    '  "line_items": [\n'
    "    {\n"
    '      "page_number": int,\n'
    '      "category": str,\n'
    '      "label": str,\n'
    '      "raw_line": str,\n'
    '      "amount_dollars": float,\n'
    '      "taxable_fed": bool,\n'
    '      "taxable_ca": bool,\n'
    '      "taxable_ny": bool,\n'
    '      "taxable_fica": bool,\n'
    '      "explanation": str\n'
    "    }\n"
    "  ]\n"
    "}\n"
    "Allowed category values: "
    + ", ".join(sorted(ALLOWED_TIER2_CATEGORIES))
    + ".\n"
    "CRITICAL: Every raw_line MUST be copied verbatim from the provided page text. "
    "Never alter any digit or amount, and never invent lines."
)


def _sanitize_error_message(error: Exception | str) -> str:
    """Strip URLs, PII, and excessive length from error text before returning to callers."""
    raw = str(error) if not isinstance(error, str) else error
    collapsed = normalize_ws(raw)
    without_urls = _URL_RE.sub("[REDACTED_URL]", collapsed)
    without_pii = strip_pii_for_llm(without_urls)
    if not without_pii:
        return "Tier 2 Ollama request failed."
    return without_pii[:240]


def _parse_dollars_value_to_cents(value: Any) -> int:
    """Convert a JSON numeric or dollar string amount into integer cents."""
    if isinstance(value, bool) or value is None:
        raise ValueError("Invalid dollar amount")
    if isinstance(value, int):
        return value * 100
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("Non-finite dollar amount")
        try:
            dec = Decimal(str(value))
        except InvalidOperation as exc:
            raise ValueError("Invalid float dollar amount") from exc
        return int((dec * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if isinstance(value, str):
        return parse_dollars_to_cents(value)
    raise ValueError(f"Unsupported dollar amount type: {type(value).__name__}")


def _is_verbatim_quote(raw_line: Any, page_text: str) -> bool:
    """Verify raw_line appears verbatim (or single-line whitespace-normalized) in page_text."""
    if not isinstance(raw_line, str):
        return False
    quote = raw_line.strip()
    if not quote:
        return False
    if quote in page_text:
        return True
    if "\n" in quote or "\r" in quote:
        return False
    norm_quote = normalize_ws(quote)
    if not norm_quote:
        return False
    return any(norm_quote in normalize_ws(line) for line in page_text.splitlines())


def _extract_masked_pages(pages: list[dict[str, Any]]) -> dict[int, str]:
    """Redact PII and cap page count and per-page character length before LLM prompting."""
    masked_by_page: dict[int, str] = {}
    for idx, page in enumerate(pages[:_MAX_PAGES], start=1):
        if not isinstance(page, dict):
            continue
        raw_page_num = page.get("page_number")
        page_num = (
            raw_page_num
            if isinstance(raw_page_num, int) and not isinstance(raw_page_num, bool) and raw_page_num > 0
            else idx
        )
        raw_text = str(page.get("raw_text") or "")
        masked_text = strip_pii_for_llm(raw_text)[:_MAX_CHARS_PER_PAGE]
        masked_by_page[page_num] = masked_text
    return masked_by_page


def _build_user_prompt(filename: str, masked_by_page: dict[int, str]) -> str:
    """Construct the redacted user prompt containing capped document pages."""
    safe_filename = strip_pii_for_llm(Path(filename or "document.pdf").name)[:120]
    sections = [f"Filename: {safe_filename}"]
    for page_num, text in masked_by_page.items():
        sections.append(f"--- PAGE {page_num} ---\n{text}")
    return "\n\n".join(sections)


def _error_result(message: str, *, code: str = "tier2_error") -> ParsedDocumentResult:
    return ParsedDocumentResult(
        parser_name="tier2_ollama",
        parser_version="1.0",
        doc_category="unclassified",
        doc_owner=None,
        tax_year=None,
        institution="Unknown",
        confidence=0.0,
        parse_status="error",
        warnings=[
            {
                "code": code,
                "severity": "error",
                "message": _sanitize_error_message(message),
            }
        ],
    )


class OllamaTier2Parser:
    """Tier 2 local Ollama fallback parser with strict PII redaction and quote verification."""

    name: str = "tier2_ollama"
    version: str = "1.0"

    def __init__(self, config: AppConfig, *, timeout_seconds: int = 90) -> None:
        if timeout_seconds <= 0:
            raise ValueError("timeout_seconds must be positive")
        self.config = config
        self.timeout_seconds = int(timeout_seconds)

    async def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        """Extract structured tax line items via local Ollama when Tier 1 parsers do not match."""
        if not self.config.llm_fallback_enabled:
            return ParsedDocumentResult(
                parser_name=self.name,
                parser_version=self.version,
                doc_category="unclassified",
                doc_owner=None,
                tax_year=None,
                institution="Unknown",
                confidence=0.0,
                parse_status="unmatched",
                warnings=[
                    {
                        "code": "llm_disabled",
                        "severity": "info",
                        "message": "Tier 2 local LLM fallback is disabled.",
                    }
                ],
            )

        masked_by_page = _extract_masked_pages(pages)
        if not masked_by_page or not any(text.strip() for text in masked_by_page.values()):
            return ParsedDocumentResult(
                parser_name=self.name,
                parser_version=self.version,
                doc_category="unclassified",
                doc_owner=None,
                tax_year=None,
                institution="Unknown",
                confidence=0.0,
                parse_status="unmatched",
                warnings=[
                    {
                        "code": "empty_document_text",
                        "severity": "info",
                        "message": "No extractable text available for Tier 2 LLM parsing.",
                    }
                ],
            )

        request_payload = {
            "model": self.config.llm_fallback_model,
            "stream": False,
            "format": "json",
            "keep_alive": self.config.ollama_keep_alive,
            "options": {"temperature": 0},
            "messages": [
                {"role": "system", "content": _SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": _build_user_prompt(filename, masked_by_page),
                },
            ],
        }

        endpoint = f"{self.config.ollama_base_url.rstrip('/')}/api/chat"
        timeout = aiohttp.ClientTimeout(total=self.timeout_seconds)

        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(endpoint, json=request_payload) as resp:
                    if resp.status >= 400:
                        body_preview = await resp.text()
                        return _error_result(
                            f"Ollama returned HTTP {resp.status}: {body_preview}",
                            code="tier2_http_error",
                        )
                    envelope = await resp.json(content_type=None)
        except (asyncio.TimeoutError, aiohttp.ClientError, json.JSONDecodeError, ValueError) as exc:
            return _error_result(f"Ollama request error: {exc}")
        except Exception as exc:  # pragma: no cover - defensive boundary
            return _error_result(f"Unexpected Tier 2 error: {exc}")

        parsed_payload = self._extract_json_payload(envelope)
        if parsed_payload is None:
            return _error_result(
                "Ollama returned malformed or non-JSON response content.",
                code="tier2_invalid_json",
            )

        return self._validate_and_build_result(
            parsed_payload,
            masked_by_page=masked_by_page,
            label_mappings=label_mappings,
        )

    def _extract_json_payload(self, envelope: Any) -> dict[str, Any] | None:
        """Decode the assistant JSON content from an Ollama /api/chat response envelope."""
        if not isinstance(envelope, dict):
            return None
        message = envelope.get("message")
        if not isinstance(message, dict):
            return None
        content = message.get("content")
        if isinstance(content, dict):
            return content
        if not isinstance(content, str):
            return None
        try:
            decoded = json.loads(content)
        except json.JSONDecodeError:
            return None
        return decoded if isinstance(decoded, dict) else None

    def _validate_and_build_result(
        self,
        payload: dict[str, Any],
        *,
        masked_by_page: dict[int, str],
        label_mappings: list[dict[str, Any]] | None,
    ) -> ParsedDocumentResult:
        raw_line_items = payload.get("line_items")
        if raw_line_items is None:
            raw_line_items = []
        if not isinstance(raw_line_items, list):
            return _error_result(
                "Ollama JSON 'line_items' field must be a list.",
                code="tier2_invalid_schema",
            )

        raw_tax_year = payload.get("tax_year")
        tax_year: int | None = None
        if (
            isinstance(raw_tax_year, int)
            and not isinstance(raw_tax_year, bool)
            and 1990 <= raw_tax_year <= 2100
        ):
            tax_year = raw_tax_year

        raw_doc_category = payload.get("doc_category")
        doc_category = (
            raw_doc_category.strip()
            if isinstance(raw_doc_category, str) and raw_doc_category.strip()
            else "unclassified"
        )

        raw_doc_owner = payload.get("doc_owner")
        doc_owner = raw_doc_owner if raw_doc_owner in _ALLOWED_OWNERS else None
        item_owner = doc_owner if doc_owner is not None else "joint"

        raw_institution = payload.get("institution")
        institution = (
            raw_institution.strip()
            if isinstance(raw_institution, str) and raw_institution.strip()
            else "Unknown"
        )

        warnings: list[dict[str, Any]] = []
        summary_total_cents: int | None = None
        raw_summary = payload.get("summary_total_dollars")
        if raw_summary is not None:
            try:
                summary_total_cents = _parse_dollars_value_to_cents(raw_summary)
            except ValueError:
                warnings.append(
                    {
                        "code": "invalid_summary_total",
                        "severity": "warning",
                        "message": "Ignored invalid summary_total_dollars from Tier 2 output.",
                    }
                )

        accepted_items: list[ParsedLineItem] = []
        for idx, raw_item in enumerate(raw_line_items):
            item = self._validate_single_item(
                idx,
                raw_item,
                masked_by_page=masked_by_page,
                institution=institution,
                item_owner=item_owner,
                label_mappings=label_mappings,
                warnings=warnings,
            )
            if item is not None:
                accepted_items.append(item)

        arithmetic_checks: list[dict[str, Any]] = []
        if summary_total_cents is not None:
            items_sum_cents = sum(item.amount_cents for item in accepted_items)
            diff_cents = abs(items_sum_cents - summary_total_cents)
            passed = diff_cents <= _ARITHMETIC_TOLERANCE_CENTS
            arithmetic_checks.append(
                {
                    "check": "tier2_summary_total",
                    "expected_cents": summary_total_cents,
                    "actual_cents": items_sum_cents,
                    "diff_cents": diff_cents,
                    "passed": passed,
                }
            )
            if not passed:
                warnings.append(
                    {
                        "code": "tier2_arithmetic_mismatch",
                        "severity": "warning",
                        "message": (
                            f"Tier 2 extracted items sum to {items_sum_cents} cents, "
                            f"differing from summary_total ({summary_total_cents} cents) "
                            f"by {diff_cents} cents."
                        ),
                    }
                )

        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category=doc_category,
            doc_owner=doc_owner,
            tax_year=tax_year,
            institution=institution,
            confidence=0.6 if accepted_items else 0.0,
            parse_status="needs_confirmation",
            line_items=accepted_items,
            warnings=warnings,
            arithmetic_checks=arithmetic_checks,
            metadata={"model": self.config.llm_fallback_model},
        )

    def _validate_single_item(
        self,
        idx: int,
        raw_item: Any,
        *,
        masked_by_page: dict[int, str],
        institution: str,
        item_owner: str,
        label_mappings: list[dict[str, Any]] | None,
        warnings: list[dict[str, Any]],
    ) -> ParsedLineItem | None:
        """Validate one LLM-extracted line item against quote, amount, and category rules."""
        if not isinstance(raw_item, dict):
            warnings.append(
                {
                    "code": "invalid_line_item_dropped",
                    "severity": "warning",
                    "message": f"Dropped non-object Tier 2 line item at index {idx}.",
                }
            )
            return None

        page_num = raw_item.get("page_number")
        if (
            not isinstance(page_num, int)
            or isinstance(page_num, bool)
            or page_num not in masked_by_page
        ):
            warnings.append(
                {
                    "code": "hallucinated_quote_rejected",
                    "severity": "warning",
                    "message": f"Rejected Tier 2 item at index {idx}: invalid page_number {page_num!r}.",
                }
            )
            return None

        raw_line = raw_item.get("raw_line")
        if not _is_verbatim_quote(raw_line, masked_by_page[page_num]):
            warnings.append(
                {
                    "code": "hallucinated_quote_rejected",
                    "severity": "warning",
                    "message": (
                        f"Rejected Tier 2 item on page {page_num}: raw_line was not "
                        "found verbatim in masked page text."
                    ),
                }
            )
            return None

        try:
            amount_cents = _parse_dollars_value_to_cents(raw_item.get("amount_dollars"))
        except ValueError:
            warnings.append(
                {
                    "code": "invalid_amount_rejected",
                    "severity": "warning",
                    "message": f"Rejected Tier 2 item on page {page_num}: invalid amount_dollars.",
                }
            )
            return None

        raw_category = raw_item.get("category")
        if isinstance(raw_category, str) and raw_category.strip() in ALLOWED_TIER2_CATEGORIES:
            category = raw_category.strip()
        else:
            category = "other_informational"
            warnings.append(
                {
                    "code": "unknown_category_coerced",
                    "severity": "warning",
                    "message": (
                        f"Unknown Tier 2 category {raw_category!r} coerced to "
                        "'other_informational'."
                    ),
                }
            )

        raw_label = raw_item.get("label")
        label = (
            raw_label.strip()
            if isinstance(raw_label, str) and raw_label.strip()
            else str(raw_line).strip()[:80]
        )
        explanation = (
            raw_item.get("explanation").strip()
            if isinstance(raw_item.get("explanation"), str)
            else ""
        )

        item = ParsedLineItem(
            page_number=page_num,
            category=category,
            label=label,
            raw_line=str(raw_line).strip(),
            amount_cents=amount_cents,
            owner=item_owner,
            taxable_fed=bool(raw_item.get("taxable_fed"))
            if isinstance(raw_item.get("taxable_fed"), bool)
            else False,
            taxable_ca=bool(raw_item.get("taxable_ca"))
            if isinstance(raw_item.get("taxable_ca"), bool)
            else False,
            taxable_ny=bool(raw_item.get("taxable_ny"))
            if isinstance(raw_item.get("taxable_ny"), bool)
            else False,
            taxable_fica=bool(raw_item.get("taxable_fica"))
            if isinstance(raw_item.get("taxable_fica"), bool)
            else False,
            parser_tier="tier2",
            confidence_status="needs_confirmation",
            explanation=explanation,
            source_metadata={"model": self.config.llm_fallback_model},
        )
        apply_label_mapping(institution, label, item, label_mappings)
        item.parser_tier = "tier2"
        item.confidence_status = "needs_confirmation"
        return item
