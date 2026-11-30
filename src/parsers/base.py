from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from typing import Any

_MONEY_CLEAN_RE = re.compile(r"^\(?([+-]?)\$?([\d,]*\.?\d+)(-?)\)?$")
_US_DATE_RE = re.compile(r"^\s*(\d{1,2})/(\d{1,2})/(\d{2}|\d{4})\s*$")
_WS_RE = re.compile(r"\s+")


def normalize_ws(text: str) -> str:
    """Collapse arbitrary whitespace runs into single spaces and strip ends."""
    return _WS_RE.sub(" ", text or "").strip()


def normalize_cid_text(text: str) -> str:
    """Replace common PDF CID font artifacts (e.g., (cid:151) em-dash, (cid:147)/(cid:148) quotes)."""
    if not text:
        return ""
    return (
        text.replace("(cid:151)", "—")
        .replace("(cid:150)", "-")
        .replace("(cid:147)", '"')
        .replace("(cid:148)", '"')
    )


def parse_dollars_to_cents(raw: str) -> int:
    """Parse dollar strings including commas, parens, leading or trailing minus into integer cents."""
    if not isinstance(raw, str):
        raise ValueError(f"Expected string currency amount, got {type(raw).__name__}")
    cleaned = raw.strip().replace(" ", "")
    if not cleaned:
        raise ValueError("Empty currency string")

    is_paren_negative = cleaned.startswith("(") and cleaned.endswith(")")
    match = _MONEY_CLEAN_RE.match(cleaned)
    if not match:
        raise ValueError(f"Unrecognized currency format: {raw!r}")

    leading_sign, number_part, trailing_sign = match.groups()
    if number_part.startswith("."):
        number_part = "0" + number_part
    number_part = number_part.replace(",", "")
    try:
        dec = Decimal(number_part)
    except InvalidOperation as exc:
        raise ValueError(f"Invalid numeric currency value: {raw!r}") from exc

    cents = int((dec * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    negative = is_paren_negative or leading_sign == "-" or trailing_sign == "-"
    return -cents if negative and cents != 0 else cents


def parse_us_date(raw: str) -> date | None:
    """Parse MM/DD/YYYY or MM/DD/YY strings into a date object."""
    if not isinstance(raw, str):
        return None
    match = _US_DATE_RE.match(raw)
    if not match:
        return None
    month = int(match.group(1))
    day = int(match.group(2))
    year = int(match.group(3))
    if year < 100:
        year += 2000 if year <= 79 else 1900
    try:
        return date(year, month, day)
    except ValueError:
        return None


@dataclass
class ParsedLineItem:
    """Single extracted financial line item with full PDF provenance and taxability metadata."""

    page_number: int | None
    category: str
    label: str
    raw_line: str
    amount_cents: int
    owner: str
    jurisdiction: str = "all"
    state_code: str | None = None
    taxable_fed: bool = True
    taxable_ca: bool = True
    taxable_ny: bool = False
    taxable_fica: bool = False
    amount_scope: str = "period"
    statement_date: date | None = None
    pay_period_start: date | None = None
    pay_period_end: date | None = None
    parser_tier: str = "tier1"
    confidence_status: str = "confirmed"
    explanation: str = ""
    source_metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class ParsedRsuRelease:
    """Individual Shareworks RSU vest/release row tied to a grant ID."""

    grant_label: str
    vest_date: date
    settlement_date: date | None
    gross_shares: Decimal
    tax_shares_sold: Decimal
    net_shares: Decimal
    vest_fmv_cents: int | None
    sale_price_cents: int | None
    gross_proceeds_cents: int
    total_taxes_cents: int
    page_number: int


@dataclass
class ParsedDocumentResult:
    """Structured output returned by any Tier 1 or Tier 2 statement parser."""

    parser_name: str
    parser_version: str
    doc_category: str
    doc_owner: str | None
    tax_year: int | None
    institution: str
    account_last4: str = ""
    plan_number: str = ""
    tax_wrapper: str = "taxable"
    confidence: float = 0.0
    parse_status: str = "parsed"
    line_items: list[ParsedLineItem] = field(default_factory=list)
    rsu_releases: list[ParsedRsuRelease] = field(default_factory=list)
    detected_states: list[str] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)
    warnings: list[dict[str, Any]] = field(default_factory=list)
    arithmetic_checks: list[dict[str, Any]] = field(default_factory=list)
    suggested_folder_category: str = "Needs Review"
    suggested_filename: str | None = None


def apply_label_mapping(
    institution: str,
    raw_label: str,
    item: ParsedLineItem,
    mappings: list[dict[str, Any]] | None,
) -> ParsedLineItem:
    """Apply user-saved institution+label classification overrides if configured."""
    if not mappings:
        return item
    inst_norm = institution.strip().lower()
    lbl_norm = raw_label.strip().lower()
    for mapping in mappings:
        if (
            str(mapping.get("institution") or "").strip().lower() == inst_norm
            and str(mapping.get("raw_label") or "").strip().lower() == lbl_norm
        ):
            item.category = str(mapping["mapped_category"])
            item.taxable_fed = bool(mapping["taxable_fed"])
            item.taxable_ca = bool(mapping["taxable_ca"])
            item.taxable_ny = bool(mapping["taxable_ny"])
            item.taxable_fica = bool(mapping.get("taxable_fica", False))
            custom_expl = str(mapping.get("explanation") or "").strip()
            if custom_expl:
                item.explanation = custom_expl
            item.source_metadata["custom_label_mapping_id"] = mapping.get("id")
            break
    return item


class BaseParser:
    """Abstract base interface for deterministic Tier 1 PDF parsers."""

    name: str = "base"
    version: str = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        """Return match confidence in [0.0, 1.0]."""
        raise NotImplementedError

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        """Extract line items, metadata, arithmetic checks, and auto-filing hints."""
        raise NotImplementedError
