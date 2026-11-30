from __future__ import annotations

import calendar
from datetime import date, datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any

from src.state_registry import legacy_key_for_state, normalize_state_code
from src.tax_engine import TaxInput, compute_annual_taxes, compute_quarterly_plan
from src.tax_tables import validate_tax_config

_ZERO = Decimal("0")
_ONE = Decimal("1")
_HUNDRED = Decimal("100")


def _round_cents(value: Decimal) -> int:
    return int(value.quantize(_ONE, rounding=ROUND_HALF_UP))


def _parse_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str) and value:
        try:
            return date.fromisoformat(value[:10])
        except ValueError:
            return None
    return None


def _parse_cec_period_end(pay_period_label: Any) -> date | None:
    if not isinstance(pay_period_label, str) or "/" not in pay_period_label:
        return None
    parts = pay_period_label.strip().split("/", 1)
    try:
        month = int(parts[0])
        raw_yr = int(parts[1])
        year = (2000 + raw_yr if raw_yr <= 79 else 1900 + raw_yr) if len(parts[1].strip()) <= 2 else raw_yr
        last_day = calendar.monthrange(year, month)[1]
        return date(year, month, last_day)
    except (ValueError, calendar.IllegalMonthError):
        return None


def _parse_decimal(value: Any, field_name: str) -> Decimal:
    if isinstance(value, bool):
        raise ValueError(f"{field_name} must be numeric, got bool")
    try:
        dec = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError(f"{field_name} is not a valid decimal: {value!r}") from exc
    if not dec.is_finite():
        raise ValueError(f"{field_name} must be finite, got {value!r}")
    return dec


def _parse_rate(value: Any, field_name: str) -> Decimal:
    dec = _parse_decimal(value, field_name)
    if dec < _ZERO or dec > _ONE:
        raise ValueError(f"{field_name} must be in [0, 1], got {dec}")
    return dec


def _is_excluded_item(item: dict[str, Any]) -> bool:
    return (
        item.get("confidence_status") == "excluded"
        or item.get("reconciliation_status") == "excluded_user"
    )


def _sum_categories(items: list[dict[str, Any]], categories: set[str] | str) -> int:
    if isinstance(categories, str):
        return sum(int(i.get("amount_cents") or 0) for i in items if i.get("category") == categories)
    return sum(int(i.get("amount_cents") or 0) for i in items if i.get("category") in categories)


def _extract_user_baseline(
    user_docs: list[tuple[int, dict[str, Any]]],
    items_by_doc: dict[str, list[dict[str, Any]]],
) -> dict[str, Any]:
    empty: dict[str, Any] = {
        "found": False,
        "institution": "Primary Employer",
        "pay_periods_per_year": 24,
        "latest_pay_period_end": None,
        "latest_statement_date": None,
        "document_id": None,
        "regular_salary_cents": 0,
        "annual_salary_cents": 0,
        "withholding_fed_cents": 0,
        "withholding_fed_extra_cents": 0,
        "withholding_ca_cents": 0,
        "pretax_401k_cents": 0,
        "pretax_sec125_cents": 0,
        "pretax_hsa_cents": 0,
        "pretax_commuter_cents": 0,
        "withholding_elections": None,
    }
    if not user_docs:
        return empty

    # Group period-scoped line items by (doc_id, period_end/stmt_date, page_number)
    period_groups: list[tuple[date, int, int, dict[str, Any], list[dict[str, Any]]]] = []
    for doc_idx, doc in user_docs:
        doc_id = str(doc["id"])
        doc_items = [
            it
            for it in items_by_doc.get(doc_id, [])
            if not _is_excluded_item(it) and str(it.get("amount_scope") or "period") == "period"
        ]
        grouped: dict[tuple[date | None, int], list[dict[str, Any]]] = {}
        for it in doc_items:
            p_date = _parse_date(it.get("pay_period_end")) or _parse_date(it.get("statement_date"))
            page_num = int(it.get("page_number") or 1)
            grouped.setdefault((p_date, page_num), []).append(it)
        for (p_date, page_num), grp in grouped.items():
            sort_d = p_date or date(int(doc.get("tax_year") or 1900), 1, 1)
            period_groups.append((sort_d, doc_idx, page_num, doc, grp))

    if period_groups:
        # Prefer pay periods containing regular salary so an off-cycle bonus/RSU slip doesn't zero salary
        salary_groups = [
            g for g in period_groups if any(it.get("category") == "wage_regular" for it in g[4])
        ]
        candidates = salary_groups or period_groups
        latest_d, _, _, latest_doc, grp_items = max(candidates, key=lambda x: (x[0], x[1], x[2]))
        meta = latest_doc.get("parse_metadata_json") or {}

        salary_items = [
            it
            for it in grp_items
            if it.get("category") == "wage_regular" and "salary" in str(it.get("label") or "").lower()
        ]
        if salary_items:
            reg_salary = sum(int(it.get("amount_cents") or 0) for it in salary_items)
        else:
            reg_salary = _sum_categories(grp_items, "wage_regular")
        if reg_salary == 0 and meta.get("regular_salary_cents"):
            reg_salary = int(meta["regular_salary_cents"])

        fed_wh = _sum_categories(grp_items, "withholding_fed")
        ca_wh = _sum_categories(grp_items, "withholding_ca")
        stmt_dates = [_parse_date(it.get("statement_date")) for it in grp_items]
        valid_stmts = [d for d in stmt_dates if d is not None]
        stmt_iso = max(valid_stmts).isoformat() if valid_stmts else None
        p_end_dates = [_parse_date(it.get("pay_period_end")) for it in grp_items]
        valid_p_ends = [d for d in p_end_dates if d is not None]
        p_end_iso = max(valid_p_ends).isoformat() if valid_p_ends else latest_d.isoformat()

        return {
            "found": True,
            "institution": str(latest_doc.get("institution") or "Primary Employer"),
            "pay_periods_per_year": 24,
            "latest_pay_period_end": p_end_iso,
            "latest_statement_date": stmt_iso,
            "document_id": str(latest_doc["id"]),
            "regular_salary_cents": reg_salary,
            "annual_salary_cents": reg_salary * 24,
            "withholding_fed_cents": fed_wh,
            "withholding_fed_extra_cents": _sum_categories(grp_items, "withholding_fed_extra"),
            "withholding_ca_cents": ca_wh,
            "pretax_401k_cents": _sum_categories(grp_items, "pretax_401k"),
            "pretax_sec125_cents": _sum_categories(grp_items, "pretax_sec125"),
            "pretax_hsa_cents": _sum_categories(grp_items, "pretax_hsa"),
            "pretax_commuter_cents": _sum_categories(grp_items, "pretax_commuter"),
            "withholding_elections": meta.get("withholding_elections"),
        }

    # Metadata-only fallback when period line items aren't stored
    latest_doc = max(
        user_docs,
        key=lambda x: (int(x[1].get("tax_year") or 0), x[0]),
    )[1]
    meta = latest_doc.get("parse_metadata_json") or {}
    reg_salary = int(meta.get("regular_salary_cents") or 0)
    return {
        **empty,
        "found": True,
        "institution": str(latest_doc.get("institution") or "Primary Employer"),
        "document_id": str(latest_doc["id"]),
        "regular_salary_cents": reg_salary,
        "annual_salary_cents": reg_salary * 24,
        "withholding_fed_cents": int(meta.get("regular_fed_withholding_cents") or 0),
        "withholding_ca_cents": int(meta.get("regular_ca_withholding_cents") or 0),
        "withholding_elections": meta.get("withholding_elections"),
    }


def _extract_spouse_baseline(
    spouse_docs: list[tuple[int, dict[str, Any]]],
    items_by_doc: dict[str, list[dict[str, Any]]],
) -> dict[str, Any]:
    empty: dict[str, Any] = {
        "found": False,
        "institution": "Cal Employee Connect",
        "pay_periods_per_year": 12,
        "latest_pay_period_end": None,
        "latest_statement_date": None,
        "pay_period_label": None,
        "agency_unit": None,
        "document_id": None,
        "regular_salary_cents": 0,
        "annual_salary_cents": 0,
        "withholding_fed_cents": 0,
        "withholding_fed_extra_cents": 0,
        "withholding_ca_cents": 0,
        "pretax_401k_cents": 0,
        "pretax_commuter_cents": 0,
        "pretax_sec125_cents": 0,
        "pretax_hsa_cents": 0,
        "withholding_casdi_cents": 0,
        "casdi_covered": False,
        "withholding_elections": None,
    }
    if not spouse_docs:
        return empty

    ranked: list[tuple[date, date, int, dict[str, Any], list[dict[str, Any]]]] = []
    for doc_idx, doc in spouse_docs:
        doc_id = str(doc["id"])
        meta = doc.get("parse_metadata_json") or {}
        doc_items = [
            it
            for it in items_by_doc.get(doc_id, [])
            if not _is_excluded_item(it) and str(it.get("amount_scope") or "period") == "period"
        ]
        p_ends = [d for d in (_parse_date(it.get("pay_period_end")) for it in doc_items) if d is not None]
        stmts = [d for d in (_parse_date(it.get("statement_date")) for it in doc_items) if d is not None]
        p_end = max(p_ends) if p_ends else _parse_cec_period_end(meta.get("pay_period_label"))
        stmt_d = max(stmts) if stmts else date.min
        primary_d = p_end or stmt_d or date(int(doc.get("tax_year") or 1900), 1, 1)
        ranked.append((primary_d, stmt_d, doc_idx, doc, doc_items))

    primary_d, stmt_d, _, latest_doc, doc_items = max(ranked, key=lambda x: (x[0], x[1], x[2]))
    meta = latest_doc.get("parse_metadata_json") or {}

    base_earning_items = [
        it
        for it in doc_items
        if it.get("category") == "wage_regular"
        and any(tok in str(it.get("label") or "").upper() for tok in ("REGULAR", "FLEX CASH", "COBEN CASH"))
    ]
    if base_earning_items:
        reg_salary = sum(int(it.get("amount_cents") or 0) for it in base_earning_items)
    else:
        reg_salary = _sum_categories(doc_items, "wage_regular")
    if reg_salary == 0 and meta.get("gross_cents"):
        reg_salary = int(meta["gross_cents"])

    casdi_wh = _sum_categories(doc_items, "withholding_casdi")
    casdi_covered = casdi_wh > 0 or bool(meta.get("casdi_present", False))

    return {
        "found": True,
        "institution": str(latest_doc.get("institution") or "Cal Employee Connect"),
        "pay_periods_per_year": 12,
        "latest_pay_period_end": primary_d.isoformat() if primary_d != date.min else None,
        "latest_statement_date": stmt_d.isoformat() if stmt_d != date.min else None,
        "pay_period_label": meta.get("pay_period_label"),
        "agency_unit": meta.get("agency_unit"),
        "document_id": str(latest_doc["id"]),
        "regular_salary_cents": reg_salary,
        "annual_salary_cents": reg_salary * 12,
        "withholding_fed_cents": _sum_categories(doc_items, "withholding_fed"),
        "withholding_fed_extra_cents": _sum_categories(doc_items, "withholding_fed_extra"),
        "withholding_ca_cents": _sum_categories(doc_items, "withholding_ca"),
        "pretax_401k_cents": _sum_categories(doc_items, "pretax_401k"),
        "pretax_commuter_cents": _sum_categories(doc_items, "pretax_commuter"),
        "pretax_sec125_cents": _sum_categories(doc_items, "pretax_sec125"),
        "pretax_hsa_cents": _sum_categories(doc_items, "pretax_hsa"),
        "withholding_casdi_cents": casdi_wh,
        "casdi_covered": casdi_covered,
        "withholding_elections": meta.get("withholding_elections"),
    }


def extract_empirical_baselines(
    documents: list[dict[str, Any]],
    line_items: list[dict[str, Any]],
) -> dict[str, Any]:
    """Extract per-paycheck empirical baselines from latest active primary and spouse payslips."""
    active_payslips = [
        d
        for d in documents
        if d.get("status", "active") == "active" and d.get("doc_category") == "payslip"
    ]
    items_by_doc: dict[str, list[dict[str, Any]]] = {}
    for item in line_items:
        doc_id = str(item.get("document_id") or "")
        items_by_doc.setdefault(doc_id, []).append(item)

    user_docs: list[tuple[int, dict[str, Any]]] = []
    spouse_docs: list[tuple[int, dict[str, Any]]] = []
    for idx, doc in enumerate(active_payslips):
        owner = str(doc.get("doc_owner") or "").lower()
        inst = str(doc.get("institution") or "").lower()
        if owner == "spouse" or "cal employee" in inst:
            spouse_docs.append((idx, doc))
        elif owner == "user" or "workday" in inst:
            user_docs.append((idx, doc))

    return {
        "user": _extract_user_baseline(user_docs, items_by_doc),
        "spouse": _extract_spouse_baseline(spouse_docs, items_by_doc),
    }


def _scale_baseline_withholding(
    baseline_per_check_cents: int,
    paychecks_per_year: int,
    projected_annual_salary_cents: int,
    baseline_annual_salary_cents: int,
) -> int:
    base_annual = Decimal(baseline_per_check_cents) * Decimal(paychecks_per_year)
    if baseline_annual_salary_cents > 0:
        ratio = Decimal(projected_annual_salary_cents) / Decimal(baseline_annual_salary_cents)
        return _round_cents(base_annual * ratio)
    return _round_cents(base_annual)


def _compute_rsu_withholding_and_income(
    rsu_projection: dict[str, Any],
    fed_supp_rate: Decimal,
    ca_supp_rate: Decimal,
    ny_supp_rate: Decimal,
) -> dict[str, int]:
    """Compute RSU gross, CA/NY sourcing, and supplemental withholding at chosen rates."""
    vest_events = rsu_projection.get("vest_events")
    if isinstance(vest_events, list) and vest_events:
        total_gross = 0
        user_gross = 0
        spouse_gross = 0
        ca_sourced = 0
        ny_sourced = 0
        fed_wh = 0
        ca_wh = 0
        ny_wh = 0
        for ev in vest_events:
            gross = int(ev.get("gross_cents") or 0)
            ev_ca = int(ev.get("ca_sourced_cents") or 0)
            ev_ny = int(ev.get("ny_sourced_cents") or 0)
            total_gross += gross
            ca_sourced += ev_ca
            ny_sourced += ev_ny
            if str(ev.get("owner") or "user").lower() == "spouse":
                spouse_gross += gross
            else:
                user_gross += gross
            if str(ev.get("status") or "projected").lower() == "vested" and ev.get("actual_total_taxes_cents") is not None:
                # Allocate recorded actual total RSU taxes across Fed/CA/NY by supplemental weights
                actual_tax = int(ev["actual_total_taxes_cents"])
                est_f = Decimal(gross) * fed_supp_rate
                est_c = Decimal(ev_ca) * ca_supp_rate
                est_n = Decimal(ev_ny) * ny_supp_rate
                est_sum = est_f + est_c + est_n
                if est_sum > _ZERO:
                    f_part = _round_cents(Decimal(actual_tax) * est_f / est_sum)
                    c_part = _round_cents(Decimal(actual_tax) * est_c / est_sum)
                    n_part = actual_tax - f_part - c_part
                    fed_wh += f_part
                    ca_wh += c_part
                    ny_wh += n_part
            else:
                fed_wh += _round_cents(Decimal(gross) * fed_supp_rate)
                ca_wh += _round_cents(Decimal(ev_ca) * ca_supp_rate)
                ny_wh += _round_cents(Decimal(ev_ny) * ny_supp_rate)
        return {
            "total_gross_cents": total_gross,
            "user_gross_cents": user_gross,
            "spouse_gross_cents": spouse_gross,
            "ca_sourced_cents": ca_sourced,
            "ny_sourced_cents": ny_sourced,
            "fed_wh_cents": fed_wh,
            "ca_wh_cents": ca_wh,
            "ny_wh_cents": ny_wh,
        }

    total_gross = int(rsu_projection.get("total_gross_cents") or rsu_projection.get("projected_gross_cents") or 0)
    proj_gross = int(
        rsu_projection.get("projected_gross_cents")
        if rsu_projection.get("projected_gross_cents") is not None
        else total_gross
    )
    user_gross = int(rsu_projection.get("user_gross_cents") or total_gross)
    spouse_gross = int(rsu_projection.get("spouse_gross_cents") or 0)
    ny_sourced = int(rsu_projection.get("ny_sourced_cents") or 0)
    ca_sourced = int(
        rsu_projection.get("ca_sourced_cents")
        if rsu_projection.get("ca_sourced_cents") is not None
        else max(0, total_gross - ny_sourced)
    )
    return {
        "total_gross_cents": total_gross,
        "user_gross_cents": user_gross,
        "spouse_gross_cents": spouse_gross,
        "ca_sourced_cents": ca_sourced,
        "ny_sourced_cents": ny_sourced,
        "fed_wh_cents": _round_cents(Decimal(proj_gross) * fed_supp_rate),
        "ca_wh_cents": _round_cents(Decimal(ca_sourced) * ca_supp_rate),
        "ny_wh_cents": _round_cents(Decimal(ny_sourced) * ny_supp_rate),
    }


def _split_gap_across_earners(
    gap_cents: int,
    user_share: Decimal,
    user_paychecks: int,
    spouse_paychecks: int,
) -> tuple[int, int, int, int]:
    if gap_cents <= 0:
        return (0, 0, 0, 0)
    if user_paychecks <= 0 and spouse_paychecks <= 0:
        return (gap_cents, 0, 0, 0)
    if user_paychecks <= 0:
        return (0, gap_cents, 0, _round_cents(Decimal(gap_cents) / Decimal(spouse_paychecks)))
    if spouse_paychecks <= 0:
        return (gap_cents, 0, _round_cents(Decimal(gap_cents) / Decimal(user_paychecks)), 0)

    user_annual = _round_cents(Decimal(gap_cents) * user_share)
    spouse_annual = gap_cents - user_annual
    user_per_check = _round_cents(Decimal(user_annual) / Decimal(user_paychecks))
    spouse_per_check = _round_cents(Decimal(spouse_annual) / Decimal(spouse_paychecks))
    return (user_annual, spouse_annual, user_per_check, spouse_per_check)


def _build_jurisdiction_recommendation(
    *,
    jurisdiction: str,
    target_cents: int,
    rule_used: str,
    baseline_withheld_cents: int,
    configured_extra_withheld_cents: int,
    user_share: Decimal,
    user_paychecks: int,
    spouse_paychecks: int,
) -> dict[str, Any]:
    projected_withheld = baseline_withheld_cents + configured_extra_withheld_cents
    total_gap = max(0, target_cents - baseline_withheld_cents)
    remaining_gap = max(0, target_cents - projected_withheld)
    overwithheld = max(0, projected_withheld - target_cents)

    u_ann, s_ann, u_chk, s_chk = _split_gap_across_earners(
        total_gap, user_share, user_paychecks, spouse_paychecks
    )
    u_add_ann, s_add_ann, u_add_chk, s_add_chk = _split_gap_across_earners(
        remaining_gap, user_share, user_paychecks, spouse_paychecks
    )

    out: dict[str, Any] = {
        "target_cents": target_cents,
        "rule_used": rule_used,
        "baseline_withheld_cents": baseline_withheld_cents,
        "configured_extra_withheld_cents": configured_extra_withheld_cents,
        "projected_withheld_cents": projected_withheld,
        "gap_cents": total_gap,
        "remaining_gap_cents": remaining_gap,
        "overwithheld_cents": overwithheld,
        "user_annual_extra_cents": u_ann,
        "spouse_annual_extra_cents": s_ann,
        "user_additional_annual_cents": u_add_ann,
        "spouse_additional_annual_cents": s_add_ann,
        "user_additional_per_check_cents": u_add_chk,
        "spouse_additional_per_check_cents": s_add_chk,
    }
    if jurisdiction == "federal":
        out["user_w4_step4c_per_check_cents"] = u_chk
        out["spouse_w4_step4c_per_check_cents"] = s_chk
    elif jurisdiction == "california":
        out["user_de4_extra_per_check_cents"] = u_chk
        out["spouse_de4_extra_per_check_cents"] = s_chk
    else:
        out["recommendation"] = (
            f"Cover ${remaining_gap / 100:,.2f} NY projected shortfall via Form IT-2105 quarterly estimated payments."
            if remaining_gap > 0
            else "NY non-resident tax is covered by projected NY RSU withholding."
        )
    return out


def plan_next_year_withholding(
    baselines: dict[str, Any],
    rsu_projection: dict[str, Any],
    assumptions: dict[str, Any],
    tax_cfg: dict[str, Any],
    prior_year_return: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build empirical next-year tax projection, Safe Harbor vs $0 Balance gaps, and W-4 / DE-4 splits."""
    validate_tax_config(tax_cfg)
    user_base = baselines.get("user") or {}
    spouse_base = baselines.get("spouse") or {}

    target_year = int(
        assumptions.get("target_year")
        or rsu_projection.get("tax_year")
        or tax_cfg.get("tax_year")
        or 2026
    )
    user_paychecks = int(assumptions.get("user_paychecks_per_year") or user_base.get("pay_periods_per_year") or 24)
    spouse_paychecks = int(assumptions.get("spouse_paychecks_per_year") or spouse_base.get("pay_periods_per_year") or 12)
    if user_paychecks < 0 or spouse_paychecks < 0:
        raise ValueError("Paychecks per year must be non-negative")

    base_user_sal_per_check = int(user_base.get("regular_salary_cents") or 0)
    base_user_annual_sal = int(user_base.get("annual_salary_cents") or base_user_sal_per_check * user_paychecks)
    user_annual_sal = (
        int(assumptions["user_annual_salary_cents"])
        if assumptions.get("user_annual_salary_cents") is not None
        else base_user_annual_sal
    )

    base_spouse_sal_per_check = int(spouse_base.get("regular_salary_cents") or 0)
    base_spouse_annual_sal = int(spouse_base.get("annual_salary_cents") or base_spouse_sal_per_check * spouse_paychecks)
    spouse_annual_sal = (
        int(assumptions["spouse_annual_salary_cents"])
        if assumptions.get("spouse_annual_salary_cents") is not None
        else base_spouse_annual_sal
    )

    user_401k = (
        int(assumptions["user_annual_401k_cents"])
        if assumptions.get("user_annual_401k_cents") is not None
        else int(user_base.get("pretax_401k_cents") or 0) * user_paychecks
    )
    spouse_retirement = (
        int(assumptions["spouse_annual_retirement_cents"])
        if assumptions.get("spouse_annual_retirement_cents") is not None
        else int(spouse_base.get("pretax_401k_cents") or 0) * spouse_paychecks
    )
    user_hsa = (
        int(assumptions["user_annual_hsa_cents"])
        if assumptions.get("user_annual_hsa_cents") is not None
        else int(user_base.get("pretax_hsa_cents") or 0) * user_paychecks
    )
    user_sec125 = (
        int(assumptions["user_annual_sec125_cents"])
        if assumptions.get("user_annual_sec125_cents") is not None
        else int(user_base.get("pretax_sec125_cents") or 0) * user_paychecks
    )
    spouse_sec125 = (
        int(assumptions["spouse_annual_sec125_cents"])
        if assumptions.get("spouse_annual_sec125_cents") is not None
        else int(spouse_base.get("pretax_sec125_cents") or 0) * spouse_paychecks
    )
    spouse_commuter = (
        int(assumptions["spouse_annual_commuter_cents"])
        if assumptions.get("spouse_annual_commuter_cents") is not None
        else int(spouse_base.get("pretax_commuter_cents") or 0) * spouse_paychecks
    )

    rsu_fed_rate = _parse_rate(assumptions.get("rsu_fed_supp_rate", "0.22"), "rsu_fed_supp_rate")
    rsu_ca_rate = _parse_rate(assumptions.get("rsu_ca_supp_rate", "0.1023"), "rsu_ca_supp_rate")
    rsu_ny_rate = _parse_rate(assumptions.get("rsu_ny_supp_rate", "0.1170"), "rsu_ny_supp_rate")
    rsu_info = _compute_rsu_withholding_and_income(rsu_projection, rsu_fed_rate, rsu_ca_rate, rsu_ny_rate)

    # Empirical scaled baseline withholding (excluding Step 4(c) / DE-4 flat extras)
    user_scaled_fed = _scale_baseline_withholding(
        int(user_base.get("withholding_fed_cents") or 0),
        user_paychecks,
        user_annual_sal,
        base_user_annual_sal,
    )
    spouse_scaled_fed = _scale_baseline_withholding(
        int(spouse_base.get("withholding_fed_cents") or 0),
        spouse_paychecks,
        spouse_annual_sal,
        base_spouse_annual_sal,
    )
    user_scaled_ca = _scale_baseline_withholding(
        int(user_base.get("withholding_ca_cents") or 0),
        user_paychecks,
        user_annual_sal,
        base_user_annual_sal,
    )
    spouse_scaled_ca = _scale_baseline_withholding(
        int(spouse_base.get("withholding_ca_cents") or 0),
        spouse_paychecks,
        spouse_annual_sal,
        base_spouse_annual_sal,
    )

    user_extra_fed_chk = (
        int(assumptions["user_extra_fed_per_check_cents"])
        if assumptions.get("user_extra_fed_per_check_cents") is not None
        else int(user_base.get("withholding_fed_extra_cents") or 0)
    )
    spouse_extra_fed_chk = (
        int(assumptions["spouse_extra_fed_per_check_cents"])
        if assumptions.get("spouse_extra_fed_per_check_cents") is not None
        else int(spouse_base.get("withholding_fed_extra_cents") or 0)
    )
    configured_extra_fed = user_extra_fed_chk * user_paychecks + spouse_extra_fed_chk * spouse_paychecks

    user_extra_ca_chk = int(assumptions.get("user_extra_ca_per_check_cents") or 0)
    spouse_extra_ca_chk = int(assumptions.get("spouse_extra_ca_per_check_cents") or 0)
    configured_extra_ca = user_extra_ca_chk * user_paychecks + spouse_extra_ca_chk * spouse_paychecks

    baseline_fed_wh = user_scaled_fed + spouse_scaled_fed + rsu_info["fed_wh_cents"]
    total_fed_wh = baseline_fed_wh + configured_extra_fed
    baseline_ca_wh = user_scaled_ca + spouse_scaled_ca + rsu_info["ca_wh_cents"]
    total_ca_wh = baseline_ca_wh + configured_extra_ca
    total_ny_wh = rsu_info["ny_wh_cents"] + int(assumptions.get("expected_ny_withholding_cents") or 0)

    # Taxable wages for Federal, FICA, CA, and NY
    user_fed_wages = max(0, user_annual_sal + rsu_info["user_gross_cents"] - user_401k - user_sec125 - user_hsa)
    spouse_fed_wages = max(
        0, spouse_annual_sal + rsu_info["spouse_gross_cents"] - spouse_retirement - spouse_sec125 - spouse_commuter
    )
    user_fica_wages = max(0, user_annual_sal + rsu_info["user_gross_cents"] - user_sec125 - user_hsa)
    spouse_fica_wages = max(0, spouse_annual_sal + rsu_info["spouse_gross_cents"] - spouse_sec125 - spouse_commuter)

    spouse_casdi_covered = (
        bool(assumptions["spouse_casdi_covered"])
        if assumptions.get("spouse_casdi_covered") is not None
        else bool(spouse_base.get("casdi_covered", False))
    )

    fed_cf = int(
        assumptions.get("fed_cap_loss_carryforward_cents")
        or (prior_year_return.get("fed_cap_loss_carryforward_cents") if prior_year_return else 0)
        or 0
    )
    ca_cf = int(
        assumptions.get("ca_cap_loss_carryforward_cents")
        or (prior_year_return.get("ca_cap_loss_carryforward_cents") if prior_year_return else 0)
        or 0
    )

    raw_active_states = assumptions.get("active_states")
    active_states_arg = (
        [c for s in raw_active_states if (c := normalize_state_code(s)) is not None]
        if isinstance(raw_active_states, (list, tuple))
        else None
    )
    resident_state_arg = normalize_state_code(assumptions.get("resident_state"))
    custom_cfgs_arg = (
        assumptions.get("custom_state_configs")
        if isinstance(assumptions.get("custom_state_configs"), dict)
        else None
    )
    extra_state_wh_raw = assumptions.get("expected_state_withholding_cents")
    extra_state_wh: dict[str, int] = (
        {
            k_norm: int(v or 0)
            for k, v in extra_state_wh_raw.items()
            if (k_norm := normalize_state_code(k)) is not None
        }
        if isinstance(extra_state_wh_raw, dict)
        else {}
    )

    tax_input = TaxInput(
        tax_year=target_year,
        user_fed_wages_cents=user_fed_wages,
        spouse_fed_wages_cents=spouse_fed_wages,
        user_ca_wages_cents=user_fed_wages + user_hsa,
        spouse_ca_wages_cents=spouse_fed_wages + spouse_commuter,
        ny_sourced_wages_cents=rsu_info["ny_sourced_cents"] + int(assumptions.get("extra_ny_sourced_wages_cents") or 0),
        user_oasdi_wages_cents=user_fica_wages,
        spouse_oasdi_wages_cents=spouse_fica_wages,
        user_medicare_wages_cents=user_fica_wages,
        spouse_medicare_wages_cents=spouse_fica_wages,
        user_casdi_wages_cents=user_fica_wages,
        spouse_casdi_wages_cents=spouse_fica_wages if spouse_casdi_covered else 0,
        ordinary_interest_cents=int(assumptions.get("expected_interest_cents") or 0),
        us_treasury_interest_cents=int(assumptions.get("expected_us_treasury_interest_cents") or 0),
        ordinary_dividends_cents=int(assumptions.get("expected_ordinary_div_cents") or 0),
        qualified_dividends_cents=int(assumptions.get("expected_qualified_div_cents") or 0),
        short_term_cap_gain_cents=int(assumptions.get("expected_st_cap_gain_cents") or 0),
        long_term_cap_gain_cents=int(assumptions.get("expected_lt_cap_gain_cents") or 0),
        fed_cap_loss_carryforward_cents=fed_cf,
        ca_cap_loss_carryforward_cents=ca_cf,
        hsa_fed_exempt_contrib_cents=user_hsa,
        ca_commuter_addback_cents=spouse_commuter,
        fed_withheld_cents=total_fed_wh,
        ca_withheld_cents=total_ca_wh,
        ny_withheld_cents=total_ny_wh,
        active_states=active_states_arg,
        resident_state=resident_state_arg,
        custom_state_configs=custom_cfgs_arg,
        state_withheld_cents=extra_state_wh,
    )

    annual_taxes = compute_annual_taxes(tax_input, tax_cfg)
    quarterly_plan = compute_quarterly_plan(
        annual_taxes,
        prior_year_return,
        [],
        tax_cfg,
        as_of_date=date(target_year, 1, 1),
    )

    if assumptions.get("split_user_share_pct") is not None:
        raw_pct = _parse_decimal(assumptions["split_user_share_pct"], "split_user_share_pct")
        if raw_pct < _ZERO or raw_pct > _HUNDRED:
            raise ValueError(f"split_user_share_pct must be in [0, 100], got {raw_pct}")
        user_share = raw_pct / _HUNDRED
    elif user_annual_sal > 0 and spouse_annual_sal == 0:
        user_share = _ONE
    elif spouse_annual_sal > 0 and user_annual_sal == 0:
        user_share = _ZERO
    else:
        user_share = Decimal("0.50")

    jurs = quarterly_plan["jurisdictions"]
    safe_harbor: dict[str, Any] = {
        "federal": _build_jurisdiction_recommendation(
            jurisdiction="federal",
            target_cents=int(jurs["federal"]["safe_harbor"]["annual_target_cents"]),
            rule_used=str(jurs["federal"]["safe_harbor"]["rule_used"]),
            baseline_withheld_cents=baseline_fed_wh,
            configured_extra_withheld_cents=configured_extra_fed,
            user_share=user_share,
            user_paychecks=user_paychecks,
            spouse_paychecks=spouse_paychecks,
        ),
    }
    zero_april_balance: dict[str, Any] = {
        "federal": _build_jurisdiction_recommendation(
            jurisdiction="federal",
            target_cents=int(jurs["federal"]["projected_actual"]["annual_target_cents"]),
            rule_used="100pct_current",
            baseline_withheld_cents=baseline_fed_wh,
            configured_extra_withheld_cents=configured_extra_fed,
            user_share=user_share,
            user_paychecks=user_paychecks,
            spouse_paychecks=spouse_paychecks,
        ),
    }

    projected_wh: dict[str, Any] = {
        "rsu_rates": {
            "fed": str(rsu_fed_rate),
            "ca": str(rsu_ca_rate),
            "ny": str(rsu_ny_rate),
        },
        "federal": {
            "user_scaled_paycheck_cents": user_scaled_fed,
            "spouse_scaled_paycheck_cents": spouse_scaled_fed,
            "rsu_supplemental_cents": rsu_info["fed_wh_cents"],
            "baseline_cents": baseline_fed_wh,
            "configured_extra_cents": configured_extra_fed,
            "total_cents": total_fed_wh,
        },
    }

    for st in quarterly_plan.get("active_states") or []:
        jur_key = legacy_key_for_state(st)
        if jur_key not in jurs:
            continue
        if st == "CA":
            st_base_wh = baseline_ca_wh
            st_extra_wh = configured_extra_ca
            projected_wh["california"] = {
                "user_scaled_paycheck_cents": user_scaled_ca,
                "spouse_scaled_paycheck_cents": spouse_scaled_ca,
                "rsu_supplemental_cents": rsu_info["ca_wh_cents"],
                "baseline_cents": baseline_ca_wh,
                "configured_extra_cents": configured_extra_ca,
                "total_cents": total_ca_wh,
            }
        elif st == "NY":
            st_base_wh = total_ny_wh
            st_extra_wh = 0
            projected_wh["new_york"] = {
                "rsu_supplemental_cents": rsu_info["ny_wh_cents"],
                "total_cents": total_ny_wh,
            }
        else:
            st_base_wh = extra_state_wh.get(st, 0)
            st_extra_wh = 0
            projected_wh[st] = {
                "total_cents": st_base_wh,
            }

        safe_harbor[jur_key] = _build_jurisdiction_recommendation(
            jurisdiction=jur_key,
            target_cents=int(jurs[jur_key]["safe_harbor"]["annual_target_cents"]),
            rule_used=str(jurs[jur_key]["safe_harbor"]["rule_used"]),
            baseline_withheld_cents=st_base_wh,
            configured_extra_withheld_cents=st_extra_wh,
            user_share=user_share,
            user_paychecks=user_paychecks,
            spouse_paychecks=spouse_paychecks,
        )
        zero_april_balance[jur_key] = _build_jurisdiction_recommendation(
            jurisdiction=jur_key,
            target_cents=int(jurs[jur_key]["projected_actual"]["annual_target_cents"]),
            rule_used="100pct_current",
            baseline_withheld_cents=st_base_wh,
            configured_extra_withheld_cents=st_extra_wh,
            user_share=user_share,
            user_paychecks=user_paychecks,
            spouse_paychecks=spouse_paychecks,
        )

    return {
        "target_year": target_year,
        "active_states": quarterly_plan.get("active_states") or [],
        "prior_year_missing": bool(quarterly_plan["prior_year_missing"]),
        "ca_high_income_rule_applied": bool(quarterly_plan["ca_high_income_rule_applied"]),
        "split_user_share_pct": str((user_share * _HUNDRED).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "paychecks_per_year": {
            "user": user_paychecks,
            "spouse": spouse_paychecks,
        },
        "projected_income": {
            "user_annual_salary_cents": user_annual_sal,
            "spouse_annual_salary_cents": spouse_annual_sal,
            "rsu_total_gross_cents": rsu_info["total_gross_cents"],
            "rsu_ca_sourced_cents": rsu_info["ca_sourced_cents"],
            "rsu_ny_sourced_cents": rsu_info["ny_sourced_cents"],
            "user_annual_401k_cents": user_401k,
            "spouse_annual_retirement_cents": spouse_retirement,
            "user_annual_hsa_cents": user_hsa,
            "user_annual_sec125_cents": user_sec125,
            "spouse_annual_sec125_cents": spouse_sec125,
            "spouse_annual_commuter_cents": spouse_commuter,
        },
        "projected_withholding": projected_wh,
        "annual_taxes": annual_taxes,
        "targets": {
            "safe_harbor": safe_harbor,
            "zero_april_balance": zero_april_balance,
        },
    }
