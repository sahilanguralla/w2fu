from __future__ import annotations

import calendar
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
    normalize_ws,
    parse_dollars_to_cents,
    parse_us_date,
)

_AGY_PAY_PERIOD_RE = re.compile(
    r"\bAGY/UNIT\s+([A-Z0-9-]+)\s+PAY\s+PERIOD\s+(\d{2}/\d{2,4})\b",
    re.IGNORECASE,
)
_TAX_YEAR_ISSUE_RE = re.compile(
    r"\bTAX\s+YEAR\s+(\d{2,4})\s+ISSUE\s+DATE\s+(\d{1,2}/\d{1,2}/\d{2,4})\b",
    re.IGNORECASE,
)
_ELECTIONS_RE = re.compile(r"^\s*(ST\s+.+?\bFD\s+.+?)\s*$", re.IGNORECASE)
_FOUR_NUMBERS_RE = re.compile(
    r"^\s*([+-]?[\d,]*\.\d{2}-?)\s+([+-]?[\d,]*\.\d{2}-?)\s+([+-]?[\d,]*\.\d{2}-?)\s+([+-]?[\d,]*\.\d{2}-?)\s*$"
)
_SINGLE_NUMBER_RE = re.compile(r"^\s*([+-]?[\d,]*\.\d{2}-?)\s*$")
_PAIR_RE = re.compile(
    r"((?=[*A-Za-z0-9/&'()-]*[A-Za-z])[*A-Za-z0-9][A-Za-z0-9*/.&'()-]*(?:\s+(?=[A-Za-z0-9*/.&'()-]*[A-Za-z])[A-Za-z0-9*/.&'()-]+)*)\s+([+-]?(?:\d{1,3}(?:,\d{3})+|\d*)?\.\d{2}-?)(?=\s|$)"
)
_AMOUNT_TOKEN_RE = re.compile(r"[+-]?(?:\d{1,3}(?:,\d{3})+|\d*)?\.\d{2}-?")

_EARNING_LABELS = frozenset(
    {
        "REGULAR",
        "FLEX CASH",
        "COBEN CASH",
        "OVERTIME",
        "LONGEVITY",
        "BONUS",
        "BILINGUAL",
        "DIFFERENTIAL",
        "RETRO",
        "VACATION",
    }
)


def _expand_year(raw_year: str) -> int:
    yr = int(raw_year)
    if yr < 100:
        return 2000 + yr if yr <= 79 else 1900 + yr
    return yr


def _parse_pay_period(label: str) -> tuple[date | None, date | None]:
    if "/" not in label:
        return (None, None)
    parts = label.split("/", 1)
    try:
        month = int(parts[0])
        year = _expand_year(parts[1])
        last_day = calendar.monthrange(year, month)[1]
        return (date(year, month, 1), date(year, month, last_day))
    except (ValueError, calendar.IllegalMonthError):
        return (None, None)


def _classify_cec_item(raw_label: str) -> tuple[str, str, bool, bool, bool, bool, str]:
    """Map Cal Employee Connect label -> (category, jurisdiction, fed, ca, ny, fica, explanation)."""
    upper = normalize_ws(raw_label).upper()

    if upper.startswith("*"):
        if "RETIRE" in upper or "SAVINGS" in upper or "401" in upper or "457" in upper:
            return (
                "pretax_401k",
                "all",
                False,
                False,
                False,
                True,
                "CalPERS/pre-tax retirement contribution (* prefix): exempt from Federal & CA income tax, subject to FICA.",
            )
        if "PARKING" in upper or "TRANSIT" in upper or "COMMUTER" in upper:
            return (
                "pretax_commuter",
                "all",
                False,
                True,
                False,
                False,
                "Pre-tax commuter/parking benefit (* prefix): exempt from Federal & FICA, but TAXABLE in California (CA non-conformity).",
            )
        if "HSA" in upper:
            return (
                "pretax_hsa",
                "all",
                False,
                True,
                False,
                False,
                "Pre-tax HSA contribution (* prefix): exempt from Federal & FICA, but TAXABLE in California (CA non-conformity).",
            )
        return (
            "pretax_sec125",
            "all",
            False,
            False,
            False,
            False,
            "Section 125 pre-tax health/vision/flex benefit (* prefix): exempt from Federal, CA, and FICA taxes.",
        )

    if upper in _EARNING_LABELS or any(k in upper for k in ("REGULAR", "FLEX CASH", "COBEN CASH")):
        return (
            "wage_regular",
            "all",
            True,
            True,
            False,
            True,
            "Taxable California state payroll earning (taxable for Federal, CA, and FICA).",
        )

    if upper == "FEDERAL TAX":
        return ("withholding_fed", "federal", False, False, False, False, "Federal income tax withheld from monthly paycheck.")
    if upper == "FED TAX ADJ":
        return ("withholding_fed_extra", "federal", False, False, False, False, "Extra Federal withholding per W-4 Step 4(c)")
    if upper in ("STATE TAX", "STATE TAX ADJ"):
        return ("withholding_ca", "california", False, False, False, False, "California state income tax withheld from monthly paycheck.")
    if upper == "SOC SEC":
        return ("withholding_oasdi", "federal", False, False, False, False, "Social Security (OASDI) payroll tax withheld.")
    if upper == "MEDICARE":
        return ("withholding_medicare", "federal", False, False, False, False, "Medicare payroll tax withheld.")
    if upper == "CASDI":
        return ("withholding_casdi", "california", False, False, False, False, "California State Disability Insurance (CASDI) tax withheld.")

    return (
        "posttax_deduction",
        "all",
        False,
        False,
        False,
        False,
        "Post-tax payroll deduction (union dues / administrative fee; does not reduce Federal, CA, or FICA taxable income).",
    )


def _extract_employer_block(lines: list[str]) -> list[tuple[str, int, str]]:
    """Extract (label, amount_cents, raw_line) items from the SCO Employer Contributions block."""
    items: list[tuple[str, int, str]] = []
    known_headers = ("RETIREMNT", "RETIREMENT", "SOC SEC", "HLTH/FLEX", "MEDICARE", "VISION", "LIFE INS", "DENTAL")
    i = 0
    while i < len(lines):
        line = normalize_ws(lines[i])
        upper = line.upper()
        if not line:
            i += 1
            continue

        # Format B: inline pairs inside employer block
        inline_pairs = list(_PAIR_RE.finditer(line))
        if inline_pairs:
            for m in inline_pairs:
                lbl = normalize_ws(m.group(1))
                cents = parse_dollars_to_cents(m.group(2))
                if cents != 0:
                    items.append((f"ER {lbl}", cents, line))
            i += 1
            continue

        # Format A: header line followed by numeric values line
        if any(h in upper for h in known_headers) and i + 1 < len(lines):
            next_line = normalize_ws(lines[i + 1])
            amounts = _AMOUNT_TOKEN_RE.findall(next_line)
            if amounts:
                labels = _split_employer_headers(upper)
                for lbl, amt_str in zip(labels, amounts):
                    cents = parse_dollars_to_cents(amt_str)
                    if cents != 0:
                        items.append((f"ER {lbl}", cents, f"{line} | {next_line}"))
                i += 2
                continue
        i += 1
    return items


def _split_employer_headers(upper_line: str) -> list[str]:
    ordered_tokens = ["RETIREMNT", "RETIREMENT", "SOC SEC", "HLTH/FLEX", "MEDICARE", "VISION", "LIFE INS", "DENTAL"]
    found: list[tuple[int, str]] = []
    for tok in ordered_tokens:
        pos = upper_line.find(tok)
        if pos != -1:
            found.append((pos, tok))
    found.sort(key=lambda pair: pair[0])
    if found:
        return [tok for _, tok in found]
    return upper_line.split()


class CalEmployeeConnectPayslipParser(BaseParser):
    """Deterministic fixed-layout text parser for Cal Employee Connect (SCO) monthly payslips."""

    name = "cal_employee_connect"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        combined = "\n".join(normalize_cid_text(str(p.get("raw_text") or "")) for p in (pages or []))
        upper = combined.upper()
        if "CAL EMPLOYEE CONNECT" in upper or ("STATE CONTROLLER" in upper and "AGY/UNIT" in upper):
            return 0.98
        return 0.0

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        full_text = "\n".join(normalize_cid_text(str(p.get("raw_text") or "")) for p in (pages or []))
        owner = infer_owner_from_text(full_text) or "spouse"

        agency_unit = ""
        pay_period_label = ""
        tax_year: int | None = None
        statement_date: date | None = None
        elections_raw = ""

        agy_match = _AGY_PAY_PERIOD_RE.search(full_text)
        if agy_match:
            agency_unit = agy_match.group(1).strip()
            pay_period_label = agy_match.group(2).strip()

        ty_match = _TAX_YEAR_ISSUE_RE.search(full_text)
        if ty_match:
            tax_year = _expand_year(ty_match.group(1))
            statement_date = parse_us_date(ty_match.group(2))

        p_start, p_end = _parse_pay_period(pay_period_label)
        if tax_year is None and statement_date is not None:
            tax_year = statement_date.year

        line_items: list[ParsedLineItem] = []
        warnings: list[dict[str, Any]] = []
        arithmetic_checks: list[dict[str, Any]] = []

        gross_cents = 0
        taxable_gross_cents = 0
        total_deductions_cents = 0
        net_pay_cents = 0
        ytd_gross_cents = 0
        pretax_sum_cents = 0
        has_casdi = False

        for idx, page in enumerate(pages or [], start=1):
            page_num = int(page.get("page_number") or idx)
            lines = normalize_cid_text(str(page.get("raw_text") or "")).splitlines()

            summary_idx: int | None = None
            er_start_idx: int | None = None

            for li_idx, raw_line in enumerate(lines):
                stripped = normalize_ws(raw_line)
                if not stripped:
                    continue
                if not elections_raw:
                    em = _ELECTIONS_RE.match(stripped)
                    if em:
                        elections_raw = normalize_ws(em.group(1))

                if summary_idx is None:
                    four_m = _FOUR_NUMBERS_RE.match(stripped)
                    if four_m:
                        gross_cents = parse_dollars_to_cents(four_m.group(1))
                        taxable_gross_cents = parse_dollars_to_cents(four_m.group(2))
                        total_deductions_cents = parse_dollars_to_cents(four_m.group(3))
                        net_pay_cents = parse_dollars_to_cents(four_m.group(4))
                        summary_idx = li_idx
                        if li_idx + 1 < len(lines):
                            next_m = _SINGLE_NUMBER_RE.match(normalize_ws(lines[li_idx + 1]))
                            if next_m:
                                ytd_gross_cents = parse_dollars_to_cents(next_m.group(1))
                                summary_idx = li_idx + 1
                        continue

                upper_line = stripped.upper()
                if er_start_idx is None and (
                    "EMPLOYER CONTRIBUTIONS" in upper_line
                    or "STATE CONTRIBUTIONS" in upper_line
                    or ("RETIREMNT" in upper_line and "SOC SEC" in upper_line)
                ):
                    er_start_idx = li_idx
                    break

            body_start = (summary_idx + 1) if summary_idx is not None else 0
            body_end = er_start_idx if er_start_idx is not None else len(lines)

            for raw_line in lines[body_start:body_end]:
                line = normalize_ws(raw_line)
                if not line:
                    continue
                if _FOUR_NUMBERS_RE.match(line) or _SINGLE_NUMBER_RE.match(line):
                    continue
                pairs = list(_PAIR_RE.finditer(line))
                if not pairs:
                    continue
                for m in pairs:
                    raw_label = normalize_ws(m.group(1))
                    amt_cents = parse_dollars_to_cents(m.group(2))
                    if amt_cents == 0:
                        continue

                    cat, juris, t_fed, t_ca, t_ny, t_fica, expl = _classify_cec_item(raw_label)
                    if cat in ("pretax_401k", "pretax_sec125", "pretax_commuter", "pretax_hsa"):
                        pretax_sum_cents += amt_cents
                    if cat == "withholding_casdi":
                        has_casdi = True

                    item = ParsedLineItem(
                        page_number=page_num,
                        category=cat,
                        label=raw_label,
                        raw_line=line,
                        amount_cents=amt_cents,
                        owner=owner,
                        jurisdiction=juris,
                        taxable_fed=t_fed,
                        taxable_ca=t_ca,
                        taxable_ny=t_ny,
                        taxable_fica=t_fica,
                        amount_scope="period",
                        statement_date=statement_date,
                        pay_period_start=p_start,
                        pay_period_end=p_end,
                        parser_tier="tier1",
                        confidence_status="confirmed",
                        explanation=expl,
                        source_metadata={"agency_unit": agency_unit, "pay_period_label": pay_period_label},
                    )
                    apply_label_mapping("Cal Employee Connect", raw_label, item, label_mappings)
                    line_items.append(item)

            if er_start_idx is not None:
                er_items = _extract_employer_block(lines[er_start_idx:])
                for er_label, er_cents, er_raw in er_items:
                    item = ParsedLineItem(
                        page_number=page_num,
                        category="employer_benefit_nontaxable",
                        label=er_label,
                        raw_line=er_raw,
                        amount_cents=er_cents,
                        owner=owner,
                        jurisdiction="all",
                        taxable_fed=False,
                        taxable_ca=False,
                        taxable_ny=False,
                        taxable_fica=False,
                        amount_scope="period",
                        statement_date=statement_date,
                        pay_period_start=p_start,
                        pay_period_end=p_end,
                        parser_tier="tier1",
                        confidence_status="confirmed",
                        explanation="State of California employer-paid benefit contribution: non-taxable for Federal, CA, and FICA.",
                        source_metadata={"section": "employer_contributions", "agency_unit": agency_unit},
                    )
                    apply_label_mapping("Cal Employee Connect", er_label, item, label_mappings)
                    line_items.append(item)

        if taxable_gross_cents > 0:
            taxable_item = ParsedLineItem(
                page_number=1,
                category="taxable_wages_fed",
                label="Taxable Gross (Federal)",
                raw_line=f"{gross_cents / 100:.2f} {taxable_gross_cents / 100:.2f} {total_deductions_cents / 100:.2f} {net_pay_cents / 100:.2f}",
                amount_cents=taxable_gross_cents,
                owner=owner,
                jurisdiction="federal",
                taxable_fed=True,
                taxable_ca=False,
                taxable_ny=False,
                taxable_fica=False,
                amount_scope="period",
                statement_date=statement_date,
                pay_period_start=p_start,
                pay_period_end=p_end,
                parser_tier="tier1",
                confidence_status="confirmed",
                explanation="Summary Federal/State Taxable Gross (Gross Pay minus * pre-tax deductions).",
                source_metadata={"agency_unit": agency_unit, "pay_period_label": pay_period_label},
            )
            apply_label_mapping("Cal Employee Connect", "Taxable Gross (Federal)", taxable_item, label_mappings)
            line_items.append(taxable_item)

        if gross_cents > 0:
            expected_taxable = gross_cents - pretax_sum_cents
            arithmetic_checks.append(
                {
                    "page_number": 1,
                    "check_name": "gross_minus_pretax_equals_taxable_gross",
                    "expected_cents": taxable_gross_cents,
                    "actual_cents": expected_taxable,
                    "diff_cents": expected_taxable - taxable_gross_cents,
                    "passed": expected_taxable == taxable_gross_cents,
                    "message": "Gross Pay minus * pre-tax deductions equals Summary Taxable Gross",
                }
            )
            expected_net = gross_cents - total_deductions_cents
            arithmetic_checks.append(
                {
                    "page_number": 1,
                    "check_name": "gross_minus_deductions_equals_net_pay",
                    "expected_cents": net_pay_cents,
                    "actual_cents": expected_net,
                    "diff_cents": expected_net - net_pay_cents,
                    "passed": expected_net == net_pay_cents,
                    "message": "Gross Pay minus Total Deductions equals Net Pay",
                }
            )

        for chk in arithmetic_checks:
            if not chk["passed"]:
                warnings.append(
                    {
                        "code": "payslip_arithmetic_mismatch",
                        "severity": "warning",
                        "title": f"Arithmetic mismatch: {chk['check_name']}",
                        "message": chk["message"],
                        "details": chk,
                    }
                )

        if agency_unit and not has_casdi:
            warnings.append(
                {
                    "code": "casdi_absent",
                    "severity": "info",
                    "title": f"CASDI absent for agency unit {agency_unit}",
                    "message": (
                        f"Agency unit {agency_unit} payslip does not include CASDI withholding "
                        "(some state bargaining units/appointments are exempt from SDI)."
                    ),
                    "details": {"agency_unit": agency_unit, "pay_period_label": pay_period_label},
                }
            )

        suggested_filename = _build_cec_filename(p_start, tax_year)
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="payslip",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Cal Employee Connect",
            tax_wrapper="taxable",
            confidence=0.98,
            parse_status="parsed",
            line_items=line_items,
            detected_states=["CA"],
            metadata={
                "ytd_taxes_available": False,
                "ytd_gross_cents": ytd_gross_cents,
                "gross_cents": gross_cents,
                "taxable_gross_cents": taxable_gross_cents,
                "net_pay_cents": net_pay_cents,
                "pay_period_label": pay_period_label,
                "agency_unit": agency_unit,
                "pay_frequency": "monthly",
                "withholding_elections": elections_raw,
                "casdi_present": has_casdi,
            },
            warnings=warnings,
            arithmetic_checks=arithmetic_checks,
            suggested_folder_category="Payslips",
            suggested_filename=suggested_filename,
        )


def _build_cec_filename(period_start: date | None, tax_year: int | None) -> str | None:
    if period_start is None:
        return None
    month_name = period_start.strftime("%B")
    if tax_year is not None and period_start.year < tax_year:
        return f"Payslip - {month_name} ({period_start.year} Period).pdf"
    return f"Payslip - {month_name}.pdf"
