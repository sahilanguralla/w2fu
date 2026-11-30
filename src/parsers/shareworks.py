from __future__ import annotations

from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from typing import Any

from src.account_registry import infer_owner_from_text
from src.parsers.base import (
    BaseParser,
    ParsedDocumentResult,
    ParsedLineItem,
    ParsedRsuRelease,
    apply_label_mapping,
    normalize_cid_text,
    parse_dollars_to_cents,
    parse_us_date,
)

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

_PERIOD_RE = re.compile(
    r"For\s+the\s+Period\s+([A-Za-z]+)\s+(\d{1,2})\s*[—–-]\s*([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})",
    re.IGNORECASE,
)
_NUMERIC_PERIOD_RE = re.compile(
    r"For\s+the\s+Period\s+(\d{1,2}/\d{1,2}/\d{2,4})\s*[—–-]\s*(\d{1,2}/\d{1,2}/\d{2,4})",
    re.IGNORECASE,
)
_PLAN_RE = re.compile(r"Plan\s+Number:\s*([A-Za-z0-9]+)", re.IGNORECASE)
_ACCT_NUMBER_LAST4_RE = re.compile(
    r"Account\s+number:\s*(?=[A-Za-z0-9*-]*\d)[A-Za-z0-9*-]*?([A-Za-z0-9]{4})\b",
    re.IGNORECASE,
)
_LAST4_RE = re.compile(r"(?:CS)?\*+(\d{4})")
_YEAR_RE = re.compile(r"\b(20\d{2})\b")

_OPENING_SHARES_RE = re.compile(
    r"Opening\s+(?:Value|Balance|Shares)[^\n]*?(?<!\$)\b([\d,]+\.\d{3,4})\b",
    re.IGNORECASE,
)
_CLOSING_SHARES_RE = re.compile(
    r"Closing\s+(?:Value|Balance|Shares)[^\n]*?(?<!\$)\b([\d,]+\.\d{3,4})\b",
    re.IGNORECASE,
)
_SHARE_PRICE_RE = re.compile(
    r"Share\s+Price[^\d\n]*\$?([\d,]+\.\d{2,4})",
    re.IGNORECASE,
)

_FMV_LINE_4DEC_RE = re.compile(
    r"^\s*(\d{1,2}/\d{1,2}/\d{2,4})\s+[A-Za-z][A-Za-z\s]{1,25}?\s+[\d,]+\.\d{3}\s+\$?([\d,]+\.\d{4})\b"
)
_FMV_LINE_2DEC_RE = re.compile(
    r"^\s*(\d{1,2}/\d{1,2}/\d{2,4})\s+[A-Za-z][A-Za-z\s]{1,25}?\s+[\d,]+\.\d{3}\s+\$?([\d,]+\.\d{2})\b"
)
_RELEASE_LINE1_RE = re.compile(
    r"^\s*(\d{1,2}/\d{1,2}/\d{2,4})\s+Release\s+([A-Za-z0-9_-]+)\s+"
    r"([\d,]+\.\d+)\s+(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)\s+"
    r"(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)\s+(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)\s*$"
)
_RELEASE_LINE2_RE = re.compile(
    r"^\s*(\d{1,2}/\d{1,2}/\d{2,4})\s+RST\s+\$?([\d,]+\.\d{2,4})\s+(-?[\d,]+\.\d+)\s*$"
)
_RELEASE_LINE3_RE = re.compile(r"^\s*(-?[\d,]+\.\d+)\b")

_MONEY_TOKEN = r"(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)"
_DETAIL_TOTAL_RE = re.compile(
    rf"Total\s+(Short|Long)\s+Term\s*[–—-]\s*(Noncovered|Covered)\s+Securities\s+"
    rf"{_MONEY_TOKEN}\s+{_MONEY_TOKEN}\s+{_MONEY_TOKEN}",
    re.IGNORECASE,
)


def _normalized_pages(pages: list[dict[str, Any]]) -> list[tuple[int, str]]:
    out: list[tuple[int, str]] = []
    for idx, page in enumerate(pages, start=1):
        pnum = int(page.get("page_number") or idx)
        txt = normalize_cid_text(str(page.get("raw_text") or ""))
        out.append((pnum, txt))
    return out


def _to_decimal(raw: str) -> Decimal | None:
    try:
        return Decimal(raw.replace(",", "").strip())
    except (InvalidOperation, ValueError):
        return None


def _is_shareworks_1099b_text(lowered: str) -> bool:
    return (
        "stock plan account" in lowered
        and ("form 1099" in lowered or "consolidated tax summary" in lowered)
        and (
            "shareworks.com" in lowered
            or "morgan stanley capital management" in lowered
            or ("morgan stanley" in lowered and "plan number:" in lowered)
        )
    )


class ShareworksQuarterlyParser(BaseParser):
    """Deterministic Tier 1 parser for Morgan Stanley / Shareworks quarterly RSU statements."""

    name = "shareworks_quarterly"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        norm = _normalized_pages(pages)
        full_lower = "\n".join(txt for _, txt in norm).lower()
        if _is_shareworks_1099b_text(full_lower):
            return 0.0
        has_ms = "morgan stanley" in full_lower
        has_sw = "www.shareworks.com" in full_lower or "plan number:" in full_lower
        has_section = (
            "stock option and award activity" in full_lower
            or "share purchase and holdings summary" in full_lower
            or "share purchase and holdings" in full_lower
        )
        if has_ms and has_sw and has_section:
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
        full_lower = full_text.lower()

        # Identify owner via configured keywords rather than fixed mailing-address order.
        owner = infer_owner_from_text(full_text) or "user"

        plan_match = _PLAN_RE.search(full_text)
        plan_number = plan_match.group(1).strip() if plan_match else ""
        last4_match = _ACCT_NUMBER_LAST4_RE.search(full_text) or _LAST4_RE.search(full_text)
        account_last4 = last4_match.group(1) if last4_match else ""

        tax_year, quarter, period_end = self._extract_period(full_text)
        opening_shares, closing_shares, share_price_cents = self._extract_page1_summary(norm)
        fmv_by_date = self._extract_page3_fmvs(norm)
        releases, release_checks, warnings = self._extract_releases(norm, fmv_by_date)

        arithmetic_checks = list(release_checks)
        if opening_shares is not None and closing_shares is not None:
            total_net = sum((r.net_shares for r in releases), Decimal("0"))
            expected_closing = opening_shares + total_net
            roll_ok = abs(expected_closing - closing_shares) <= Decimal("0.001")
            arithmetic_checks.append(
                {
                    "name": "shareworks_quarterly_share_rollforward",
                    "passed": roll_ok,
                    "expected": str(closing_shares),
                    "actual": str(expected_closing),
                }
            )
            if not roll_ok:
                warnings.append(
                    {
                        "code": "shareworks_rollforward_mismatch",
                        "severity": "warning",
                        "title": "Shareworks share roll-forward mismatch",
                        "message": (
                            f"Opening ({opening_shares}) + Net Released ({total_net}) = "
                            f"{expected_closing}, expected Closing ({closing_shares})."
                        ),
                    }
                )

        line_items = self._build_line_items(releases, owner, label_mappings)

        if tax_year and quarter:
            suggested_filename = f"Shareworks - {tax_year} Q{quarter} Statement.pdf"
        elif period_end is not None:
            suggested_filename = f"Shareworks - {period_end.isoformat()} Statement.pdf"
        else:
            suggested_filename = "Shareworks - RSU Statement.pdf"

        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="rsu_statement",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Shareworks",
            account_last4=account_last4,
            plan_number=plan_number,
            tax_wrapper="taxable",
            confidence=0.98,
            parse_status="parsed",
            line_items=line_items,
            rsu_releases=releases,
            metadata={
                "quarter": quarter,
                "period_end": period_end.isoformat() if period_end else None,
                "opening_shares": str(opening_shares) if opening_shares is not None else None,
                "closing_shares": str(closing_shares) if closing_shares is not None else None,
                "closing_share_price_cents": share_price_cents,
                "fmv_prices_by_date": {d.isoformat(): v for d, v in sorted(fmv_by_date.items())},
                "total_taxes_cents": sum(r.total_taxes_cents for r in releases),
            },
            warnings=warnings,
            arithmetic_checks=arithmetic_checks,
            suggested_folder_category="RSU - Shareworks",
            suggested_filename=suggested_filename,
        )

    def _extract_period(self, full_text: str) -> tuple[int | None, int | None, date | None]:
        m = _PERIOD_RE.search(full_text)
        if m:
            end_month_name, end_day_s, year_s = m.group(3), m.group(4), m.group(5)
            end_month = _MONTH_MAP.get(end_month_name.lower())
            tax_year = int(year_s)
            if end_month is not None:
                quarter = (end_month - 1) // 3 + 1
                try:
                    period_end = date(tax_year, end_month, int(end_day_s))
                except ValueError:
                    period_end = None
                return tax_year, quarter, period_end

        m_num = _NUMERIC_PERIOD_RE.search(full_text)
        if m_num:
            end_dt = parse_us_date(m_num.group(2))
            if end_dt is not None:
                return end_dt.year, (end_dt.month - 1) // 3 + 1, end_dt

        ym = _YEAR_RE.search(full_text)
        return (int(ym.group(1)) if ym else None), None, None

    def _extract_page1_summary(
        self, norm: list[tuple[int, str]]
    ) -> tuple[Decimal | None, Decimal | None, int | None]:
        p1_text = norm[0][1] if norm else ""
        om = _OPENING_SHARES_RE.search(p1_text)
        cm = _CLOSING_SHARES_RE.search(p1_text)
        pm = _SHARE_PRICE_RE.search(p1_text)
        opening = _to_decimal(om.group(1)) if om else None
        closing = _to_decimal(cm.group(1)) if cm else None
        price_cents = parse_dollars_to_cents(pm.group(1)) if pm else None
        return opening, closing, price_cents

    def _extract_page3_fmvs(self, norm: list[tuple[int, str]]) -> dict[date, int]:
        fmvs: dict[date, int] = {}
        for _, txt in norm:
            if "share purchase and holdings" not in txt.lower():
                continue
            for line in txt.splitlines():
                m = _FMV_LINE_4DEC_RE.match(line) or _FMV_LINE_2DEC_RE.match(line)
                if not m:
                    continue
                dt = parse_us_date(m.group(1))
                if dt is not None:
                    fmvs[dt] = parse_dollars_to_cents(m.group(2))
        return fmvs

    def _extract_releases(
        self,
        norm: list[tuple[int, str]],
        fmv_by_date: dict[date, int],
    ) -> tuple[list[ParsedRsuRelease], list[dict[str, Any]], list[dict[str, Any]]]:
        releases: list[ParsedRsuRelease] = []
        checks: list[dict[str, Any]] = []
        warnings: list[dict[str, Any]] = []
        in_activity = False

        for pnum, txt in norm:
            if "stock option and award activity" in txt.lower():
                in_activity = True
            if not in_activity:
                continue

            lines = [ln.strip() for ln in txt.splitlines() if ln.strip()]
            idx = 0
            while idx < len(lines):
                m1 = _RELEASE_LINE1_RE.match(lines[idx])
                if not m1:
                    idx += 1
                    continue
                if idx + 2 >= len(lines):
                    break
                m2 = _RELEASE_LINE2_RE.match(lines[idx + 1])
                m3 = _RELEASE_LINE3_RE.match(lines[idx + 2])
                if not (m2 and m3):
                    idx += 1
                    continue

                vest_dt = parse_us_date(m1.group(1))
                settlement_dt = parse_us_date(m2.group(1))
                gross_shares = _to_decimal(m1.group(3)) or Decimal("0")
                gross_proceeds_cents = abs(parse_dollars_to_cents(m1.group(4)))
                total_taxes_cents = abs(parse_dollars_to_cents(m1.group(5)))
                sale_price_cents = parse_dollars_to_cents(m2.group(2))
                tax_shares_sold = abs(_to_decimal(m2.group(3)) or Decimal("0"))
                net_shares = abs(_to_decimal(m3.group(1)) or Decimal("0"))

                if vest_dt is not None:
                    vest_fmv_cents = fmv_by_date.get(vest_dt)
                    releases.append(
                        ParsedRsuRelease(
                            grant_label=m1.group(2),
                            vest_date=vest_dt,
                            settlement_date=settlement_dt,
                            gross_shares=gross_shares,
                            tax_shares_sold=tax_shares_sold,
                            net_shares=net_shares,
                            vest_fmv_cents=vest_fmv_cents,
                            sale_price_cents=sale_price_cents,
                            gross_proceeds_cents=gross_proceeds_cents,
                            total_taxes_cents=total_taxes_cents,
                            page_number=pnum,
                        )
                    )
                    share_sum = tax_shares_sold + net_shares
                    ok = abs(share_sum - gross_shares) <= Decimal("0.001")
                    checks.append(
                        {
                            "name": f"release_shares_{m1.group(2)}_{vest_dt.isoformat()}",
                            "passed": ok,
                            "expected": str(gross_shares),
                            "actual": str(share_sum),
                        }
                    )
                    if not ok:
                        warnings.append(
                            {
                                "code": "shareworks_release_share_mismatch",
                                "severity": "warning",
                                "title": f"Release share mismatch ({m1.group(2)} on {vest_dt.isoformat()})",
                                "message": (
                                    f"Tax shares ({tax_shares_sold}) + net shares ({net_shares}) = "
                                    f"{share_sum}, expected gross shares ({gross_shares})."
                                ),
                            }
                        )
                idx += 3

        return releases, checks, warnings

    def _build_line_items(
        self,
        releases: list[ParsedRsuRelease],
        owner: str,
        label_mappings: list[dict[str, Any]] | None,
    ) -> list[ParsedLineItem]:
        grouped: dict[date, list[ParsedRsuRelease]] = {}
        for rel in releases:
            grouped.setdefault(rel.vest_date, []).append(rel)

        items: list[ParsedLineItem] = []
        for vest_dt in sorted(grouped):
            rels = grouped[vest_dt]
            income_cents = 0
            used_fmv = False
            for r in rels:
                if r.vest_fmv_cents is not None:
                    used_fmv = True
                    income_cents += int(
                        (r.gross_shares * Decimal(r.vest_fmv_cents)).quantize(
                            Decimal("1"), rounding=ROUND_HALF_UP
                        )
                    )
                else:
                    income_cents += r.gross_proceeds_cents

            total_gross = sum((r.gross_shares for r in rels), Decimal("0"))
            total_taxes = sum(r.total_taxes_cents for r in rels)
            grants = [r.grant_label for r in rels]
            page_num = rels[0].page_number

            inc_item = ParsedLineItem(
                page_number=page_num,
                category="rsu_income",
                label=f"RSU Vest Income ({vest_dt.isoformat()})",
                raw_line=f"{vest_dt.isoformat()} Release {', '.join(grants)} {total_gross} shares",
                amount_cents=income_cents,
                owner=owner,
                jurisdiction="all",
                taxable_fed=True,
                taxable_ca=True,
                taxable_ny=False,
                taxable_fica=False,
                amount_scope="period",
                statement_date=vest_dt,
                explanation=(
                    "RSU vest FMV is ordinary W-2 wage income; "
                    "multi-state nonresident allocation is computed per grant by the RSU engine "
                    "and reconciled against employer payslips/W-2 to prevent double counting."
                ),
                source_metadata={
                    "vest_date": vest_dt.isoformat(),
                    "grants": grants,
                    "gross_shares": str(total_gross),
                    "vest_fmv_cents": rels[0].vest_fmv_cents,
                    "used_page3_fmv": used_fmv,
                },
            )
            items.append(apply_label_mapping("Shareworks", inc_item.label, inc_item, label_mappings))

            wh_item = ParsedLineItem(
                page_number=page_num,
                category="rsu_withholding_total",
                label=f"RSU Sell-to-Cover Withholding ({vest_dt.isoformat()})",
                raw_line=f"{vest_dt.isoformat()} Total Taxes ${total_taxes / 100:,.2f}",
                amount_cents=total_taxes,
                owner=owner,
                jurisdiction="all",
                taxable_fed=False,
                taxable_ca=False,
                taxable_ny=False,
                taxable_fica=False,
                amount_scope="period",
                statement_date=vest_dt,
                explanation=(
                    "Combined Federal/State/FICA sell-to-cover tax withholding from Shareworks; "
                    "reconciled against employer payslips/W-2 so withholding is never double-counted."
                ),
                source_metadata={
                    "vest_date": vest_dt.isoformat(),
                    "grants": grants,
                },
            )
            items.append(apply_label_mapping("Shareworks", wh_item.label, wh_item, label_mappings))

        return items


class Shareworks1099BParser(BaseParser):
    """Deterministic Tier 1 parser for Shareworks Stock Plan Form 1099-B / Consolidated Tax Summary."""

    name = "shareworks_1099b"
    version = "1.0"

    def can_parse(self, pages: list[dict[str, Any]], filename: str) -> float:
        norm = _normalized_pages(pages)
        full_lower = "\n".join(txt for _, txt in norm).lower()
        return 0.98 if _is_shareworks_1099b_text(full_lower) else 0.0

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
        plan_match = _PLAN_RE.search(full_text)
        plan_number = plan_match.group(1).strip() if plan_match else ""
        last4_match = _ACCT_NUMBER_LAST4_RE.search(full_text) or _LAST4_RE.search(full_text)
        account_last4 = last4_match.group(1) if last4_match else ""

        ym = re.search(r"(?:20\d{2})\s+FORM\s+1099|TAX\s+YEAR\s+(20\d{2})", full_text, re.IGNORECASE)
        if ym:
            tax_year = int(ym.group(1) or re.search(r"20\d{2}", ym.group(0)).group(0))  # type: ignore[union-attr]
        else:
            y_any = _YEAR_RE.search(full_text)
            tax_year = int(y_any.group(1)) if y_any else None

        summary_page, summary_text = self._find_summary_page(norm)
        div_summary = self._parse_1099div_summary(summary_text)
        b_summary = self._parse_1099b_summary(summary_text)
        detail_totals = self._parse_detail_totals(norm)

        st_proc = detail_totals["short"]["proceeds"]
        st_basis = detail_totals["short"]["basis"]
        st_wash = detail_totals["short"]["wash"]
        st_irs_basis = detail_totals["short"]["irs_basis"]
        st_gain = st_proc - st_basis + st_wash

        lt_proc = detail_totals["long"]["proceeds"]
        lt_basis = detail_totals["long"]["basis"]
        lt_wash = detail_totals["long"]["wash"]
        lt_irs_basis = detail_totals["long"]["irs_basis"]
        lt_gain = lt_proc - lt_basis + lt_wash

        total_proc = st_proc + lt_proc
        total_basis = st_basis + lt_basis
        total_wash = st_wash + lt_wash
        total_gain = st_gain + lt_gain

        arithmetic_checks: list[dict[str, Any]] = []
        warnings: list[dict[str, Any]] = []

        if b_summary.get("1d_proceeds") is not None:
            ok_proc = total_proc == b_summary["1d_proceeds"]
            arithmetic_checks.append(
                {
                    "name": "shareworks_1099b_proceeds_crosscheck",
                    "passed": ok_proc,
                    "expected": b_summary["1d_proceeds"],
                    "actual": total_proc,
                }
            )
            if not ok_proc:
                warnings.append(
                    {
                        "code": "shareworks_1099b_proceeds_mismatch",
                        "severity": "warning",
                        "title": "Shareworks 1099-B proceeds mismatch",
                        "message": f"Detail proceeds ({total_proc}) != Summary Box 1d ({b_summary['1d_proceeds']}).",
                    }
                )

        if b_summary.get("1g_wash") is not None:
            ok_wash = total_wash == b_summary["1g_wash"]
            arithmetic_checks.append(
                {
                    "name": "shareworks_1099b_wash_crosscheck",
                    "passed": ok_wash,
                    "expected": b_summary["1g_wash"],
                    "actual": total_wash,
                }
            )
            if not ok_wash:
                warnings.append(
                    {
                        "code": "shareworks_1099b_wash_mismatch",
                        "severity": "warning",
                        "title": "Shareworks 1099-B wash sale mismatch",
                        "message": f"Detail wash sales ({total_wash}) != Summary Box 1g ({b_summary['1g_wash']}).",
                    }
                )

        has_noncovered = (
            detail_totals["short"]["has_noncovered"]
            or detail_totals["long"]["has_noncovered"]
            or (b_summary.get("noncovered_securities") or 0) > 0
            or (b_summary.get("1e_covered_basis") == 0 and total_proc > 0)
        )
        trap_msg = (
            "Shareworks reports $0.00 IRS covered basis (Box 1e) for noncovered RSU/ESPP sales. "
            "Using supplemental informational cost basis + wash sales (Form 8949 Box B/E, "
            "adjustment code B) instead of $0.00 to prevent double taxation on already-taxed W-2 vest income."
        )
        if has_noncovered:
            warnings.append(
                {
                    "code": "noncovered_1099b_trap",
                    "severity": "warning",
                    "title": "Noncovered 1099-B $0.00 IRS Basis Trap",
                    "message": trap_msg,
                    "details": {
                        "proceeds_cents": total_proc,
                        "informational_basis_cents": total_basis,
                        "wash_sale_cents": total_wash,
                        "adjusted_gain_cents": total_gain,
                    },
                }
            )

        line_items: list[ParsedLineItem] = []
        detail_page = detail_totals["page_number"] or summary_page

        if st_proc > 0 or st_basis > 0 or st_wash > 0:
            st_item = ParsedLineItem(
                page_number=detail_page,
                category="cap_gain_short_term",
                label="Shareworks 1099-B Short-Term Gain/(Loss)",
                raw_line=(
                    f"Short-Term Proceeds ${st_proc / 100:,.2f} - Basis ${st_basis / 100:,.2f} "
                    f"+ Wash ${st_wash / 100:,.2f} = ${st_gain / 100:,.2f}"
                ),
                amount_cents=st_gain,
                owner=owner,
                jurisdiction="all",
                taxable_fed=True,
                taxable_ca=True,
                taxable_ny=False,
                taxable_fica=False,
                amount_scope="annual",
                explanation=(
                    "Adjusted short-term capital gain/loss computed as Proceeds - Informational Basis "
                    "+ Disallowed Wash Sales (Form 8949 Box B adjustment code B)."
                ),
                source_metadata={
                    "proceeds_cents": st_proc,
                    "informational_basis_cents": st_basis,
                    "wash_sale_cents": st_wash,
                    "irs_reported_basis_cents": st_irs_basis,
                },
            )
            line_items.append(apply_label_mapping("Shareworks", st_item.label, st_item, label_mappings))

        if lt_proc > 0 or lt_basis > 0 or lt_wash > 0:
            lt_item = ParsedLineItem(
                page_number=detail_page,
                category="cap_gain_long_term",
                label="Shareworks 1099-B Long-Term Gain/(Loss)",
                raw_line=(
                    f"Long-Term Proceeds ${lt_proc / 100:,.2f} - Basis ${lt_basis / 100:,.2f} "
                    f"+ Wash ${lt_wash / 100:,.2f} = ${lt_gain / 100:,.2f}"
                ),
                amount_cents=lt_gain,
                owner=owner,
                jurisdiction="all",
                taxable_fed=True,
                taxable_ca=True,
                taxable_ny=False,
                taxable_fica=False,
                amount_scope="annual",
                explanation=(
                    "Adjusted long-term capital gain/loss computed as Proceeds - Informational Basis "
                    "+ Disallowed Wash Sales (Form 8949 Box E adjustment code B); preferential rates Fed, ordinary in CA."
                ),
                source_metadata={
                    "proceeds_cents": lt_proc,
                    "informational_basis_cents": lt_basis,
                    "wash_sale_cents": lt_wash,
                    "irs_reported_basis_cents": lt_irs_basis,
                },
            )
            line_items.append(apply_label_mapping("Shareworks", lt_item.label, lt_item, label_mappings))

        # 1099-DIV summary items if non-zero
        div_specs = [
            ("1a", "dividend_ordinary", "1099-DIV Ordinary Dividends (Box 1a)", True, True, "annual", "Ordinary dividends from Shareworks 1099-DIV summary."),
            ("1b", "dividend_qualified", "1099-DIV Qualified Dividends (Box 1b)", True, True, "informational", "Qualified subset of Box 1a ordinary dividends (preferential Federal rate)."),
            ("2a", "cap_gain_distrib", "1099-DIV Capital Gain Distributions (Box 2a)", True, True, "annual", "Long-term capital gain distributions."),
            ("4", "withholding_fed", "1099-DIV Federal Tax Withheld (Box 4)", False, False, "annual", "Federal income tax withheld on dividends."),
            ("7", "foreign_tax_paid", "1099-DIV Foreign Tax Paid (Box 7)", False, False, "annual", "Foreign tax paid eligible for Foreign Tax Credit."),
        ]
        for box_key, cat, lbl, tfed, tca, scope, expl in div_specs:
            amt = div_summary.get(box_key) or 0
            if amt > 0:
                item = ParsedLineItem(
                    page_number=summary_page,
                    category=cat,
                    label=lbl,
                    raw_line=f"1099-DIV Box {box_key}: ${amt / 100:,.2f}",
                    amount_cents=amt,
                    owner=owner,
                    jurisdiction="all",
                    taxable_fed=tfed,
                    taxable_ca=tca,
                    taxable_ny=False,
                    taxable_fica=False,
                    amount_scope=scope,
                    explanation=expl,
                )
                line_items.append(apply_label_mapping("Shareworks", item.label, item, label_mappings))

        b_wh = b_summary.get("4_fed_withheld") or 0
        if b_wh > 0:
            wh_item = ParsedLineItem(
                page_number=summary_page,
                category="withholding_fed",
                label="1099-B Federal Tax Withheld (Box 4)",
                raw_line=f"1099-B Box 4 Federal Income Tax Withheld: ${b_wh / 100:,.2f}",
                amount_cents=b_wh,
                owner=owner,
                jurisdiction="fed",
                taxable_fed=False,
                taxable_ca=False,
                taxable_ny=False,
                taxable_fica=False,
                amount_scope="annual",
                explanation="Federal backup/income tax withheld reported on 1099-B Box 4.",
            )
            line_items.append(apply_label_mapping("Shareworks", wh_item.label, wh_item, label_mappings))

        suffix = f" ({account_last4})" if account_last4 else ""
        return ParsedDocumentResult(
            parser_name=self.name,
            parser_version=self.version,
            doc_category="form_1099_b",
            doc_owner=owner,
            tax_year=tax_year,
            institution="Shareworks",
            account_last4=account_last4,
            plan_number=plan_number,
            tax_wrapper="taxable",
            confidence=0.98,
            parse_status="parsed",
            line_items=line_items,
            metadata={
                "noncovered_basis_trap": has_noncovered,
                "noncovered_basis_message": trap_msg if has_noncovered else "",
                "proceeds_cents": total_proc,
                "informational_basis_cents": total_basis,
                "wash_sale_cents": total_wash,
                "adjusted_gain_cents": total_gain,
                "irs_reported_basis_cents": st_irs_basis + lt_irs_basis,
                "summary_1099div": div_summary,
                "summary_1099b": b_summary,
            },
            warnings=warnings,
            arithmetic_checks=arithmetic_checks,
            suggested_folder_category="1099s",
            suggested_filename=f"Form 1099-B - Shareworks{suffix}.pdf",
        )

    def _find_summary_page(self, norm: list[tuple[int, str]]) -> tuple[int, str]:
        for pnum, txt in norm:
            if "consolidated tax summary" in txt.lower() or "form 1099-b" in txt.lower():
                return pnum, txt
        return (norm[2] if len(norm) >= 3 else norm[0]) if norm else (1, "")

    def _parse_1099div_summary(self, txt: str) -> dict[str, int]:
        out: dict[str, int] = {}
        # Restrict to text between FORM 1099-DIV and FORM 1099-B if both present
        lower = txt.lower()
        start = lower.find("1099-div")
        end = lower.find("1099-b", start) if start != -1 else -1
        section = txt[start:end] if start != -1 and end != -1 else (txt[start:] if start != -1 else "")
        if not section:
            return out
        patterns = {
            "1a": r"\b1a\b[^\d\n$-]*(\$?[\d,]+\.\d{2})",
            "1b": r"\b1b\b[^\d\n$-]*(\$?[\d,]+\.\d{2})",
            "2a": r"\b2a\b[^\d\n$-]*(\$?[\d,]+\.\d{2})",
            "4": r"\b4\b[^\d\n$-]*(\$?[\d,]+\.\d{2})",
            "7": r"\b7\b[^\d\n$-]*(\$?[\d,]+\.\d{2})",
        }
        for key, pat in patterns.items():
            m = re.search(pat, section, re.IGNORECASE)
            if m:
                out[key] = parse_dollars_to_cents(m.group(1))
        return out

    def _parse_1099b_summary(self, txt: str) -> dict[str, int]:
        out: dict[str, int] = {}
        lower = txt.lower()
        start = lower.find("1099-b")
        section = txt[start:] if start != -1 else txt
        patterns = {
            "1d_proceeds": rf"1d\s+PROCEEDS[^\d\n$-]*{_MONEY_TOKEN}",
            "covered_securities": rf"(?<!NON)COVERED\s+SECURITIES[^\d\n$-]*{_MONEY_TOKEN}",
            "noncovered_securities": rf"NONCOVERED\s+SECURITIES[^\d\n$-]*{_MONEY_TOKEN}",
            "1e_covered_basis": rf"1e\s+COST\s+OR\s+OTHER\s+BASIS[^\n]*?{_MONEY_TOKEN}",
            "1g_wash": rf"1g\s+WASH\s+SALE\s+LOSS\s+DISALLOWED[^\d\n$-]*{_MONEY_TOKEN}",
            "4_fed_withheld": rf"4\s+FEDERAL\s+INCOME\s+TAX\s+WITHHELD[^\d\n$-]*{_MONEY_TOKEN}",
        }
        for key, pat in patterns.items():
            m = re.search(pat, section, re.IGNORECASE)
            if m:
                out[key] = parse_dollars_to_cents(m.group(1))
        return out

    def _parse_detail_totals(self, norm: list[tuple[int, str]]) -> dict[str, Any]:
        totals: dict[str, Any] = {
            "page_number": None,
            "short": {"proceeds": 0, "basis": 0, "wash": 0, "irs_basis": 0, "has_noncovered": False},
            "long": {"proceeds": 0, "basis": 0, "wash": 0, "irs_basis": 0, "has_noncovered": False},
        }
        for pnum, txt in norm:
            for m in _DETAIL_TOTAL_RE.finditer(txt):
                term = m.group(1).lower()
                cov = m.group(2).lower()
                proc = parse_dollars_to_cents(m.group(3))
                basis = parse_dollars_to_cents(m.group(4))
                wash = parse_dollars_to_cents(m.group(5))
                bucket = totals[term]
                bucket["proceeds"] += proc
                bucket["basis"] += basis
                bucket["wash"] += wash
                if cov == "covered":
                    bucket["irs_basis"] += basis
                else:
                    bucket["has_noncovered"] = True
                if totals["page_number"] is None:
                    totals["page_number"] = pnum
        return totals
