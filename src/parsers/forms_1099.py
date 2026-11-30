from __future__ import annotations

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
)

_MONEY_RE = r"(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)"
_YEAR_RE = re.compile(r"\b(20\d{2})\b")


def _normalized_pages(pages: list[dict[str, Any]]) -> list[tuple[int, str]]:
    out: list[tuple[int, str]] = []
    for idx, page in enumerate(pages, start=1):
        pnum = int(page.get("page_number") or idx)
        raw = normalize_cid_text(str(page.get("raw_text") or ""))
        # Normalize split "F orm" produced by some PDF extractors (e.g. Fidelity)
        raw = re.sub(r"\bF\s+orm\b", "Form", raw)
        out.append((pnum, raw))
    return out


def _extract_tax_year(text: str) -> int | None:
    patterns = (
        r"Tax\s+Year\s*:?\s*(20\d{2})\b",
        r"Statement\s+Date:\s*\d{2}/\d{2}/\d{4}\s+(20\d{2})\b",
        r"\b(20\d{2})\s+(?:Form\s+1099|1099-(?:DIV|INT|B|MISC)|TAX\s+REPORTING|Tax\s+Information)",
        r"FORM\s+1099(?:-[A-Z]+)?\s+FOR\s+(20\d{2})\b",
    )
    for pat in patterns:
        m = re.search(pat, text, re.IGNORECASE)
        if m:
            return int(m.group(1))
    m_any = re.search(r"(?<![/\d-])(20\d{2})(?![/\d-])", text)
    return int(m_any.group(1)) if m_any else None


def _extract_last4(text: str) -> str:
    m_num = re.search(
        r"Account\s+(?:Number|No\.?|#)\s*:?\s*(?=[A-Za-z0-9*-]*\d)[A-Za-z0-9*-]*?([A-Za-z0-9]{4})\b",
        text,
        re.IGNORECASE,
    )
    if m_num:
        return m_num.group(1)
    m_acct_id = re.search(
        r"\bAccount\s+(?=[A-Z0-9-]*\d)([A-Z0-9-]{6,16})\b",
        text,
    )
    if m_acct_id:
        return m_acct_id.group(1)[-4:]
    m_row = re.search(
        r"^\s*(?:\*{2,}|X{2,}|\d{4,})(\d{4})\s+\$[\d,]+\.\d{2}",
        text,
        re.MULTILINE,
    )
    if m_row:
        return m_row.group(1)
    m_stars = re.search(r"(?:\*{2,}|X{2,})(\d{4})\b", text)
    return m_stars.group(1) if m_stars else ""


def _make_item(
    *,
    institution: str,
    page_number: int,
    category: str,
    label: str,
    raw_line: str,
    amount_cents: int,
    owner: str,
    taxable_fed: bool,
    taxable_ca: bool,
    taxable_ny: bool = False,
    amount_scope: str = "annual",
    jurisdiction: str = "all",
    explanation: str = "",
    source_metadata: dict[str, Any] | None = None,
    label_mappings: list[dict[str, Any]] | None = None,
) -> ParsedLineItem:
    item = ParsedLineItem(
        page_number=page_number,
        category=category,
        label=label,
        raw_line=raw_line,
        amount_cents=amount_cents,
        owner=owner,
        jurisdiction=jurisdiction,
        taxable_fed=taxable_fed,
        taxable_ca=taxable_ca,
        taxable_ny=taxable_ny,
        taxable_fica=False,
        amount_scope=amount_scope,
        explanation=explanation,
        source_metadata=source_metadata or {},
    )
    return apply_label_mapping(institution, label, item, label_mappings)


def _extract_1099int_boxes(
    section_text: str,
) -> dict[str, tuple[int, str]]:
    """Extract standard Form 1099-INT boxes (1, 2, 3, 4, 6, 8, 17) from text."""
    # Support "1 Interest income $10.00", "1. Interest income $10.00", "1- Interest income (not included in line 3) 315.40", and dot-leaders.
    box_patterns: list[tuple[str, str]] = [
        (
            "1",
            rf"(?:^|\s{{2,}}|\n)\s*1\s*[-.]?\s*Interest\s+income(?:\s*\([^)]*\))?[.\s:-]*{_MONEY_RE}",
        ),
        (
            "2",
            rf"(?:^|\s{{2,}}|\n)\s*2\s*[-.]?\s*Early\s+withdrawal\s+penalty(?:\s*\([^)]*\))?[.\s:-]*{_MONEY_RE}",
        ),
        (
            "3",
            rf"(?:^|\s{{2,}}|\n)\s*3\s*[-.]?\s*Interest\s+on\s+U\.?S\.?\s+Savings\s+Bonds[^\n]*?{_MONEY_RE}",
        ),
        (
            "4",
            rf"(?:^|\s{{2,}}|\n)\s*4\s*[-.]?\s*Federal\s+income\s+tax\s+withheld(?:\s*\([^)]*\))?[.\s:-]*{_MONEY_RE}",
        ),
        (
            "6",
            rf"(?:^|\s{{2,}}|\n)\s*6\s*[-.]?\s*Foreign\s+tax\s+paid(?:\s*\([^)]*\))?[.\s:-]*{_MONEY_RE}",
        ),
        (
            "8",
            rf"(?:^|\s{{2,}}|\n)\s*8\s*[-.]?\s*Tax[-\s]?exempt\s+interest(?:\s*\([^)]*\))?[.\s:-]*{_MONEY_RE}",
        ),
        (
            "17",
            rf"(?:^|\s{{2,}}|\n)\s*17\s*[-.]?\s*State\s+tax\s+withheld(?:\s*\([^)]*\))?[.\s:-]*{_MONEY_RE}",
        ),
    ]
    found: dict[str, tuple[int, str]] = {}
    for box, pat in box_patterns:
        m = re.search(pat, section_text, re.IGNORECASE | re.MULTILINE)
        if m:
            found[box] = (parse_dollars_to_cents(m.group(1)), m.group(0).strip())
    return found


_INT_BOX_SPECS: list[tuple[str, str, str, bool, bool, str, str]] = [
    (
        "1",
        "interest_income",
        "1099-INT Interest Income (Box 1)",
        True,
        True,
        "all",
        "Taxable ordinary interest income (taxable Federal and California).",
    ),
    (
        "2",
        "early_withdrawal_penalty",
        "1099-INT Early Withdrawal Penalty (Box 2)",
        False,
        False,
        "all",
        "Above-the-line deduction for early savings withdrawal penalty.",
    ),
    (
        "3",
        "interest_us_treasury",
        "1099-INT U.S. Treasury Interest (Box 3)",
        True,
        False,
        "fed",
        "Interest on U.S. Savings Bonds and Treasury obligations: taxable Federal, exempt from California state tax.",
    ),
    (
        "4",
        "withholding_fed",
        "1099-INT Federal Tax Withheld (Box 4)",
        False,
        False,
        "fed",
        "Federal income tax withheld on interest income.",
    ),
    (
        "6",
        "foreign_tax_paid",
        "1099-INT Foreign Tax Paid (Box 6)",
        False,
        False,
        "fed",
        "Foreign tax paid on interest income (eligible for Foreign Tax Credit).",
    ),
    (
        "8",
        "interest_tax_exempt",
        "1099-INT Tax-Exempt Interest (Box 8)",
        False,
        True,
        "ca",
        "Federally tax-exempt municipal bond interest (taxable in CA unless CA-issued).",
    ),
    (
        "17",
        "withholding_ca",
        "1099-INT State Tax Withheld (Box 17)",
        False,
        False,
        "ca",
        "State income tax withheld on interest income.",
    ),
]


def _emit_int_items(
    *,
    institution: str,
    page_number: int,
    boxes: dict[str, tuple[int, str]],
    owner: str,
    label_mappings: list[dict[str, Any]] | None,
) -> list[ParsedLineItem]:
    items: list[ParsedLineItem] = []
    for box, cat, lbl, tfed, tca, juris, expl in _INT_BOX_SPECS:
        if box not in boxes:
            continue
        amt, raw = boxes[box]
        if amt == 0 and box != "1":
            continue
        items.append(
            _make_item(
                institution=institution,
                page_number=page_number,
                category=cat,
                label=lbl,
                raw_line=raw,
                amount_cents=amt,
                owner=owner,
                taxable_fed=tfed,
                taxable_ca=tca,
                jurisdiction=juris,
                explanation=expl,
                label_mappings=label_mappings,
            )
        )
    return items


class AppleSavings1099IntParser(BaseParser):
    """Deterministic Tier 1 parser for Apple Card Savings (Goldman Sachs Bank USA) Form 1099-INT."""

    name = "apple_savings_1099_int"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        norm = _normalized_pages(pages)
        lower = "\n".join(txt for _, txt in norm).lower()
        if "goldman sachs bank usa" in lower and "form 1099-int" in lower and "savings" in lower:
            return 0.98
        return 0.0

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        norm = _normalized_pages(pages)
        full_text = "\n".join(txt for _, txt in norm)
        owner = infer_owner_from_text(full_text) or "user"
        tax_year = _extract_tax_year(full_text)
        account_last4 = _extract_last4(full_text)

        boxes = _extract_1099int_boxes(full_text)
        page_num = norm[0][0] if norm else 1
        items = _emit_int_items(
            institution="Apple Savings",
            page_number=page_num,
            boxes=boxes,
            owner=owner,
            label_mappings=label_mappings,
        )

        suffix = f" ({account_last4})" if account_last4 else ""
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="form_1099_int",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Apple Savings",
            account_last4=account_last4,
            tax_wrapper="taxable",
            confidence=0.98,
            parse_status="parsed",
            line_items=items,
            suggested_folder_category="1099s",
            suggested_filename=f"Form 1099-INT - Apple Savings{suffix}.pdf",
        )


class Chase1099IntParser(BaseParser):
    """Deterministic Tier 1 parser for JPMorgan Chase Bank Form 1099-INT."""

    name = "chase_1099_int"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        norm = _normalized_pages(pages)
        lower = "\n".join(txt for _, txt in norm).lower()
        if "jpmorgan chase bank" in lower and "form 1099-int" in lower:
            return 0.98
        return 0.0

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        norm = _normalized_pages(pages)
        full_text = "\n".join(txt for _, txt in norm)
        owner = infer_owner_from_text(full_text) or "spouse"
        tax_year = _extract_tax_year(full_text)
        account_last4 = _extract_last4(full_text)
        includes_bonus = "includes cash bonus" in full_text.lower()

        # Summary vs Details Box 1 cross-check
        details_idx = full_text.lower().find("details of form 1099-int")
        if details_idx == -1:
            details_idx = full_text.lower().find("details")
        summary_text = full_text[:details_idx] if details_idx != -1 else full_text
        details_text = full_text[details_idx:] if details_idx != -1 else ""

        boxes = _extract_1099int_boxes(summary_text)
        m_sum_b1 = re.search(
            rf"Box\s+1\s+Interest\s+Income[:\s]*{_MONEY_RE}",
            summary_text,
            re.IGNORECASE,
        )
        if "1" not in boxes and m_sum_b1:
            boxes["1"] = (parse_dollars_to_cents(m_sum_b1.group(1)), m_sum_b1.group(0).strip())

        det_boxes = _extract_1099int_boxes(details_text) if details_text else {}
        det_row_match = re.search(
            rf"^\s*(?:\*+|X+|\d{{4,}})(\d{{4}})\s+{_MONEY_RE}",
            details_text,
            re.MULTILINE,
        )
        det_box1_cents: int | None = None
        if "1" in det_boxes:
            det_box1_cents = det_boxes["1"][0]
            if not boxes:
                boxes = det_boxes
        elif det_row_match:
            det_box1_cents = parse_dollars_to_cents(det_row_match.group(2))
            if not account_last4:
                account_last4 = det_row_match.group(1)
            if "1" not in boxes:
                boxes["1"] = (det_box1_cents, det_row_match.group(0).strip())

        checks: list[dict[str, Any]] = []
        warnings: list[dict[str, Any]] = []
        if "1" in boxes and det_box1_cents is not None:
            sum_cents = boxes["1"][0]
            ok = sum_cents == det_box1_cents
            checks.append(
                {
                    "name": "chase_1099int_summary_details_box1",
                    "passed": ok,
                    "expected": sum_cents,
                    "actual": det_box1_cents,
                }
            )
            if not ok:
                warnings.append(
                    {
                        "code": "chase_1099int_mismatch",
                        "severity": "warning",
                        "title": "Chase 1099-INT Summary vs Details mismatch",
                        "message": f"Summary Box 1 ({sum_cents}) != Details Box 1 ({det_box1_cents}).",
                    }
                )

        page_num = norm[0][0] if norm else 1
        items = _emit_int_items(
            institution="Chase Bank",
            page_number=page_num,
            boxes=boxes,
            owner=owner,
            label_mappings=label_mappings,
        )
        if includes_bonus:
            for item in items:
                if item.category == "interest_income":
                    item.source_metadata["includes_cash_bonus"] = True
                    item.explanation += " Includes Chase bank account cash bonus(es) reported as interest."

        suffix = f" ({account_last4})" if account_last4 else ""
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="form_1099_int",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Chase Bank",
            account_last4=account_last4,
            tax_wrapper="taxable",
            confidence=0.98,
            parse_status="parsed",
            line_items=items,
            metadata={
                "includes_cash_bonus": includes_bonus,
                "notes": "INCLUDES CASH BONUS(ES)" if includes_bonus else "",
            },
            warnings=warnings,
            arithmetic_checks=checks,
            suggested_folder_category="1099s",
            suggested_filename=f"Form 1099-INT - Chase Bank{suffix}.pdf",
        )


def _split_sections(text: str, markers: list[tuple[str, str]]) -> dict[str, str]:
    """Slice consolidated 1099 text into named sections by header markers."""
    positions: list[tuple[int, str]] = []
    lower = text.lower()
    for name, pat in markers:
        m = re.search(pat, lower, re.IGNORECASE)
        if m:
            positions.append((m.start(), name))
    positions.sort()
    sections: dict[str, str] = {}
    for idx, (pos, name) in enumerate(positions):
        end = positions[idx + 1][0] if idx + 1 < len(positions) else len(text)
        sections[name] = text[pos:end]
    return sections


def _extract_div_and_misc_boxes(
    div_text: str,
    misc_text: str,
    *,
    institution: str,
    page_number: int,
    owner: str,
    label_mappings: list[dict[str, Any]] | None,
) -> list[ParsedLineItem]:
    items: list[ParsedLineItem] = []
    if div_text:
        div_specs: list[tuple[str, str, str, str, bool, bool, str, str]] = [
            ("1a", rf"(?:^|\s{{2,}}|\n)\s*1a\s*[-.]?\s*Total\s+Ordinary\s+Dividends[.\s:-]*{_MONEY_RE}", "dividend_ordinary", "1099-DIV Ordinary Dividends (Box 1a)", True, True, "annual", "Total ordinary dividends (taxable Federal and California)."),
            ("1b", rf"(?:^|\s{{2,}}|\n)\s*1b\s*[-.]?\s*Qualified\s+Dividends[.\s:-]*{_MONEY_RE}", "dividend_qualified", "1099-DIV Qualified Dividends (Box 1b)", True, True, "informational", "Qualified subset of Box 1a ordinary dividends (preferential Federal rate; ordinary in CA)."),
            ("2a", rf"(?:^|\s{{2,}}|\n)\s*2a\s*[-.]?\s*Total\s+Capital\s+Gain\s+Distr[^\n]*?{_MONEY_RE}", "cap_gain_distrib", "1099-DIV Capital Gain Distributions (Box 2a)", True, True, "annual", "Long-term capital gain distributions."),
            ("4", rf"(?:^|\s{{2,}}|\n)\s*4\s*[-.]?\s*Federal\s+Income\s+Tax\s+Withheld[.\s:-]*{_MONEY_RE}", "withholding_fed", "1099-DIV Federal Tax Withheld (Box 4)", False, False, "annual", "Federal income tax withheld on dividends."),
            ("5", rf"(?:^|\s{{2,}}|\n)\s*5\s*[-.]?\s*Section\s+199A\s+Dividends[.\s:-]*{_MONEY_RE}", "section_199a_dividend", "1099-DIV Section 199A Dividends (Box 5)", True, True, "informational", "Section 199A REIT dividend subset of Box 1a."),
            ("7", rf"(?:^|\s{{2,}}|\n)\s*7\s*[-.]?\s*Foreign\s+Tax\s+Paid[.\s:-]*{_MONEY_RE}", "foreign_tax_paid", "1099-DIV Foreign Tax Paid (Box 7)", False, False, "annual", "Foreign tax paid eligible for Foreign Tax Credit."),
            ("12", rf"(?:^|\s{{2,}}|\n)\s*12\s*[-.]?\s*Exempt[-\s]?Interest\s+Dividends[.\s:-]*{_MONEY_RE}", "exempt_interest_dividend", "1099-DIV Exempt-Interest Dividends (Box 12)", False, True, "annual", "Federally exempt-interest dividends (taxable in CA unless CA municipal)."),
            ("16", rf"(?:^|\s{{2,}}|\n)\s*16\s*[-.]?\s*State\s+Tax\s+Withheld[.\s:-]*{_MONEY_RE}", "withholding_ca", "1099-DIV State Tax Withheld (Box 16)", False, False, "annual", "State tax withheld on dividends."),
        ]
        for box, pat, cat, lbl, tfed, tca, scope, expl in div_specs:
            m = re.search(pat, div_text, re.IGNORECASE | re.MULTILINE)
            if not m:
                continue
            amt = parse_dollars_to_cents(m.group(1))
            if amt == 0 and box != "1a":
                continue
            items.append(
                _make_item(
                    institution=institution,
                    page_number=page_number,
                    category=cat,
                    label=lbl,
                    raw_line=m.group(0).strip(),
                    amount_cents=amt,
                    owner=owner,
                    taxable_fed=tfed,
                    taxable_ca=tca,
                    amount_scope=scope,
                    explanation=expl,
                    label_mappings=label_mappings,
                )
            )
    if misc_text:
        misc_specs = [
            ("3", rf"(?:^|\s{{2,}}|\n)\s*3\s*[-.]?\s*Other\s+Income[.\s:-]*{_MONEY_RE}", "other_income_misc", "1099-MISC Other Income (Box 3)", True, True, "Other miscellaneous income from 1099-MISC."),
            ("4", rf"(?:^|\s{{2,}}|\n)\s*4\s*[-.]?\s*Federal\s+Income\s+Tax\s+Withheld[.\s:-]*{_MONEY_RE}", "withholding_fed", "1099-MISC Federal Tax Withheld (Box 4)", False, False, "Federal income tax withheld on 1099-MISC."),
        ]
        for _, pat, cat, lbl, tfed, tca, expl in misc_specs:
            m = re.search(pat, misc_text, re.IGNORECASE | re.MULTILINE)
            if not m:
                continue
            amt = parse_dollars_to_cents(m.group(1))
            if amt == 0:
                continue
            items.append(
                _make_item(
                    institution=institution,
                    page_number=page_number,
                    category=cat,
                    label=lbl,
                    raw_line=m.group(0).strip(),
                    amount_cents=amt,
                    owner=owner,
                    taxable_fed=tfed,
                    taxable_ca=tca,
                    explanation=expl,
                    label_mappings=label_mappings,
                )
            )
    return items


class FidelityConsolidated1099Parser(BaseParser):
    """Deterministic Tier 1 parser for Fidelity Consolidated Form 1099 Tax Reporting Statement."""

    name = "fidelity_consolidated_1099"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        norm = _normalized_pages(pages)
        lower = "\n".join(txt for _, txt in norm).lower()
        if "fidelity brokerage services llc" in lower and "tax reporting statement" in lower:
            return 0.98
        return 0.0

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        norm = _normalized_pages(pages)
        full_text = "\n".join(txt for _, txt in norm)
        owner = infer_owner_from_text(full_text) or "user"
        tax_year = _extract_tax_year(full_text)
        m_acct = re.search(r"Account\s+No\.?\s*[A-Za-z0-9-]*?(\d{4})\b", full_text, re.IGNORECASE)
        account_last4 = m_acct.group(1) if m_acct else _extract_last4(full_text)
        de_minimis = "de minimis" in full_text.lower()

        sections = _split_sections(
            full_text,
            [
                ("div", r"form\s+1099-div"),
                ("int", r"form\s+1099-int"),
                ("misc", r"form\s+1099-misc"),
                ("b", r"(?:summary\s+of\s+1099-b|form\s+1099-b)"),
            ],
        )

        p1 = norm[0][0] if norm else 1
        items = _extract_div_and_misc_boxes(
            sections.get("div", ""),
            sections.get("misc", ""),
            institution="Fidelity",
            page_number=p1,
            owner=owner,
            label_mappings=label_mappings,
        )

        int_boxes = _extract_1099int_boxes(sections.get("int", ""))
        items.extend(
            _emit_int_items(
                institution="Fidelity",
                page_number=p1,
                boxes=int_boxes,
                owner=owner,
                label_mappings=label_mappings,
            )
        )

        # 1099-B summary totals (including collapsed whitespace lines like
        # "Short-termtransactionsforwhichbasisisreportedtotheIRS $10,500.00 $9,800.00 $100.00 $800.00")
        b_page = next(
            (pnum for pnum, txt in norm if "1099-b" in txt.lower() or "transactionsforwhichbasis" in txt.lower()),
            p1,
        )
        items.extend(
            self._extract_1099b_totals(
                sections.get("b", "") or full_text,
                page_number=b_page,
                owner=owner,
                label_mappings=label_mappings,
            )
        )

        suffix = f" ({account_last4})" if account_last4 else ""
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="form_1099_consolidated",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Fidelity",
            account_last4=account_last4,
            tax_wrapper="taxable",
            confidence=0.98,
            parse_status="parsed",
            line_items=items,
            metadata={"de_minimis_note_present": de_minimis},
            suggested_folder_category="1099s",
            suggested_filename=f"Form 1099 - Fidelity{suffix}.pdf",
        )

    def _extract_1099b_totals(
        self,
        text: str,
        *,
        page_number: int,
        owner: str,
        label_mappings: list[dict[str, Any]] | None,
    ) -> list[ParsedLineItem]:
        # Aggregate across covered/noncovered lines for short-term and long-term
        buckets: dict[str, dict[str, int]] = {
            "short": {"proceeds": 0, "basis": 0, "wash": 0, "gain": 0, "count": 0},
            "long": {"proceeds": 0, "basis": 0, "wash": 0, "gain": 0, "count": 0},
        }
        line_re = re.compile(
            rf"((?:Short|Long)[-\s]*term\s*(?:transactions\s*for\s*which\s*basis\s*is\s*(?:not\s*)?reported\s*to\s*the\s*IRS|totals?|gain/?\(loss\)))"
            rf"[^\n$]*?{_MONEY_RE}\s+{_MONEY_RE}\s+{_MONEY_RE}(?:\s+{_MONEY_RE})?",
            re.IGNORECASE,
        )
        for line in text.splitlines():
            m = line_re.search(line)
            if not m:
                continue
            term = "short" if m.group(1).lower().startswith("short") else "long"
            proc = parse_dollars_to_cents(m.group(2))
            basis = parse_dollars_to_cents(m.group(3))
            third = parse_dollars_to_cents(m.group(4))
            fourth = parse_dollars_to_cents(m.group(5)) if m.group(5) else None
            if fourth is not None:
                wash, gain = third, fourth
            else:
                wash, gain = 0, third
            b = buckets[term]
            b["proceeds"] += proc
            b["basis"] += basis
            b["wash"] += wash
            b["gain"] += gain
            b["count"] += 1

        items: list[ParsedLineItem] = []
        for term, cat, lbl in [
            ("short", "cap_gain_short_term", "Fidelity 1099-B Short-Term Gain/(Loss)"),
            ("long", "cap_gain_long_term", "Fidelity 1099-B Long-Term Gain/(Loss)"),
        ]:
            b = buckets[term]
            if b["count"] == 0:
                continue
            items.append(
                _make_item(
                    institution="Fidelity",
                    page_number=page_number,
                    category=cat,
                    label=lbl,
                    raw_line=(
                        f"{term.title()}-Term Proceeds ${b['proceeds'] / 100:,.2f} "
                        f"Basis ${b['basis'] / 100:,.2f} Gain ${b['gain'] / 100:,.2f}"
                    ),
                    amount_cents=b["gain"],
                    owner=owner,
                    taxable_fed=True,
                    taxable_ca=True,
                    explanation=f"Fidelity 1099-B {term}-term realized capital gain/(loss).",
                    source_metadata={
                        "proceeds_cents": b["proceeds"],
                        "basis_cents": b["basis"],
                        "wash_sale_cents": b["wash"],
                    },
                    label_mappings=label_mappings,
                )
            )
        return items


class WealthfrontConsolidated1099Parser(BaseParser):
    """Deterministic Tier 1 parser for Wealthfront Brokerage LLC Tax Information Statement."""

    name = "wealthfront_consolidated_1099"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        norm = _normalized_pages(pages)
        lower = "\n".join(txt for _, txt in norm).lower()
        if "wealthfront brokerage llc" in lower and "tax information statement" in lower:
            return 0.98
        return 0.0

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        norm = _normalized_pages(pages)
        full_text = "\n".join(txt for _, txt in norm)
        owner = infer_owner_from_text(full_text) or "user"
        tax_year = _extract_tax_year(full_text)
        account_last4 = _extract_last4(full_text)

        p1_text = norm[0][1] if len(norm) >= 1 else ""
        p2_text = norm[1][1] if len(norm) >= 2 else ""
        p3_text = norm[2][1] if len(norm) >= 3 else ""

        p1_sections = _split_sections(
            p1_text,
            [
                ("div", r"(?:summary\s+of\s+)?1099-div"),
                ("misc", r"(?:summary\s+of\s+)?1099-misc"),
                ("b", r"(?:summary\s+of\s+)?1099-b"),
            ],
        )
        items = _extract_div_and_misc_boxes(
            p1_sections.get("div", p1_text),
            p1_sections.get("misc", ""),
            institution="Wealthfront",
            page_number=norm[0][0] if norm else 1,
            owner=owner,
            label_mappings=label_mappings,
        )

        # 1099-B summary on Page 1
        b_text = p1_sections.get("b", p1_text)
        for term, cat, lbl in [
            ("Short-Term", "cap_gain_short_term", "Wealthfront 1099-B Short-Term Gain/(Loss)"),
            ("Long-Term", "cap_gain_long_term", "Wealthfront 1099-B Long-Term Gain/(Loss)"),
        ]:
            m = re.search(
                rf"Total\s+{term}\s+Gain/\(Loss\)[^\n$]*?{_MONEY_RE}\s+{_MONEY_RE}\s+{_MONEY_RE}(?:\s+{_MONEY_RE})?",
                b_text,
                re.IGNORECASE,
            )
            if m:
                proc = parse_dollars_to_cents(m.group(1))
                basis = parse_dollars_to_cents(m.group(2))
                third = parse_dollars_to_cents(m.group(3))
                fourth = parse_dollars_to_cents(m.group(4)) if m.group(4) else None
                wash, gain = (third, fourth) if fourth is not None else (0, third)
                items.append(
                    _make_item(
                        institution="Wealthfront",
                        page_number=norm[0][0] if norm else 1,
                        category=cat,
                        label=lbl,
                        raw_line=m.group(0).strip(),
                        amount_cents=gain,
                        owner=owner,
                        taxable_fed=True,
                        taxable_ca=True,
                        explanation=f"Wealthfront 1099-B {term.lower()} capital gain/(loss).",
                        source_metadata={
                            "proceeds_cents": proc,
                            "basis_cents": basis,
                            "wash_sale_cents": wash,
                        },
                        label_mappings=label_mappings,
                    )
                )

        # Page 2: 1099-INT
        int_text = p2_text or full_text
        int_page = norm[1][0] if len(norm) >= 2 else (norm[0][0] if norm else 1)
        int_boxes = _extract_1099int_boxes(int_text)
        items.extend(
            _emit_int_items(
                institution="Wealthfront",
                page_number=int_page,
                boxes=int_boxes,
                owner=owner,
                label_mappings=label_mappings,
            )
        )

        # Page 3: Total Interest cross-check
        checks: list[dict[str, Any]] = []
        warnings: list[dict[str, Any]] = []
        m_tot = re.search(rf"Total\s+Interest[^\d\n$-]*{_MONEY_RE}", p3_text, re.IGNORECASE)
        if m_tot and ("1" in int_boxes or "3" in int_boxes):
            p3_total = parse_dollars_to_cents(m_tot.group(1))
            b1 = int_boxes.get("1", (0, ""))[0]
            b3 = int_boxes.get("3", (0, ""))[0]
            expected_sum = b1 + b3
            ok = p3_total == expected_sum or (b3 > 0 and p3_total == b1)
            checks.append(
                {
                    "name": "wealthfront_page3_total_interest_crosscheck",
                    "passed": ok,
                    "expected": expected_sum,
                    "actual": p3_total,
                }
            )
            if not ok:
                warnings.append(
                    {
                        "code": "wealthfront_interest_mismatch",
                        "severity": "warning",
                        "title": "Wealthfront 1099-INT Total Interest mismatch",
                        "message": f"Page 3 Total Interest ({p3_total}) != Page 2 Box 1 + Box 3 ({expected_sum}).",
                    }
                )

        suffix = f" ({account_last4})" if account_last4 else ""
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="form_1099_consolidated",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Wealthfront",
            account_last4=account_last4,
            tax_wrapper="taxable",
            confidence=0.98,
            parse_status="parsed",
            line_items=items,
            warnings=warnings,
            arithmetic_checks=checks,
            suggested_folder_category="1099s",
            suggested_filename=f"Form 1099 - Wealthfront{suffix}.pdf",
        )
