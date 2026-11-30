from __future__ import annotations

from datetime import date
import re
from typing import Any

from src.account_registry import infer_owner_from_text
from src.parsers.base import (
    BaseParser,
    ParsedDocumentResult,
    ParsedLineItem,
    apply_label_mapping,
    normalize_cid_text,
    parse_dollars_to_cents,
    parse_us_date,
)

_MONEY_RE = r"(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)"
_MONTH_MAP: dict[str, int] = {
    "january": 1,
    "jan": 1,
    "february": 2,
    "feb": 2,
    "march": 3,
    "mar": 3,
    "april": 4,
    "apr": 4,
    "may": 5,
    "june": 6,
    "jun": 6,
    "july": 7,
    "jul": 7,
    "august": 8,
    "aug": 8,
    "september": 9,
    "sep": 9,
    "sept": 9,
    "october": 10,
    "oct": 10,
    "november": 11,
    "nov": 11,
    "december": 12,
    "dec": 12,
}


def _normalized_text(pages: list[dict[str, Any]]) -> str:
    return "\n".join(normalize_cid_text(str(p.get("raw_text") or "")) for p in pages)


def _extract_items_from_specs(
    text: str,
    *,
    institution: str,
    owner: str,
    page_number: int,
    statement_date: date | None,
    period_start: date | None,
    period_end: date | None,
    specs: list[tuple[str, str, str, str]],
    label_mappings: list[dict[str, Any]] | None,
) -> list[ParsedLineItem]:
    items: list[ParsedLineItem] = []
    for pat, cat, lbl, expl in specs:
        m = re.search(pat, text, re.IGNORECASE | re.MULTILINE)
        if not m:
            continue
        amt = parse_dollars_to_cents(m.group(1))
        item = ParsedLineItem(
            page_number=page_number,
            category=cat,
            label=lbl,
            raw_line=m.group(0).strip(),
            amount_cents=amt,
            owner=owner,
            jurisdiction="all",
            taxable_fed=False,
            taxable_ca=False,
            taxable_ny=False,
            taxable_fica=False,
            amount_scope="informational",
            statement_date=statement_date,
            pay_period_start=period_start,
            pay_period_end=period_end,
            explanation=expl,
        )
        items.append(apply_label_mapping(institution, lbl, item, label_mappings))
    return items


class FidelityNetBenefits401kParser(BaseParser):
    """Deterministic Tier 1 parser for Fidelity NetBenefits 401(k) quarterly statements."""

    name = "fidelity_netbenefits_401k"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        lower = _normalized_text(pages).lower()
        if "fidelity netbenefits" in lower and "401(k) plan" in lower:
            return 0.98
        return 0.0

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        full_text = _normalized_text(pages)
        owner = infer_owner_from_text(full_text) or "user"

        m_last4 = re.search(r"Account\s*(?:Number|No\.?|#)?[:\s]*\*+(\d{4})\b", full_text, re.IGNORECASE)
        account_last4 = m_last4.group(1) if m_last4 else ""

        m_period = re.search(
            r"Statement\s+Period:\s*(\d{1,2}/\d{1,2}/\d{2,4})\s*(?:to|[-—–])\s*(\d{1,2}/\d{1,2}/\d{2,4})",
            full_text,
            re.IGNORECASE,
        )
        period_start = parse_us_date(m_period.group(1)) if m_period else None
        period_end = parse_us_date(m_period.group(2)) if m_period else None
        tax_year = period_end.year if period_end else None
        quarter = ((period_end.month - 1) // 3 + 1) if period_end else None

        specs = [
            (
                rf"Your\s+Contributions[^\n$+-]*{_MONEY_RE}",
                "retirement_contribution",
                "401(k) Your Contributions",
                "Tax-deferred 401(k) employee contributions (already reflected on payslip/W-2; excluded as standalone income).",
            ),
            (
                rf"Employer\s+Contributions[^\n$+-]*{_MONEY_RE}",
                "retirement_contribution",
                "401(k) Employer Contributions",
                "Non-taxable employer 401(k) matching/profit-sharing contributions inside tax-deferred wrapper.",
            ),
            (
                rf"Change\s+in\s+Market\s+Value[^\n$+-]*{_MONEY_RE}",
                "retirement_contribution",
                "401(k) Change in Market Value",
                "Unrealized market value change inside tax-deferred 401(k); non-taxable in current year.",
            ),
            (
                rf"Ending\s+Balance[^\n$+-]*{_MONEY_RE}",
                "retirement_balance",
                "401(k) Ending Balance",
                "Tax-deferred 401(k) account ending balance (informational only).",
            ),
        ]
        page_num = int(pages[0].get("page_number") or 1) if pages else 1
        items = _extract_items_from_specs(
            full_text,
            institution="Fidelity NetBenefits",
            owner=owner,
            page_number=page_num,
            statement_date=period_end,
            period_start=period_start,
            period_end=period_end,
            specs=specs,
            label_mappings=label_mappings,
        )

        if tax_year and quarter:
            suggested_filename = f"Fidelity 401k - {tax_year} Q{quarter} Statement.pdf"
        elif period_end:
            suggested_filename = f"Fidelity 401k - {period_end.isoformat()} Statement.pdf"
        else:
            suggested_filename = "Fidelity 401k - Statement.pdf"

        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="retirement_401k",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Fidelity NetBenefits",
            account_last4=account_last4,
            tax_wrapper="tax_deferred_401k_ira",
            confidence=0.98,
            parse_status="parsed",
            line_items=items,
            metadata={"quarter": quarter},
            suggested_folder_category="Brokerage",
            suggested_filename=suggested_filename,
        )


class AppleCardStatementParser(BaseParser):
    """Deterministic Tier 1 parser for Apple Card (Goldman Sachs Bank USA) monthly statements."""

    name = "apple_card_statement"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        lower = _normalized_text(pages).lower()
        if "apple card" in lower and "goldman sachs bank usa" in lower and "form 1099-int" not in lower:
            return 0.98
        return 0.0

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        full_text = _normalized_text(pages)
        inferred = infer_owner_from_text(full_text)
        owner = "joint" if ("apple card co-owners" in full_text.lower() or inferred == "joint") else (inferred or "user")

        period_start, period_end, year_month = self._extract_statement_month(full_text)
        tax_year = int(year_month[:4]) if year_month else None

        specs = [
            (
                rf"(?<!Previous\s)\bTotal\s+Balance[^\n$+-]*{_MONEY_RE}",
                "credit_card_balance",
                "Apple Card Total Balance",
                "Credit card statement balance (non-taxable liability; informational only).",
            ),
            (
                rf"Total\s+payments\s+for\s+this\s+period[^\n$+-]*{_MONEY_RE}",
                "credit_card_payment",
                "Apple Card Period Payments",
                "Credit card payments made during statement period (non-taxable).",
            ),
            (
                rf"Total\s+charges,\s+credits,\s+and\s+returns\s+for\s+this\s+period[^\n$+-]*{_MONEY_RE}",
                "credit_card_charges",
                "Apple Card Period Charges & Credits",
                "Credit card purchases, credits, and returns (non-taxable personal spending).",
            ),
            (
                rf"Total\s+Daily\s+Cash(?:\s+to\s+account)?[^\n$+-]*{_MONEY_RE}",
                "credit_card_daily_cash",
                "Apple Card Daily Cash",
                "Apple Card Daily Cash is a non-taxable purchase rebate/price adjustment per IRS Rev. Rul. 76-96.",
            ),
        ]
        page_num = int(pages[0].get("page_number") or 1) if pages else 1
        items = _extract_items_from_specs(
            full_text,
            institution="Apple Card",
            owner=owner,
            page_number=page_num,
            statement_date=period_end,
            period_start=period_start,
            period_end=period_end,
            specs=specs,
            label_mappings=label_mappings,
        )

        suggested_filename = (
            f"Apple Card - {year_month} Statement.pdf" if year_month else "Apple Card - Statement.pdf"
        )
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="credit_card",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Apple Card",
            tax_wrapper="credit_card",
            confidence=0.98,
            parse_status="parsed",
            line_items=items,
            metadata={"statement_month": year_month},
            suggested_folder_category="Credit Cards",
            suggested_filename=suggested_filename,
        )

    def _extract_statement_month(self, text: str) -> tuple[date | None, date | None, str | None]:
        m_num = re.search(
            r"(?:Statement\s+Period[:\s]*)?(\d{1,2}/\d{1,2}/\d{2,4})\s*(?:to|[-—–])\s*(\d{1,2}/\d{1,2}/\d{2,4})",
            text,
            re.IGNORECASE,
        )
        if m_num:
            start_dt = parse_us_date(m_num.group(1))
            end_dt = parse_us_date(m_num.group(2))
            if end_dt:
                return start_dt, end_dt, f"{end_dt.year:04d}-{end_dt.month:02d}"

        m_named = re.search(
            r"([A-Za-z]+)\s+\d{1,2}\s*[—–-]\s*([A-Za-z]+)\s+\d{1,2},?\s*(20\d{2})",
            text,
            re.IGNORECASE,
        )
        if m_named:
            mon = _MONTH_MAP.get(m_named.group(2).lower())
            yr = int(m_named.group(3))
            if mon:
                return None, None, f"{yr:04d}-{mon:02d}"

        m_mon_yr = re.search(
            r"\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b",
            text,
            re.IGNORECASE,
        )
        if m_mon_yr:
            mon = _MONTH_MAP.get(m_mon_yr.group(1).lower())
            yr = int(m_mon_yr.group(2))
            if mon:
                return None, None, f"{yr:04d}-{mon:02d}"

        return None, None, None
