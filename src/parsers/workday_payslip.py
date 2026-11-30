from __future__ import annotations

from datetime import date
import re
from typing import Any

from src.account_registry import infer_owner_from_text
from src.state_registry import normalize_state_code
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

_DATE_RANGE_RE = re.compile(r"\b\d{1,2}/\d{1,2}/\d{2,4}\s*-\s*\d{1,2}/\d{1,2}/\d{2,4}\b")
_MONEY_TOKEN_RE = re.compile(r"\(?[+-]?\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}-?\)?")
_NUMERIC_TOKEN_RE = re.compile(r"\(?[+-]?\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?-?\)?")
_WORK_STATE_RE = re.compile(r"\bwork(?:\s+taxable\s+wages)?\s*-\s*([A-Z]{2})\b", re.IGNORECASE)
_HEADER_FIELD_PATTERNS: dict[str, re.Pattern[str]] = {
    "company": re.compile(r"\bCompany\b\s*:?\s*([^\n]+?)(?=\s+(?:Employee ID|Pay Period|Check Date|Name|$))", re.IGNORECASE),
    "name": re.compile(r"\bName\b\s*:?\s*([A-Za-z][A-Za-z .'-]+?)(?=\s+(?:Pay Period|Check Date|Employee ID|$))", re.IGNORECASE),
    "pay_period_begin": re.compile(r"\bPay Period Begin\b\s*:?\s*(\d{1,2}/\d{1,2}/\d{2,4})", re.IGNORECASE),
    "pay_period_end": re.compile(r"\bPay Period End\b\s*:?\s*(\d{1,2}/\d{1,2}/\d{2,4})", re.IGNORECASE),
    "check_date": re.compile(r"\bCheck Date\b\s*:?\s*(\d{1,2}/\d{1,2}/\d{2,4})", re.IGNORECASE),
}

_SECTION_KEYWORDS: dict[str, tuple[str, ...]] = {
    "earnings": ("salary pay", "restricted stock units", "wellbeing reimbursement", "commuter credits", "gtl"),
    "employee_taxes": ("federal withholding", "work - ca", "work - ny", "ca vdi", "cavdi", "oasdi", "medicare"),
    "pretax_deductions": ("401(k)", "medical pre-tax", "dental pre-tax", "vision pre-tax", "health care reimb"),
    "posttax_deductions": ("espp", "restricted stock unit offset"),
    "employer_benefits": ("401(k) match", "medical er", "dental er", "vision er", "ltd er"),
    "taxable_wages": ("taxable wages",),
}


def _clean_cell(cell: Any) -> str:
    if cell is None:
        return ""
    return normalize_ws(normalize_cid_text(str(cell)))


def _flatten_page_text(page: dict[str, Any]) -> str:
    parts: list[str] = []
    raw_text = normalize_cid_text(str(page.get("raw_text") or ""))
    if raw_text:
        parts.append(raw_text)
    for table in page.get("tables_json") or []:
        for row in table or []:
            row_txt = " ".join(_clean_cell(c) for c in (row or []) if _clean_cell(c))
            if row_txt:
                parts.append(row_txt)
    return "\n".join(parts)


def _try_parse_cents(token: str) -> int | None:
    try:
        return parse_dollars_to_cents(token)
    except ValueError:
        return None


def _is_money_like(token: str) -> bool:
    return bool(_MONEY_TOKEN_RE.fullmatch(token.strip()))


def _classify_table(table: list[list[str | None]]) -> str | None:
    if not table:
        return None
    header_cells = [_clean_cell(c).lower() for c in table[0] if _clean_cell(c)]
    header_joined = " ".join(header_cells)
    footer_joined = " ".join(_clean_cell(c).lower() for c in table[-1] if _clean_cell(c))
    all_text = " ".join(_clean_cell(c).lower() for row in table for c in (row or []) if _clean_cell(c))

    if "pay period begin" in all_text or ("company" in header_joined and ("employee id" in all_text or "pay period" in all_text)):
        return "header"
    if "gross pay" in all_text and "net pay" in all_text:
        return "summary"
    if "taxable wages" in header_joined or "oasdi - taxable wages" in all_text or "work taxable wages" in all_text:
        return "taxable_wages"
    if "marital status" in header_joined or "allowances" in header_joined or "federal w-4" in all_text or "ca de-4" in all_text:
        return "withholding_elections"
    if "payment information" in header_joined or "direct deposit" in all_text:
        return "payment_info"
    if "absence plans" in header_joined:
        return "absence"

    for sec, title in (
        ("earnings", "earnings"),
        ("employee_taxes", "employee taxes"),
        ("pretax_deductions", "pre tax deductions"),
        ("posttax_deductions", "post tax deductions"),
        ("employer_benefits", "employer paid benefits"),
    ):
        if title in header_joined or footer_joined.startswith(title):
            return sec

    for sec, hints in _SECTION_KEYWORDS.items():
        if any(hint in all_text for hint in hints):
            return sec
    return None


def _extract_header_info(header_tables: list[list[list[str | None]]], raw_text: str) -> dict[str, Any]:
    info: dict[str, Any] = {
        "company": "",
        "name": "",
        "pay_period_start": None,
        "pay_period_end": None,
        "statement_date": None,
    }
    key_map = {
        "company": "company",
        "name": "name",
        "employee name": "name",
        "pay period begin": "pay_period_start",
        "pay period end": "pay_period_end",
        "check date": "statement_date",
    }

    for table in header_tables:
        for row in table:
            cells = [_clean_cell(c) for c in (row or [])]
            for idx, cell in enumerate(cells):
                if not cell:
                    continue
                lowered = cell.lower().rstrip(":")
                if lowered in key_map and idx + 1 < len(cells) and cells[idx + 1]:
                    field = key_map[lowered]
                    val = cells[idx + 1]
                    if field in ("name", "company"):
                        info[field] = val
                    elif info[field] is None:
                        info[field] = parse_us_date(val)

        if len(table) >= 2:
            headers = [_clean_cell(c).lower().rstrip(":") for c in (table[0] or [])]
            values = [_clean_cell(c) for c in (table[1] or [])]
            for h, v in zip(headers, values):
                if h in key_map and v:
                    field = key_map[h]
                    if field in ("name", "company") and not info[field]:
                        info[field] = v
                    elif field not in ("name", "company") and info[field] is None:
                        info[field] = parse_us_date(v)

    clean_chunks = [normalize_cid_text(raw_text)]
    for table in header_tables:
        for row in table:
            for cell in row or []:
                cleaned = _clean_cell(cell)
                if cleaned:
                    clean_chunks.append(cleaned)
    clean_text = "\n".join(clean_chunks)
    if not info["company"]:
        m = _HEADER_FIELD_PATTERNS["company"].search(clean_text)
        if m:
            info["company"] = normalize_ws(m.group(1))
    if not info["name"]:
        m = _HEADER_FIELD_PATTERNS["name"].search(clean_text)
        if m:
            info["name"] = normalize_ws(m.group(1))
    if info["pay_period_start"] is None:
        m = _HEADER_FIELD_PATTERNS["pay_period_begin"].search(clean_text)
        if m:
            info["pay_period_start"] = parse_us_date(m.group(1))
    if info["pay_period_end"] is None:
        m = _HEADER_FIELD_PATTERNS["pay_period_end"].search(clean_text)
        if m:
            info["pay_period_end"] = parse_us_date(m.group(1))
    if info["statement_date"] is None:
        m = _HEADER_FIELD_PATTERNS["check_date"].search(clean_text)
        if m:
            info["statement_date"] = parse_us_date(m.group(1))

    return info


def _find_column_indices(header_row: list[str | None]) -> dict[str, int]:
    col_map: dict[str, int] = {}
    for idx, raw_cell in enumerate(header_row or []):
        txt = _clean_cell(raw_cell).lower()
        if txt in ("current", "amount"):
            col_map["current"] = idx
        elif txt == "ytd":
            col_map["ytd"] = idx
        elif txt in ("hours", "rate", "dates"):
            col_map[txt] = idx
    return col_map


def _extract_current_ytd_from_row(
    row: list[str | None],
    col_map: dict[str, int],
) -> tuple[str, int, int] | None:
    """Return (label, current_cents, ytd_cents) from a table row, assigning single amounts to YTD."""
    cells = [_clean_cell(c) for c in (row or [])]
    if not cells or not cells[0]:
        return None
    label = cells[0]

    skip_indices = {col_map[k] for k in ("dates", "hours", "rate") if k in col_map}
    cur_idx = col_map.get("current")
    ytd_idx = col_map.get("ytd")

    money_values: list[int] = []
    for idx in range(1, len(cells)):
        if idx in skip_indices:
            continue
        cell = cells[idx]
        if not cell or _DATE_RANGE_RE.fullmatch(cell):
            continue
        if _is_money_like(cell):
            parsed = _try_parse_cents(cell)
            if parsed is not None:
                money_values.append(parsed)
        elif cell == "0" and idx not in (cur_idx, ytd_idx):
            # Bare "0" in unlabeled hours/rate position
            continue
        elif cell == "0" and idx == cur_idx:
            # Explicit zero current followed by YTD amount
            continue

    if not money_values:
        return None

    # Workday quirk: when Current == 0, only one dollar token is printed -> assign to YTD.
    if len(money_values) == 1:
        if cur_idx is not None and ytd_idx is not None and ytd_idx < len(cells) and _is_money_like(cells[ytd_idx]):
            return (label, 0, money_values[0])
        if cur_idx is not None and ytd_idx is not None and cur_idx < len(cells) and _is_money_like(cells[cur_idx]) and not cells[ytd_idx]:
            return (label, 0, money_values[0])
        return (label, 0, money_values[0])

    return (label, money_values[-2], money_values[-1])


def _extract_current_ytd_from_text_line(line: str) -> tuple[str, int, int] | None:
    cleaned = normalize_ws(normalize_cid_text(line))
    if not cleaned:
        return None
    without_dates = _DATE_RANGE_RE.sub(" ", cleaned)
    matches = list(_NUMERIC_TOKEN_RE.finditer(without_dates))
    if not matches:
        return None

    # Walk backwards over contiguous numeric tokens at the tail of the line.
    tail_tokens: list[re.Match[str]] = []
    cursor = len(without_dates)
    for m in reversed(matches):
        between = without_dates[m.end():cursor].strip()
        if between:
            break
        tail_tokens.append(m)
        cursor = m.start()
    tail_tokens.reverse()
    if not tail_tokens:
        return None

    label = normalize_ws(without_dates[:tail_tokens[0].start()])
    if not label:
        return None

    money_vals: list[int] = []
    for tok_match in tail_tokens:
        tok = tok_match.group(0)
        if _is_money_like(tok):
            parsed = _try_parse_cents(tok)
            if parsed is not None:
                money_vals.append(parsed)

    if not money_vals:
        return None
    if len(money_vals) == 1:
        return (label, 0, money_vals[0])
    return (label, money_vals[-2], money_vals[-1])


def _classify_item(section: str, label: str) -> tuple[str, str, bool, bool, bool, bool, str]:
    """Map (section, raw_label) -> (category, jurisdiction, fed, ca, ny, fica, explanation)."""
    low = label.lower()
    if section == "earnings":
        if "restricted stock" in low or low == "rsu":
            return (
                "rsu_income",
                "all",
                True,
                True,
                False,
                True,
                "RSU vest ordinary wage income (taxable for Federal, CA, and FICA; NY-sourced portion tracked in NY taxable wages).",
            )
        if low == "gtl" or "group term life" in low:
            return (
                "wage_imputed",
                "all",
                True,
                True,
                False,
                True,
                "Group Term Life (GTL) imputed income for coverage over $50,000 (taxable for Federal, CA, and FICA).",
            )
        if "imputed" in low or "commuter credits" in low or "benefit credit" in low:
            return (
                "wage_imputed",
                "all",
                True,
                True,
                False,
                True,
                "Imputed employer benefit income (taxable for Federal, CA, and FICA).",
            )
        if "salary" in low:
            return (
                "wage_regular",
                "all",
                True,
                True,
                False,
                True,
                "Regular semi-monthly salary pay (taxable for Federal, CA, and FICA).",
            )
        if "wellbeing" in low:
            return (
                "wage_regular",
                "all",
                True,
                True,
                False,
                True,
                "Taxable Wellbeing reimbursement in Earnings (taxable for Federal, CA, and FICA).",
            )
        if "cell phone" in low:
            return (
                "wage_regular",
                "all",
                True,
                True,
                False,
                True,
                "Taxable cell phone stipend in Earnings (taxable for Federal, CA, and FICA).",
            )
        return (
            "wage_regular",
            "all",
            True,
            True,
            False,
            True,
            "Taxable Workday wage earning (taxable for Federal, CA, and FICA).",
        )

    if section == "employee_taxes":
        if "oasdi" in low:
            return ("withholding_oasdi", "federal", False, False, False, False, "Social Security (OASDI) payroll tax withheld.")
        if "medicare" in low:
            return ("withholding_medicare", "federal", False, False, False, False, "Medicare payroll tax withheld.")
        if "federal" in low:
            return ("withholding_fed", "federal", False, False, False, False, "Federal income tax withheld from paycheck.")
        m_st = _WORK_STATE_RE.search(label)
        st = normalize_state_code(m_st.group(1)) if m_st else None
        if st == "NY" or (st is None and ("work - ny" in low or low.endswith(" ny"))):
            return ("withholding_ny", "new_york", False, False, False, False, "New York non-resident income tax withheld.")
        if "vdi" in low or "cavdi" in low or "sdi" in low:
            return ("withholding_casdi", "california", False, False, False, False, "California VDI/SDI disability payroll tax withheld.")
        if st and st != "CA":
            return ("withholding_state", st.lower(), False, False, False, False, f"{st} state income tax withheld from paycheck.")
        return ("withholding_ca", "california", False, False, False, False, "California state income tax withheld from paycheck.")

    if section == "pretax_deductions":
        if "401(k)" in low or "401k" in low:
            return (
                "pretax_401k",
                "all",
                False,
                False,
                False,
                True,
                "Pre-tax 401(k) contribution: exempt from Federal & CA income tax, but subject to FICA (OASDI/Medicare).",
            )
        if "hsa" in low:
            return (
                "pretax_hsa",
                "all",
                False,
                True,
                False,
                False,
                "Pre-tax HSA contribution: exempt from Federal & FICA, but TAXABLE in California (CA non-conformity).",
            )
        return (
            "pretax_sec125",
            "all",
            False,
            False,
            False,
            False,
            "Section 125 pre-tax cafeteria/FSA deduction: exempt from Federal, CA, and FICA taxes.",
        )

    if section == "posttax_deductions":
        return (
            "posttax_deduction",
            "all",
            False,
            False,
            False,
            False,
            "Post-tax deduction or RSU net-share offset (does not reduce Federal, CA, or FICA taxable wages).",
        )

    if section == "employer_benefits":
        return (
            "employer_benefit_nontaxable",
            "all",
            False,
            False,
            False,
            False,
            "Employer-paid benefit or 401(k) match: non-taxable for Federal, CA, NY, and FICA.",
        )

    # taxable_wages
    if "oasdi" in low:
        return (
            "taxable_wages_oasdi",
            "federal",
            False,
            False,
            False,
            True,
            "OASDI taxable wages (Earnings minus Section 125/HSA pre-tax deductions, subject to annual SS wage cap).",
        )
    if "medicare" in low:
        return (
            "taxable_wages_medicare",
            "federal",
            False,
            False,
            False,
            True,
            "Medicare taxable wages (Earnings minus Section 125/HSA pre-tax deductions).",
        )
    if "federal" in low:
        return (
            "taxable_wages_fed",
            "federal",
            True,
            False,
            False,
            False,
            "Federal taxable wages (Earnings minus Section 125, HSA, and pre-tax 401(k) deductions).",
        )
    if "work taxable wages - ny" in low or " ny" in low:
        return (
            "taxable_wages_ny",
            "new_york",
            False,
            False,
            True,
            False,
            "New York non-resident sourced taxable wages (NY-allocated RSU/workday earnings).",
        )
    m_st = _WORK_STATE_RE.search(label)
    st = normalize_state_code(m_st.group(1)) if m_st else None
    if st and st != "CA":
        return (
            "taxable_wages_state",
            st.lower(),
            False,
            False,
            False,
            False,
            f"{st} sourced taxable wages.",
        )
    return (
        "taxable_wages_ca",
        "california",
        False,
        True,
        False,
        False,
        "California taxable wages (Earnings minus Section 125 and pre-tax 401(k); HSA remains CA-taxable).",
    )


def _extract_sections_from_text(raw_text: str) -> dict[str, list[list[str | None]]]:
    """Build synthetic section tables from raw_text when pdfplumber tables_json is empty."""
    section_headers = {
        "summary": "summary",
        "earnings": "earnings",
        "employee taxes": "employee_taxes",
        "pre tax deductions": "pretax_deductions",
        "post tax deductions": "posttax_deductions",
        "employer paid benefits": "employer_benefits",
        "taxable wages": "taxable_wages",
    }
    sections: dict[str, list[list[str | None]]] = {}
    current_sec: str | None = None
    for raw_line in normalize_cid_text(raw_text).splitlines():
        line = normalize_ws(raw_line)
        if not line:
            continue
        low = line.lower()
        matched_sec = None
        for prefix, sec_name in section_headers.items():
            if low == prefix or (sec_name == "summary" and low.startswith("summary ")):
                matched_sec = sec_name
                break
        if matched_sec:
            current_sec = matched_sec
            sections.setdefault(current_sec, [[line]])
            continue
        if current_sec is None:
            continue
        parsed = _extract_current_ytd_from_text_line(line)
        if parsed:
            lbl, cur, ytd = parsed
            sections[current_sec].append([lbl, f"{cur / 100:.2f}", f"{ytd / 100:.2f}"])
    return sections


def _make_check(
    page_number: int,
    check_name: str,
    expected_cents: int,
    actual_cents: int,
    message: str,
) -> dict[str, Any]:
    diff = actual_cents - expected_cents
    return {
        "page_number": page_number,
        "check_name": check_name,
        "expected_cents": expected_cents,
        "actual_cents": actual_cents,
        "diff_cents": diff,
        "passed": diff == 0,
        "message": message,
    }


class WorkdayPayslipParser(BaseParser):
    """Deterministic parser for multi-page Workday semi-monthly payslips."""

    name = "workday_payslip"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        for page in pages or []:
            lowered = _flatten_page_text(page).lower()
            has_sections = (
                "employee taxes" in lowered
                or "oasdi - taxable wages" in lowered
                or "work taxable wages" in lowered
                or ("earnings" in lowered and "gross pay" in lowered and "net pay" in lowered)
            )
            if "pay period begin" in lowered and ("pay period end" in lowered or has_sections):
                return 0.98
        return 0.0

    def parse(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        label_mappings: list[dict[str, Any]] | None = None,
    ) -> ParsedDocumentResult:
        line_items: list[ParsedLineItem] = []
        arithmetic_checks: list[dict[str, Any]] = []
        warnings: list[dict[str, Any]] = []
        all_elections: list[dict[str, Any]] = []
        periods: list[tuple[date | None, date | None, date | None]] = []

        latest_key: tuple[date, int] | None = None
        latest_salary_cents = 0
        latest_fed_wh_cents = 0
        latest_ca_wh_cents = 0
        detected_owner: str | None = None
        detected_institution: str | None = None
        detected_tax_year: int | None = None
        detected_states: set[str] = set()

        for idx, page in enumerate(pages or [], start=1):
            page_num = int(page.get("page_number") or idx)
            raw_text = str(page.get("raw_text") or "")
            tables = page.get("tables_json") or []

            grouped_tables: dict[str, list[list[list[str | None]]]] = {}
            for tbl in tables:
                sec = _classify_table(tbl)
                if sec:
                    grouped_tables.setdefault(sec, []).append(tbl)

            if not tables and raw_text:
                text_sections = _extract_sections_from_text(raw_text)
                for sec, tbl in text_sections.items():
                    grouped_tables.setdefault(sec, []).append(tbl)

            header_info = _extract_header_info(grouped_tables.get("header", []), raw_text)
            if header_info.get("company") and detected_institution is None:
                detected_institution = re.sub(r",?\s+Inc\.?$", "", header_info["company"], flags=re.IGNORECASE).strip()
            p_start: date | None = header_info["pay_period_start"]
            p_end: date | None = header_info["pay_period_end"]
            stmt_date: date | None = header_info["statement_date"]
            periods.append((p_start, p_end, stmt_date))

            page_owner = infer_owner_from_text(header_info.get("name") or _flatten_page_text(page)) or "user"
            if detected_owner is None:
                detected_owner = page_owner
            ref_date = p_end or stmt_date
            if ref_date and (detected_tax_year is None or ref_date.year > detected_tax_year):
                detected_tax_year = ref_date.year

            # Parse Table 8 withholding elections
            for tbl in grouped_tables.get("withholding_elections", []):
                if not tbl:
                    continue
                headers = [_clean_cell(c) for c in tbl[0]]
                for row in tbl[1:]:
                    vals = [_clean_cell(c) for c in (row or [])]
                    if not any(vals):
                        continue
                    entry = {
                        headers[i] if i < len(headers) and headers[i] else f"col_{i}": vals[i]
                        for i in range(len(vals))
                    }
                    entry["page_number"] = page_num
                    all_elections.append(entry)
                    for val in vals:
                        if "DE-4" in val.upper():
                            detected_states.add("CA")
                        elif "IT-2104" in val.upper():
                            detected_states.add("NY")

            # Parse Table 1 summary (supports both column-oriented and row-oriented layouts)
            summary: dict[str, tuple[int, int]] = {}
            for tbl in grouped_tables.get("summary", []):
                if not tbl:
                    continue
                hdr_cells = [_clean_cell(c).lower() for c in tbl[0]]
                if any(h == "gross pay" for h in hdr_cells) and any(h == "net pay" for h in hdr_cells):
                    col_to_row: dict[str, list[int]] = {}
                    for row in tbl[1:]:
                        rcells = [_clean_cell(c) for c in (row or [])]
                        if not rcells:
                            continue
                        rlabel = rcells[0].lower()
                        if rlabel in ("current", "ytd"):
                            for c_idx, h_name in enumerate(hdr_cells):
                                if not h_name or c_idx >= len(rcells):
                                    continue
                                val = _try_parse_cents(rcells[c_idx])
                                if val is not None:
                                    pair = col_to_row.setdefault(h_name, [0, 0])
                                    pair[0 if rlabel == "current" else 1] = val
                    for h_name, pair in col_to_row.items():
                        summary[h_name] = (pair[0], pair[1])
                else:
                    col_map = _find_column_indices(tbl[0])
                    for row in tbl[1:]:
                        parsed = _extract_current_ytd_from_row(row, col_map)
                        if parsed:
                            lbl, cur, ytd = parsed
                            summary[lbl.lower()] = (cur, ytd)

            # Parse data sections (Tables 2..7)
            section_sums_cur: dict[str, int] = {}
            section_sums_ytd: dict[str, int] = {}
            section_footers: dict[str, tuple[int, int]] = {}
            page_totals: dict[str, int] = {
                "sec125_cur": 0,
                "sec125_ytd": 0,
                "hsa_cur": 0,
                "hsa_ytd": 0,
                "401k_cur": 0,
                "401k_ytd": 0,
                "oasdi_wages_cur": 0,
                "oasdi_wages_ytd": 0,
                "fed_wages_cur": 0,
                "fed_wages_ytd": 0,
                "ca_wages_cur": 0,
                "ca_wages_ytd": 0,
                "salary_cur": 0,
                "fed_wh_cur": 0,
                "ca_wh_cur": 0,
            }

            ordered_sections = (
                "earnings",
                "employee_taxes",
                "pretax_deductions",
                "posttax_deductions",
                "employer_benefits",
                "taxable_wages",
            )
            footer_prefixes = {
                "earnings": "earnings",
                "employee_taxes": "employee taxes",
                "pretax_deductions": "pre tax deductions",
                "posttax_deductions": "post tax deductions",
                "employer_benefits": "employer paid benefits",
            }

            for sec in ordered_sections:
                sum_cur = 0
                sum_ytd = 0
                for tbl in grouped_tables.get(sec, []):
                    if not tbl:
                        continue
                    col_map = _find_column_indices(tbl[0])
                    start_row = 1 if (col_map or _clean_cell(tbl[0][0]).lower() in (
                        "earnings", "employee taxes", "pre tax deductions",
                        "post tax deductions", "employer paid benefits", "taxable wages",
                    )) else 0
                    for row in tbl[start_row:]:
                        cells_raw = [c for c in (row or [])]
                        first_raw = str(cells_raw[0] or "") if cells_raw else ""
                        rest_empty = all(not _clean_cell(c) for c in cells_raw[1:])
                        parsed_rows: list[tuple[str, int, int, str]] = []
                        if "\n" in first_raw or (rest_empty and _clean_cell(first_raw)):
                            for sub in first_raw.splitlines():
                                sub_clean = normalize_ws(normalize_cid_text(sub))
                                if not sub_clean:
                                    continue
                                sub_low = sub_clean.lower()
                                if sub_low.startswith("description ") or sub_low == "description":
                                    continue
                                parsed = _extract_current_ytd_from_text_line(sub_clean)
                                if parsed:
                                    parsed_rows.append((parsed[0], parsed[1], parsed[2], sub_clean))
                        else:
                            parsed = _extract_current_ytd_from_row(row, col_map)
                            if parsed:
                                raw_line_str = " | ".join(_clean_cell(c) for c in (row or []) if _clean_cell(c))
                                parsed_rows.append((parsed[0], parsed[1], parsed[2], raw_line_str))

                        for raw_label, cur_cents, ytd_cents, raw_line_str in parsed_rows:
                            low_lbl = raw_label.lower()
                            if sec in footer_prefixes and (
                                low_lbl == footer_prefixes[sec] or low_lbl == f"total {footer_prefixes[sec]}"
                            ):
                                section_footers[sec] = (cur_cents, ytd_cents)
                                continue

                            sum_cur += cur_cents
                            sum_ytd += ytd_cents

                            cat, juris, t_fed, t_ca, t_ny, t_fica, expl = _classify_item(sec, raw_label)

                            # Track key components for arithmetic checks and latest-period metadata
                            if cat == "pretax_sec125":
                                page_totals["sec125_cur"] += cur_cents
                                page_totals["sec125_ytd"] += ytd_cents
                            elif cat == "pretax_hsa":
                                page_totals["hsa_cur"] += cur_cents
                                page_totals["hsa_ytd"] += ytd_cents
                            elif cat == "pretax_401k":
                                page_totals["401k_cur"] += cur_cents
                                page_totals["401k_ytd"] += ytd_cents
                            elif cat == "taxable_wages_oasdi":
                                page_totals["oasdi_wages_cur"] = cur_cents
                                page_totals["oasdi_wages_ytd"] = ytd_cents
                            elif cat == "taxable_wages_fed":
                                page_totals["fed_wages_cur"] = cur_cents
                                page_totals["fed_wages_ytd"] = ytd_cents
                            elif cat == "taxable_wages_ca":
                                page_totals["ca_wages_cur"] = cur_cents
                                page_totals["ca_wages_ytd"] = ytd_cents
                            elif cat == "wage_regular" and "salary" in low_lbl:
                                page_totals["salary_cur"] += cur_cents
                            elif cat == "withholding_fed":
                                page_totals["fed_wh_cur"] += cur_cents
                            elif cat == "withholding_ca":
                                page_totals["ca_wh_cur"] += cur_cents

                            scopes_to_emit: list[tuple[str, int]] = []
                            if cur_cents != 0:
                                scopes_to_emit.append(("period", cur_cents))
                            if ytd_cents != 0:
                                scopes_to_emit.append(("ytd", ytd_cents))

                            item_state_code = normalize_state_code(juris)
                            if item_state_code:
                                detected_states.add(item_state_code)

                            for scope, amt in scopes_to_emit:
                                item = ParsedLineItem(
                                    page_number=page_num,
                                    category=cat,
                                    label=raw_label,
                                    raw_line=raw_line_str,
                                    amount_cents=amt,
                                    owner=page_owner,
                                    jurisdiction=juris,
                                    state_code=item_state_code,
                                    taxable_fed=t_fed,
                                    taxable_ca=t_ca,
                                    taxable_ny=t_ny,
                                    taxable_fica=t_fica,
                                    amount_scope=scope,
                                    statement_date=stmt_date,
                                    pay_period_start=p_start,
                                    pay_period_end=p_end,
                                    parser_tier="tier1",
                                    confidence_status="confirmed",
                                    explanation=expl,
                                    source_metadata={"section": sec},
                                )
                                apply_label_mapping(
                                    detected_institution or "Workday Employer",
                                    raw_label,
                                    item,
                                    label_mappings,
                                )
                                line_items.append(item)

                section_sums_cur[sec] = sum_cur
                section_sums_ytd[sec] = sum_ytd

            # Section sum checks against footer rows
            for sec, (ft_cur, ft_ytd) in section_footers.items():
                arithmetic_checks.append(
                    _make_check(
                        page_num,
                        f"{sec}_current_sum",
                        ft_cur,
                        section_sums_cur.get(sec, 0),
                        f"Page {page_num} {sec} current sum equals footer",
                    )
                )
                arithmetic_checks.append(
                    _make_check(
                        page_num,
                        f"{sec}_ytd_sum",
                        ft_ytd,
                        section_sums_ytd.get(sec, 0),
                        f"Page {page_num} {sec} YTD sum equals footer",
                    )
                )

            # Summary Net Pay arithmetic check
            if all(k in summary for k in ("gross pay", "pre tax deductions", "employee taxes", "post tax deductions", "net pay")):
                expected_net_cur = (
                    summary["gross pay"][0]
                    - summary["pre tax deductions"][0]
                    - summary["employee taxes"][0]
                    - summary["post tax deductions"][0]
                )
                arithmetic_checks.append(
                    _make_check(
                        page_num,
                        "summary_net_pay_current",
                        summary["net pay"][0],
                        expected_net_cur,
                        f"Page {page_num} Gross - PreTax - Taxes - PostTax == Net Pay (Current)",
                    )
                )

            # Cross-table taxable wage checks:
            # Earnings - Section125PreTax (- HSA) == OASDI Taxable Wages
            # OASDI Taxable Wages - 401(k) == Fed Taxable Wages
            earnings_cur = section_sums_cur.get("earnings", 0)
            earnings_ytd = section_sums_ytd.get("earnings", 0)
            if page_totals["oasdi_wages_cur"] > 0 and earnings_cur > 0:
                expected_oasdi_cur = earnings_cur - page_totals["sec125_cur"] - page_totals["hsa_cur"]
                arithmetic_checks.append(
                    _make_check(
                        page_num,
                        "earnings_minus_sec125_equals_oasdi_wages_current",
                        page_totals["oasdi_wages_cur"],
                        expected_oasdi_cur,
                        f"Page {page_num} Earnings - Section 125/HSA == OASDI Taxable Wages (Current)",
                    )
                )
            if page_totals["oasdi_wages_ytd"] > 0 and earnings_ytd > 0:
                expected_oasdi_ytd = earnings_ytd - page_totals["sec125_ytd"] - page_totals["hsa_ytd"]
                arithmetic_checks.append(
                    _make_check(
                        page_num,
                        "earnings_minus_sec125_equals_oasdi_wages_ytd",
                        page_totals["oasdi_wages_ytd"],
                        expected_oasdi_ytd,
                        f"Page {page_num} Earnings - Section 125/HSA == OASDI Taxable Wages (YTD)",
                    )
                )
            if page_totals["fed_wages_cur"] > 0 and page_totals["oasdi_wages_cur"] > 0:
                expected_fed_cur = page_totals["oasdi_wages_cur"] - page_totals["401k_cur"]
                arithmetic_checks.append(
                    _make_check(
                        page_num,
                        "oasdi_wages_minus_401k_equals_fed_wages_current",
                        page_totals["fed_wages_cur"],
                        expected_fed_cur,
                        f"Page {page_num} OASDI Taxable Wages - 401(k) == Fed Taxable Wages (Current)",
                    )
                )
            if page_totals["fed_wages_ytd"] > 0 and page_totals["oasdi_wages_ytd"] > 0:
                expected_fed_ytd = page_totals["oasdi_wages_ytd"] - page_totals["401k_ytd"]
                arithmetic_checks.append(
                    _make_check(
                        page_num,
                        "oasdi_wages_minus_401k_equals_fed_wages_ytd",
                        page_totals["fed_wages_ytd"],
                        expected_fed_ytd,
                        f"Page {page_num} OASDI Taxable Wages - 401(k) == Fed Taxable Wages (YTD)",
                    )
                )

            page_key = (p_end or stmt_date or date.min, page_num)
            if latest_key is None or page_key > latest_key:
                latest_key = page_key
                latest_salary_cents = page_totals["salary_cur"]
                latest_fed_wh_cents = page_totals["fed_wh_cur"]
                latest_ca_wh_cents = page_totals["ca_wh_cur"]

        for chk in arithmetic_checks:
            if not chk["passed"]:
                warnings.append(
                    {
                        "code": "payslip_arithmetic_mismatch",
                        "severity": "warning",
                        "title": f"Arithmetic mismatch on page {chk['page_number']}: {chk['check_name']}",
                        "message": chk["message"],
                        "details": chk,
                    }
                )

        suggested_filename = _build_workday_filename(periods)
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="payslip",
            doc_owner=detected_owner or "user",
            tax_year=detected_tax_year,
            institution=detected_institution or "Workday Employer",
            tax_wrapper="taxable",
            confidence=0.98,
            parse_status="parsed",
            line_items=line_items,
            detected_states=sorted(detected_states),
            metadata={
                "ytd_taxes_available": True,
                "pay_frequency": "semi_monthly",
                "regular_salary_cents": latest_salary_cents,
                "regular_fed_withholding_cents": latest_fed_wh_cents,
                "regular_ca_withholding_cents": latest_ca_wh_cents,
                "withholding_elections": all_elections,
            },
            warnings=warnings,
            arithmetic_checks=arithmetic_checks,
            suggested_folder_category="Payslips",
            suggested_filename=suggested_filename,
        )


def _build_workday_filename(periods: list[tuple[date | None, date | None, date | None]]) -> str | None:
    end_dates = [p_end or stmt for _start, p_end, stmt in periods if (p_end or stmt) is not None]
    if not end_dates:
        return None
    if len(end_dates) >= 2 and len({(d.year, d.month) for d in end_dates}) == 1:
        return f"Payslip - {end_dates[0].strftime('%B')}.pdf"
    latest = max(end_dates)
    return f"Payslip - {latest.strftime('%B')} {latest.day}.pdf"
