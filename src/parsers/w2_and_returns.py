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
    return [
        (int(p.get("page_number") or idx), normalize_cid_text(str(p.get("raw_text") or "")))
        for idx, p in enumerate(pages, start=1)
    ]


class W2Parser(BaseParser):
    """Deterministic Tier 1 parser for IRS Form W-2 Wage and Tax Statements."""

    name = "form_w2"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        norm = _normalized_pages(pages)
        lower = "\n".join(txt for _, txt in norm).lower()
        if ("form w-2" in lower or "wage and tax statement" in lower) and "w-2g" not in lower:
            return 0.96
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
        lower = full_text.lower()

        owner = infer_owner_from_text(full_text) or "user"
        institution = self._infer_employer(full_text, lower)
        ym = re.search(r"(?:Wage\s+and\s+Tax\s+Statement|Form\s+W-2)\s*(20\d{2})", full_text, re.IGNORECASE)
        tax_year = int(ym.group(1)) if ym else (int(m.group(1)) if (m := _YEAR_RE.search(full_text)) else None)

        p1 = norm[0][0] if norm else 1
        items: list[ParsedLineItem] = []

        box_specs: list[tuple[str, str, str, bool, bool, bool, bool, str, str]] = [
            (
                rf"(?:^|\s{{2,}}|\n)\s*1\s+Wages,\s*tips,\s*other\s+comp[^\n$]*?{_MONEY_RE}",
                "w2_box1_wages",
                "W-2 Box 1 Federal Taxable Wages",
                True,
                False,
                False,
                False,
                "fed",
                "Federal taxable wages reported in Form W-2 Box 1 (supersedes payslip YTD).",
            ),
            (
                rf"(?:^|\s{{2,}}|\n)\s*2\s+Federal\s+income\s+tax\s+withheld[^\n$]*?{_MONEY_RE}",
                "withholding_fed",
                "W-2 Box 2 Federal Tax Withheld",
                False,
                False,
                False,
                False,
                "fed",
                "Total Federal income tax withheld reported in Form W-2 Box 2.",
            ),
            (
                rf"(?:^|\s{{2,}}|\n)\s*3\s+Social\s+security\s+wages[^\n$]*?{_MONEY_RE}",
                "w2_box3_ss_wages",
                "W-2 Box 3 Social Security Wages",
                False,
                False,
                False,
                True,
                "fed",
                "OASDI Social Security taxable wages (capped at annual wage base).",
            ),
            (
                rf"(?:^|\s{{2,}}|\n)\s*4\s+Social\s+security\s+tax\s+withheld[^\n$]*?{_MONEY_RE}",
                "withholding_oasdi",
                "W-2 Box 4 Social Security Tax Withheld",
                False,
                False,
                False,
                False,
                "fed",
                "OASDI Social Security tax withheld (6.2% up to wage base).",
            ),
            (
                rf"(?:^|\s{{2,}}|\n)\s*5\s+Medicare\s+wages\s+and\s+tips[^\n$]*?{_MONEY_RE}",
                "w2_box5_medicare_wages",
                "W-2 Box 5 Medicare Wages",
                False,
                False,
                False,
                True,
                "fed",
                "Medicare taxable wages (no cap; includes 401(k) deferrals and RSU income).",
            ),
            (
                rf"(?:^|\s{{2,}}|\n)\s*6\s+Medicare\s+tax\s+withheld[^\n$]*?{_MONEY_RE}",
                "withholding_medicare",
                "W-2 Box 6 Medicare Tax Withheld",
                False,
                False,
                False,
                False,
                "fed",
                "Total Medicare tax withheld (1.45% base + 0.9% Additional Medicare over $200k).",
            ),
        ]

        for pat, cat, lbl, tfed, tca, tny, tfica, juris, expl in box_specs:
            m = re.search(pat, full_text, re.IGNORECASE | re.MULTILINE)
            if not m:
                continue
            item = ParsedLineItem(
                page_number=p1,
                category=cat,
                label=lbl,
                raw_line=m.group(0).strip(),
                amount_cents=parse_dollars_to_cents(m.group(1)),
                owner=owner,
                jurisdiction=juris,
                taxable_fed=tfed,
                taxable_ca=tca,
                taxable_ny=tny,
                taxable_fica=tfica,
                amount_scope="annual",
                explanation=expl,
            )
            items.append(apply_label_mapping(institution, lbl, item, label_mappings))

        # Box 12 codes: D (401k), W (HSA), DD (Employer health coverage)
        box12_specs: dict[str, tuple[str, str, bool, str]] = {
            "D": ("w2_box12_d", "W-2 Box 12 Code D (401(k))", False, "Pre-tax 401(k) elective deferrals (informational; excluded from Box 1)."),
            "W": ("w2_box12_w", "W-2 Box 12 Code W (HSA)", True, "Employer + pre-tax HSA contributions: excluded Federal, taxable in California (non-conformity)."),
            "DD": ("w2_box12_dd", "W-2 Box 12 Code DD (Health Coverage)", False, "Informational cost of employer-sponsored health coverage (non-taxable)."),
        }
        box12_re = re.compile(
            rf"(?:^|\s{{2,}}|\n)\s*12[a-d]?\s+(?:Code\s+)?(D|W|DD)\s+{_MONEY_RE}",
            re.IGNORECASE | re.MULTILINE,
        )
        for m in box12_re.finditer(full_text):
            code = m.group(1).upper()
            cat, lbl, tca, expl = box12_specs[code]
            item = ParsedLineItem(
                page_number=p1,
                category=cat,
                label=lbl,
                raw_line=m.group(0).strip(),
                amount_cents=parse_dollars_to_cents(m.group(2)),
                owner=owner,
                jurisdiction="ca" if tca else "all",
                taxable_fed=False,
                taxable_ca=tca,
                taxable_ny=False,
                taxable_fica=False,
                amount_scope="informational",
                explanation=expl,
            )
            items.append(apply_label_mapping(institution, lbl, item, label_mappings))

        # Box 15-17 State rows (CA / NY / TX / WA / other)
        detected_states: list[str] = []
        state_re = re.compile(
            rf"15\s+State\s+([A-Z]{{2}})\b[^\n$]*?"
            rf"16\s+State\s+wages[^\n$]*?{_MONEY_RE}"
            rf"(?:[^\n$]*?17\s+State\s+income\s+tax[^\n$]*?{_MONEY_RE})?",
            re.IGNORECASE,
        )
        for m in state_re.finditer(full_text):
            st = m.group(1).upper()
            if st not in detected_states:
                detected_states.append(st)
            wages_cents = parse_dollars_to_cents(m.group(2))
            tax_cents = parse_dollars_to_cents(m.group(3)) if m.group(3) else 0
            st_lower = st.lower()
            wage_cat = f"w2_box16_{st_lower}_wages" if st in ("CA", "NY") else "w2_box16_state_wages"
            wh_cat = f"withholding_{st_lower}" if st in ("CA", "NY") else "withholding_state"
            wage_item = ParsedLineItem(
                page_number=p1,
                category=wage_cat,
                label=f"W-2 Box 16 {st} State Wages",
                raw_line=m.group(0).strip(),
                amount_cents=wages_cents,
                owner=owner,
                jurisdiction=st_lower,
                state_code=st,
                taxable_fed=False,
                taxable_ca=(st == "CA"),
                taxable_ny=(st == "NY"),
                taxable_fica=False,
                amount_scope="annual",
                explanation=f"{st} state taxable wages reported on Form W-2 Box 16.",
            )
            items.append(apply_label_mapping(institution, wage_item.label, wage_item, label_mappings))
            if m.group(3) is not None or tax_cents > 0:
                wh_item = ParsedLineItem(
                    page_number=p1,
                    category=wh_cat,
                    label=f"W-2 Box 17 {st} State Tax Withheld",
                    raw_line=m.group(0).strip(),
                    amount_cents=tax_cents,
                    owner=owner,
                    jurisdiction=st_lower,
                    state_code=st,
                    taxable_fed=False,
                    taxable_ca=False,
                    taxable_ny=False,
                    taxable_fica=False,
                    amount_scope="annual",
                    explanation=f"{st} state income tax withheld reported on Form W-2 Box 17.",
                )
                items.append(apply_label_mapping(institution, wh_item.label, wh_item, label_mappings))

        yr_suffix = f" ({tax_year})" if tax_year else ""
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="w2",
            doc_owner=owner,
            tax_year=tax_year,
            institution=institution,
            tax_wrapper="taxable",
            confidence=0.96,
            parse_status="parsed",
            line_items=items,
            detected_states=detected_states,
            suggested_folder_category="W-2",
            suggested_filename=f"W-2 - {institution}{yr_suffix}.pdf",
        )

    def _infer_employer(self, full_text: str, lowered: str) -> str:
        m = re.search(r"Employer(?:['\u2019]s)?\s*(?:name)?[:\s]+([^\n]+)", full_text, re.IGNORECASE)
        if m:
            candidate = m.group(1).strip()[:80]
            if candidate and not candidate.lower().startswith("address"):
                return candidate
        if "state of california" in lowered or "cal employee connect" in lowered:
            return "State of California"
        return "Employer"


class PriorYearReturnParser(BaseParser):
    """Deterministic Tier 1 parser for prior-year Form 1040, CA Form 540, and NY IT-203 returns."""

    name = "prior_year_return"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        norm = _normalized_pages(pages)
        lower = "\n".join(txt for _, txt in norm).lower()
        has_1040 = "form 1040" in lower or "u.s. individual income tax return" in lower
        has_540 = "form 540" in lower or "california resident income tax return" in lower
        has_it203 = "it-203" in lower or "nonresident and part-year resident income tax return" in lower
        if has_1040 or has_540 or has_it203:
            return 0.92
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
        lower = full_text.lower()

        ym = re.search(r"(?:Form\s+(?:1040|540|IT-203)|Tax\s+Return)[^\n]*?(20\d{2})", full_text, re.IGNORECASE)
        tax_year = int(ym.group(1)) if ym else (int(m.group(1)) if (m := _YEAR_RE.search(full_text)) else None)
        filing_status = "mfj" if "married filing jointly" in lower else "mfj"

        items: list[ParsedLineItem] = []
        summary: dict[str, Any] = {
            "filing_status": filing_status,
            "fed_agi_cents": 0,
            "fed_total_tax_cents": 0,
            "ca_agi_cents": 0,
            "ca_total_tax_cents": 0,
            "ny_agi_cents": 0,
            "ny_total_tax_cents": 0,
        }
        forms_found: list[str] = []

        for pnum, txt in norm:
            t_low = txt.lower()
            if "form 1040" in t_low or "u.s. individual income tax return" in t_low:
                forms_found.append("1040")
                items.extend(
                    self._extract_return_fields(
                        txt,
                        page_number=pnum,
                        specs=[
                            (rf"(?:\b11\b\s+)?Adjusted\s+gross\s+income[^\n$]*?{_MONEY_RE}", "prior_year_fed_agi", "Form 1040 Adjusted Gross Income", "fed_agi_cents", "Prior-year Federal AGI used to determine 100% vs 110% Safe Harbor threshold ($150k MFJ)."),
                            (rf"(?:\b24\b\s+)?Total\s+tax[^\n$]*?{_MONEY_RE}", "prior_year_fed_total_tax", "Form 1040 Total Tax", "fed_total_tax_cents", "Prior-year Federal total tax (Form 1040 Line 24) used for Safe Harbor baseline."),
                        ],
                        summary=summary,
                        jurisdiction="fed",
                        label_mappings=label_mappings,
                    )
                )

            if "form 540" in t_low or "california resident income tax return" in t_low:
                forms_found.append("CA 540")
                items.extend(
                    self._extract_return_fields(
                        txt,
                        page_number=pnum,
                        specs=[
                            (rf"(?:\b17\b\s+)?(?:CA\s+AGI|California\s+adjusted\s+gross\s+income)[^\n$]*?{_MONEY_RE}", "prior_year_ca_agi", "CA Form 540 California AGI", "ca_agi_cents", "Prior-year California AGI from Form 540."),
                            (rf"(?:\b64\b\s+)?Total\s+tax[^\n$]*?{_MONEY_RE}", "prior_year_ca_total_tax", "CA Form 540 Total Tax", "ca_total_tax_cents", "Prior-year California total tax (Form 540) used for FTB Safe Harbor baseline."),
                        ],
                        summary=summary,
                        jurisdiction="ca",
                        label_mappings=label_mappings,
                    )
                )

            if "it-203" in t_low or "nonresident and part-year resident income tax return" in t_low:
                forms_found.append("NY IT-203")
                items.extend(
                    self._extract_return_fields(
                        txt,
                        page_number=pnum,
                        specs=[
                            (rf"(?:\b19\b\s+)?Federal\s+(?:AGI|adjusted\s+gross\s+income)[^\n$]*?{_MONEY_RE}", "prior_year_ny_fed_agi", "NY IT-203 Federal AGI", "ny_agi_cents", "Federal AGI reported on NY Form IT-203."),
                            (rf"(?:\b50\b\s+)?(?:NY\s+tax|Total\s+New\s+York\s+State\s+tax|Allocated\s+New\s+York\s+State\s+tax)[^\n$]*?{_MONEY_RE}", "prior_year_ny_total_tax", "NY IT-203 Total NY Tax", "ny_total_tax_cents", "Prior-year New York State tax (Form IT-203) used for NY Safe Harbor baseline."),
                        ],
                        summary=summary,
                        jurisdiction="ny",
                        label_mappings=label_mappings,
                    )
                )

        forms_label = " + ".join(dict.fromkeys(forms_found)) if forms_found else "Prior-Year Return"
        yr_str = str(tax_year) if tax_year else "Prior"
        detected_states: list[str] = []
        state_returns: dict[str, dict[str, int]] = {}
        if "CA 540" in forms_found:
            detected_states.append("CA")
            state_returns["CA"] = {
                "agi_cents": int(summary.get("ca_agi_cents") or 0),
                "total_tax_cents": int(summary.get("ca_total_tax_cents") or 0),
            }
        if "NY IT-203" in forms_found:
            detected_states.append("NY")
            state_returns["NY"] = {
                "agi_cents": int(summary.get("ny_agi_cents") or 0),
                "total_tax_cents": int(summary.get("ny_total_tax_cents") or 0),
            }
        summary["state_returns_json"] = state_returns
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="tax_return",
            doc_owner="joint",
            tax_year=tax_year,
            institution="Tax Return",
            tax_wrapper="taxable",
            confidence=0.92,
            parse_status="needs_confirmation",
            line_items=items,
            detected_states=detected_states,
            metadata={"prior_year_summary": summary, "forms_detected": list(dict.fromkeys(forms_found))},
            suggested_folder_category="Tax Returns",
            suggested_filename=f"Tax Return - {yr_str} ({forms_label}).pdf",
        )

    def _extract_return_fields(
        self,
        text: str,
        *,
        page_number: int,
        specs: list[tuple[str, str, str, str, str]],
        summary: dict[str, Any],
        jurisdiction: str,
        label_mappings: list[dict[str, Any]] | None,
    ) -> list[ParsedLineItem]:
        out: list[ParsedLineItem] = []
        for pat, cat, lbl, sum_key, expl in specs:
            m = re.search(pat, text, re.IGNORECASE | re.MULTILINE)
            if not m:
                continue
            cents = parse_dollars_to_cents(m.group(1))
            summary[sum_key] = cents
            item = ParsedLineItem(
                page_number=page_number,
                category=cat,
                label=lbl,
                raw_line=m.group(0).strip(),
                amount_cents=cents,
                owner="joint",
                jurisdiction=jurisdiction,
                taxable_fed=False,
                taxable_ca=False,
                taxable_ny=False,
                taxable_fica=False,
                amount_scope="informational",
                confidence_status="needs_confirmation",
                explanation=expl,
            )
            out.append(apply_label_mapping("Tax Return", lbl, item, label_mappings))
        return out
