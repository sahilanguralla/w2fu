from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from src.state_registry import (
    compute_generic_state_tax,
    jurisdiction_to_state_code,
    legacy_key_for_state,
    normalize_state_code,
    state_name,
)
from src.tax_tables import validate_tax_config

_ZERO = Decimal("0")
_ONE = Decimal("1")
_HUNDRED_THOUSAND_FIFTY_AGI_CENTS = 15000000
_NY_RECAPTURE_PHASEIN_WIDTH_CENTS = 5000000

_WAGE_EVENT_CATEGORIES = frozenset(
    {"wages", "wage_regular", "wage_imputed", "rsu", "rsu_income", "bonus", "ordinary_income"}
)
_SCHEDULE_AI_PERIODS: tuple[tuple[int, tuple[int, int], tuple[int, int], Decimal], ...] = (
    (1, (1, 1), (3, 31), Decimal("4")),
    (2, (1, 1), (5, 31), Decimal("2.4")),
    (3, (1, 1), (8, 31), Decimal("1.5")),
    (4, (1, 1), (12, 31), Decimal("1.0")),
)


@dataclass(frozen=True)
class TaxInput:
    """Integer-cent annual tax input for MFJ Federal + CA Resident + NY Non-Resident."""

    tax_year: int
    user_fed_wages_cents: int = 0
    spouse_fed_wages_cents: int = 0
    user_ca_wages_cents: int = 0
    spouse_ca_wages_cents: int = 0
    ny_sourced_wages_cents: int = 0
    user_oasdi_wages_cents: int = 0
    spouse_oasdi_wages_cents: int = 0
    user_medicare_wages_cents: int = 0
    spouse_medicare_wages_cents: int = 0
    user_casdi_wages_cents: int = 0
    spouse_casdi_wages_cents: int = 0
    ordinary_interest_cents: int = 0
    us_treasury_interest_cents: int = 0
    tax_exempt_interest_cents: int = 0
    ordinary_dividends_cents: int = 0
    qualified_dividends_cents: int = 0
    short_term_cap_gain_cents: int = 0
    long_term_cap_gain_cents: int = 0
    fed_cap_loss_carryforward_cents: int = 0
    ca_cap_loss_carryforward_cents: int = 0
    hsa_fed_exempt_contrib_cents: int = 0
    hsa_earnings_cents: int = 0
    ca_commuter_addback_cents: int = 0
    foreign_tax_credit_cents: int = 0
    manual_fed_adjustment_cents: int = 0
    manual_ca_adjustment_cents: int = 0
    fed_withheld_cents: int = 0
    ca_withheld_cents: int = 0
    ny_withheld_cents: int = 0
    oasdi_withheld_cents: int = 0
    medicare_withheld_cents: int = 0
    casdi_withheld_cents: int = 0
    active_states: tuple[str, ...] | list[str] | None = None
    resident_state: str | None = None
    custom_state_configs: dict[str, dict[str, Any]] | None = None
    state_wages_cents: dict[str, int] | None = None
    state_withheld_cents: dict[str, int] | None = None


def _round_cents(value: Decimal) -> int:
    return int(value.quantize(_ONE, rounding=ROUND_HALF_UP))


def _apply_brackets(
    end_cents: int,
    brackets: Sequence[Sequence[Any]],
    *,
    start_offset_cents: int = 0,
) -> Decimal:
    """Compute progressive bracket tax on [start_offset_cents, end_cents)."""
    if end_cents <= start_offset_cents:
        return _ZERO
    tax = _ZERO
    prev_upper = 0
    for upper, rate in brackets:
        band_start = max(prev_upper, start_offset_cents)
        band_end = end_cents if upper is None else min(int(upper), end_cents)
        if band_end > band_start:
            tax += Decimal(band_end - band_start) * Decimal(str(rate))
        if upper is None or end_cents <= int(upper):
            break
        prev_upper = int(upper)
    return tax


def _compute_capital_gains(
    short_term_cents: int,
    long_term_cents: int,
    carryforward_cents: int,
    annual_loss_limit_cents: int,
) -> tuple[int, int, int]:
    """Return (net_cap_gain_in_agi_cents, remaining_carryforward_cents, preferential_ltcg_cents)."""
    raw_net = short_term_cents + long_term_cents - max(0, carryforward_cents)
    if raw_net < 0:
        loss = abs(raw_net)
        deductible_loss = min(loss, annual_loss_limit_cents)
        return -deductible_loss, loss - deductible_loss, 0
    preferential_ltcg = min(max(0, long_term_cents), raw_net) if raw_net > 0 else 0
    return raw_net, 0, preferential_ltcg


def _compute_ny_recapture(
    ny_agi_cents: int,
    ny_base_taxable_cents: int,
    ny_brackets: Sequence[Sequence[Any]],
    recapture_agi_threshold_cents: int,
) -> Decimal:
    """Compute NY Tax Law § 601(d) tax benefit recapture across $50k AGI phase-in bands."""
    if ny_agi_cents <= recapture_agi_threshold_cents or ny_base_taxable_cents <= 0:
        return _ZERO

    base_idx = 0
    prev_upper = 0
    for idx, (upper, _) in enumerate(ny_brackets):
        if upper is None or recapture_agi_threshold_cents < int(upper):
            base_idx = idx
            break
        prev_upper = int(upper)

    recapture = _ZERO
    band_width = Decimal(_NY_RECAPTURE_PHASEIN_WIDTH_CENTS)

    if base_idx > 0:
        base_rate = Decimal(str(ny_brackets[base_idx][1]))
        capped_t = min(ny_base_taxable_cents, prev_upper)
        max_savings = Decimal(capped_t) * base_rate - _apply_brackets(capped_t, ny_brackets)
        if max_savings > _ZERO:
            frac = min(_ONE, Decimal(ny_agi_cents - recapture_agi_threshold_cents) / band_width)
            recapture += max_savings * frac

    for idx in range(base_idx + 1, len(ny_brackets)):
        tier_threshold = int(ny_brackets[idx - 1][0])
        if ny_agi_cents <= tier_threshold:
            break
        prev_rate = Decimal(str(ny_brackets[idx - 1][1]))
        curr_rate = Decimal(str(ny_brackets[idx][1]))
        capped_t = min(ny_base_taxable_cents, tier_threshold)
        frac = min(_ONE, Decimal(ny_agi_cents - tier_threshold) / band_width)
        recapture += Decimal(capped_t) * (curr_rate - prev_rate) * frac

    return max(_ZERO, recapture)


def compute_annual_taxes(inp: TaxInput, cfg: dict[str, Any]) -> dict[str, Any]:
    """Compute annual MFJ Federal, NY Non-Resident, CA Resident, and payroll taxes."""
    validate_tax_config(cfg)

    # --- Federal Income & Payroll ---
    fed_wages = inp.user_fed_wages_cents + inp.spouse_fed_wages_cents
    taxable_interest = inp.ordinary_interest_cents + inp.us_treasury_interest_cents
    total_dividends = max(inp.ordinary_dividends_cents, inp.qualified_dividends_cents)
    qualified_dividends = max(0, inp.qualified_dividends_cents)
    non_qualified_dividends = max(0, total_dividends - qualified_dividends)

    cap_loss_limit = int(cfg.get("fed_cap_loss_limit_cents", 300000))
    fed_net_cap_agi, fed_rem_cf, fed_pref_ltcg = _compute_capital_gains(
        inp.short_term_cap_gain_cents,
        inp.long_term_cap_gain_cents,
        inp.fed_cap_loss_carryforward_cents,
        cap_loss_limit,
    )

    fed_agi = fed_wages + taxable_interest + total_dividends + fed_net_cap_agi + inp.manual_fed_adjustment_cents
    fed_std_ded = int(cfg["fed_std_deduction_cents"])
    fed_taxable = max(0, fed_agi - fed_std_ded)
    fed_preferential = min(fed_taxable, qualified_dividends + fed_pref_ltcg)
    fed_ordinary_taxable = fed_taxable - fed_preferential

    fed_ordinary_tax = _round_cents(_apply_brackets(fed_ordinary_taxable, cfg["fed_ordinary_brackets"]))
    fed_ltcg_tax = _round_cents(
        _apply_brackets(fed_taxable, cfg["fed_ltcg_brackets"], start_offset_cents=fed_ordinary_taxable)
    )
    fed_regular_tax = fed_ordinary_tax + fed_ltcg_tax
    fed_ftc = min(max(0, inp.foreign_tax_credit_cents), fed_regular_tax)
    fed_income_tax_after_credits = fed_regular_tax - fed_ftc

    combined_medicare_wages = max(0, inp.user_medicare_wages_cents) + max(0, inp.spouse_medicare_wages_cents)
    addl_medicare_base = max(0, combined_medicare_wages - int(cfg["fed_addl_medicare_threshold_cents"]))
    addl_medicare_tax = _round_cents(
        Decimal(addl_medicare_base) * Decimal(str(cfg["fed_addl_medicare_rate"]))
    )

    nii = max(0, taxable_interest + total_dividends + fed_net_cap_agi)
    magi_excess = max(0, fed_agi - int(cfg["fed_niit_threshold_cents"]))
    niit_base = min(nii, magi_excess)
    niit_tax = _round_cents(Decimal(niit_base) * Decimal(str(cfg["fed_niit_rate"])))

    fed_total_tax = fed_income_tax_after_credits + addl_medicare_tax + niit_tax

    oasdi_cap = int(cfg["oasdi_wage_base_cents"])
    oasdi_rate = Decimal(str(cfg["oasdi_rate"]))
    user_oasdi_tax = _round_cents(Decimal(min(max(0, inp.user_oasdi_wages_cents), oasdi_cap)) * oasdi_rate)
    spouse_oasdi_tax = _round_cents(Decimal(min(max(0, inp.spouse_oasdi_wages_cents), oasdi_cap)) * oasdi_rate)
    total_oasdi_tax = user_oasdi_tax + spouse_oasdi_tax
    excess_oasdi = max(0, inp.oasdi_withheld_cents - total_oasdi_tax)

    medicare_rate = Decimal(str(cfg["medicare_rate"]))
    base_medicare_tax = _round_cents(Decimal(combined_medicare_wages) * medicare_rate)
    total_medicare_tax = base_medicare_tax + addl_medicare_tax

    fed_balance_due = fed_total_tax - inp.fed_withheld_cents - excess_oasdi

    if inp.active_states is None:
        eval_states = ["CA", "NY"]
    else:
        eval_states = list(
            dict.fromkeys(
                code
                for raw in inp.active_states
                if (code := normalize_state_code(raw)) is not None
            )
        )

    effective_resident = normalize_state_code(inp.resident_state)
    if effective_resident is None and len(eval_states) == 1:
        effective_resident = eval_states[0]
    elif effective_resident is None and "CA" in eval_states:
        effective_resident = "CA"

    ny_active = "NY" in eval_states
    ca_active = "CA" in eval_states
    custom_cfgs = inp.custom_state_configs or {}
    st_wages_map = dict(inp.state_wages_cents or {})
    st_wh_map = dict(inp.state_withheld_cents or {})

    # --- New York (IT-203 Non-Resident) ---
    ny_agi = fed_agi - inp.us_treasury_interest_cents
    ny_std_ded = int(cfg["ny_std_deduction_cents"])
    ny_base_taxable = max(0, ny_agi - ny_std_ded) if ny_agi > 0 else 0
    ny_prog_tax_dec = _apply_brackets(ny_base_taxable, cfg["ny_brackets"]) if ny_active else _ZERO
    ny_recapture_dec = (
        _compute_ny_recapture(
            ny_agi,
            ny_base_taxable,
            cfg["ny_brackets"],
            int(cfg["ny_recapture_agi_threshold_cents"]),
        )
        if ny_active
        else _ZERO
    )
    ny_prog_tax = _round_cents(ny_prog_tax_dec)
    ny_recapture_tax = _round_cents(ny_recapture_dec)
    ny_base_total_tax_dec = ny_prog_tax_dec + ny_recapture_dec
    ny_base_total_tax = _round_cents(ny_base_total_tax_dec)

    if ny_active and ny_agi > 0 and inp.ny_sourced_wages_cents > 0:
        ny_income_pct = min(_ONE, max(_ZERO, Decimal(inp.ny_sourced_wages_cents) / Decimal(ny_agi)))
    else:
        ny_income_pct = _ZERO
    ny_total_tax = _round_cents(ny_base_total_tax_dec * ny_income_pct) if ny_active else 0
    ny_wh_effective = inp.ny_withheld_cents if ny_active else 0
    ny_balance_due = ny_total_tax - ny_wh_effective

    # --- California (Resident + Schedule S OSTC + CASDI) ---
    ca_cap_limit = int(cfg.get("ca_cap_loss_limit_cents", cap_loss_limit))
    ca_net_cap_agi, ca_rem_cf, _ = _compute_capital_gains(
        inp.short_term_cap_gain_cents,
        inp.long_term_cap_gain_cents,
        inp.ca_cap_loss_carryforward_cents,
        ca_cap_limit,
    )
    cap_gain_diff = ca_net_cap_agi - fed_net_cap_agi
    hsa_addback = inp.hsa_fed_exempt_contrib_cents + inp.hsa_earnings_cents
    ca_agi = (
        fed_agi
        - inp.us_treasury_interest_cents
        + inp.tax_exempt_interest_cents
        + hsa_addback
        + inp.ca_commuter_addback_cents
        + cap_gain_diff
        + inp.manual_ca_adjustment_cents
    )
    ca_std_ded = int(cfg["ca_std_deduction_cents"])
    ca_taxable = max(0, ca_agi - ca_std_ded) if ca_active else 0
    ca_schedule_y_tax = _round_cents(_apply_brackets(ca_taxable, cfg["ca_brackets"])) if ca_active else 0

    base_exemption = int(cfg["ca_personal_exemption_credit_cents"])
    phaseout_agi = int(cfg["ca_exemption_phaseout_agi_cents"])
    step_cents = int(cfg["ca_exemption_step_cents"])
    reduction_per_step = int(cfg["ca_exemption_reduction_per_step_cents"])
    if fed_agi > phaseout_agi:
        steps = (fed_agi - phaseout_agi + step_cents - 1) // step_cents
        ca_exemption_credit = max(0, base_exemption - steps * reduction_per_step)
    else:
        ca_exemption_credit = base_exemption

    ca_regular_after_exemption = max(0, ca_schedule_y_tax - ca_exemption_credit) if ca_active else 0
    mhst_base = max(0, ca_taxable - int(cfg["ca_mental_health_threshold_cents"])) if ca_active else 0
    ca_mhst = _round_cents(Decimal(mhst_base) * Decimal(str(cfg["ca_mental_health_rate"]))) if ca_active else 0
    ca_tax_before_ostc = ca_regular_after_exemption + ca_mhst

    double_taxed = min(max(0, inp.ny_sourced_wages_cents), max(0, ca_agi)) if (ca_active and ny_active) else 0
    if double_taxed > 0 and ca_agi > 0 and ny_total_tax > 0 and inp.ny_sourced_wages_cents > 0:
        ny_tax_on_double_taxed_dec = (
            Decimal(ny_total_tax) * Decimal(double_taxed) / Decimal(inp.ny_sourced_wages_cents)
        )
        ca_prop_tax_dec = Decimal(ca_tax_before_ostc) * Decimal(double_taxed) / Decimal(ca_agi)
        ny_tax_on_double_taxed = _round_cents(ny_tax_on_double_taxed_dec)
        ca_prop_tax = _round_cents(ca_prop_tax_dec)
        ca_ostc = min(_round_cents(min(ny_tax_on_double_taxed_dec, ca_prop_tax_dec)), ca_tax_before_ostc)
    else:
        ny_tax_on_double_taxed = 0
        ca_prop_tax = 0
        ca_ostc = 0

    ca_total_tax = max(0, ca_tax_before_ostc - ca_ostc) if ca_active else 0
    ca_wh_effective = inp.ca_withheld_cents if ca_active else 0
    ca_balance_due = ca_total_tax - ca_wh_effective

    casdi_rate = Decimal(str(cfg["ca_sdi_rate"]))
    user_casdi_tax = _round_cents(Decimal(max(0, inp.user_casdi_wages_cents)) * casdi_rate) if ca_active else 0
    spouse_casdi_tax = _round_cents(Decimal(max(0, inp.spouse_casdi_wages_cents)) * casdi_rate) if ca_active else 0
    total_casdi_tax = user_casdi_tax + spouse_casdi_tax
    casdi_wh_effective = inp.casdi_withheld_cents if ca_active else 0

    ny_payload = {
        "state_code": "NY",
        "state_name": "New York",
        "role": "resident" if effective_resident == "NY" else "non_resident",
        "engine_type": "built_in",
        "has_income_tax": True,
        "needs_configuration": False,
        "agi_cents": ny_agi,
        "ny_sourced_wages_cents": inp.ny_sourced_wages_cents,
        "std_deduction_cents": ny_std_ded,
        "taxable_income_cents": ny_base_taxable,
        "base_taxable_income_cents": ny_base_taxable,
        "progressive_tax_cents": ny_prog_tax,
        "recapture_tax_cents": ny_recapture_tax,
        "base_total_tax_cents": ny_base_total_tax,
        "ny_income_pct": str(ny_income_pct.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)),
        "total_tax_cents": ny_total_tax,
        "withheld_cents": ny_wh_effective,
        "balance_due_cents": ny_balance_due,
        "notes": "Built-in New York Form IT-203 progressive engine",
    }

    ca_payload = {
        "state_code": "CA",
        "state_name": "California",
        "role": "resident" if effective_resident == "CA" else "non_resident",
        "engine_type": "built_in",
        "has_income_tax": True,
        "needs_configuration": False,
        "agi_cents": ca_agi,
        "cap_gain_in_agi_cents": ca_net_cap_agi,
        "cap_loss_diff_cents": cap_gain_diff,
        "remaining_cap_loss_carryforward_cents": ca_rem_cf,
        "hsa_addback_cents": hsa_addback,
        "ca_commuter_addback_cents": inp.ca_commuter_addback_cents,
        "std_deduction_cents": ca_std_ded,
        "taxable_income_cents": ca_taxable,
        "schedule_y_tax_cents": ca_schedule_y_tax,
        "personal_exemption_base_cents": base_exemption,
        "personal_exemption_credit_cents": ca_exemption_credit,
        "regular_tax_after_exemption_cents": ca_regular_after_exemption,
        "mental_health_tax_cents": ca_mhst,
        "tax_before_ostc_cents": ca_tax_before_ostc,
        "double_taxed_income_cents": double_taxed,
        "ostc_ny_tax_on_double_taxed_cents": ny_tax_on_double_taxed,
        "ostc_ca_proportional_tax_cents": ca_prop_tax,
        "ostc_cents": ca_ostc,
        "total_tax_cents": ca_total_tax,
        "casdi_tax_cents": total_casdi_tax,
        "casdi_withheld_cents": casdi_wh_effective,
        "withheld_cents": ca_wh_effective,
        "balance_due_cents": ca_balance_due,
        "notes": "Built-in California Form 540 + Schedule S OSTC engine",
    }

    states_out: dict[str, Any] = {}
    filing_status_str = str(cfg.get("filing_status", "mfj"))
    for st in eval_states:
        if st == "CA":
            states_out["CA"] = ca_payload
        elif st == "NY":
            states_out["NY"] = ny_payload
        else:
            st_role = "resident" if st == effective_resident else "non_resident"
            if st_role == "resident":
                st_agi_cents = max(0, fed_agi - inp.us_treasury_interest_cents) if fed_agi > 0 else max(0, int(st_wages_map.get(st, 0)))
            else:
                st_agi_cents = max(0, int(st_wages_map.get(st, 0)))
            sdi_wages_cents = max(0, int(st_wages_map.get(st, st_agi_cents)))
            generic = compute_generic_state_tax(
                st_agi_cents / 100.0,
                filing_status_str,
                st,
                custom_cfgs.get(st),
                sdi_wages=sdi_wages_cents / 100.0,
            )
            st_total_tax_cents = _round_cents(Decimal(str(generic["total_tax"])) * Decimal("100"))
            st_inc_tax_cents = _round_cents(Decimal(str(generic["income_tax"])) * Decimal("100"))
            st_sdi_cents = _round_cents(Decimal(str(generic["sdi_tax"])) * Decimal("100"))
            st_std_ded_cents = _round_cents(Decimal(str(generic["standard_deduction"])) * Decimal("100"))
            st_taxable_cents = _round_cents(Decimal(str(generic["taxable_income"])) * Decimal("100"))
            st_wh_cents = max(0, int(st_wh_map.get(st, 0)))
            states_out[st] = {
                "state_code": st,
                "state_name": generic["state_name"],
                "role": st_role,
                "engine_type": generic["engine_type"],
                "has_income_tax": generic["has_income_tax"],
                "needs_configuration": generic["needs_configuration"],
                "agi_cents": st_agi_cents,
                "std_deduction_cents": st_std_ded_cents,
                "taxable_income_cents": st_taxable_cents,
                "income_tax_cents": st_inc_tax_cents,
                "sdi_tax_cents": st_sdi_cents,
                "total_tax_cents": st_total_tax_cents,
                "withheld_cents": st_wh_cents,
                "balance_due_cents": st_total_tax_cents - st_wh_cents,
                "effective_rate": generic["effective_rate"],
                "marginal_rate": generic["marginal_rate"],
                "notes": generic["notes"],
            }

    total_income_tax = fed_total_tax + sum(int(s["total_tax_cents"]) for s in states_out.values())
    total_withheld = inp.fed_withheld_cents + excess_oasdi + sum(int(s["withheld_cents"]) for s in states_out.values())

    out: dict[str, Any] = {
        "tax_year": inp.tax_year,
        "filing_status": filing_status_str,
        "active_states": eval_states,
        "resident_state": effective_resident,
        "federal": {
            "wages_cents": fed_wages,
            "taxable_interest_cents": taxable_interest,
            "us_treasury_interest_cents": inp.us_treasury_interest_cents,
            "tax_exempt_interest_cents": inp.tax_exempt_interest_cents,
            "ordinary_dividends_cents": total_dividends,
            "qualified_dividends_cents": qualified_dividends,
            "non_qualified_dividends_cents": non_qualified_dividends,
            "short_term_cap_gain_cents": inp.short_term_cap_gain_cents,
            "long_term_cap_gain_cents": inp.long_term_cap_gain_cents,
            "cap_loss_carryforward_used_cents": max(0, inp.fed_cap_loss_carryforward_cents),
            "net_cap_gain_in_agi_cents": fed_net_cap_agi,
            "remaining_cap_loss_carryforward_cents": fed_rem_cf,
            "agi_cents": fed_agi,
            "std_deduction_cents": fed_std_ded,
            "taxable_income_cents": fed_taxable,
            "ordinary_taxable_income_cents": fed_ordinary_taxable,
            "preferential_income_cents": fed_preferential,
            "ordinary_tax_cents": fed_ordinary_tax,
            "ltcg_tax_cents": fed_ltcg_tax,
            "regular_tax_before_credits_cents": fed_regular_tax,
            "foreign_tax_credit_applied_cents": fed_ftc,
            "income_tax_after_credits_cents": fed_income_tax_after_credits,
            "addl_medicare_wages_cents": combined_medicare_wages,
            "addl_medicare_tax_cents": addl_medicare_tax,
            "nii_cents": nii,
            "niit_base_cents": niit_base,
            "niit_tax_cents": niit_tax,
            "total_tax_cents": fed_total_tax,
            "withheld_cents": inp.fed_withheld_cents,
            "excess_oasdi_credit_cents": excess_oasdi,
            "balance_due_cents": fed_balance_due,
        },
        "payroll": {
            "oasdi_wage_base_cents": oasdi_cap,
            "user_oasdi_wages_cents": inp.user_oasdi_wages_cents,
            "spouse_oasdi_wages_cents": inp.spouse_oasdi_wages_cents,
            "user_oasdi_tax_cents": user_oasdi_tax,
            "spouse_oasdi_tax_cents": spouse_oasdi_tax,
            "total_oasdi_tax_cents": total_oasdi_tax,
            "oasdi_withheld_cents": inp.oasdi_withheld_cents,
            "excess_oasdi_withheld_cents": excess_oasdi,
            "user_medicare_wages_cents": inp.user_medicare_wages_cents,
            "spouse_medicare_wages_cents": inp.spouse_medicare_wages_cents,
            "combined_medicare_wages_cents": combined_medicare_wages,
            "base_medicare_tax_cents": base_medicare_tax,
            "addl_medicare_tax_cents": addl_medicare_tax,
            "total_medicare_tax_cents": total_medicare_tax,
            "medicare_withheld_cents": inp.medicare_withheld_cents,
            "medicare_withholding_diff_cents": inp.medicare_withheld_cents - total_medicare_tax,
            "user_casdi_wages_cents": inp.user_casdi_wages_cents if ca_active else 0,
            "spouse_casdi_wages_cents": inp.spouse_casdi_wages_cents if ca_active else 0,
            "user_casdi_tax_cents": user_casdi_tax,
            "spouse_casdi_tax_cents": spouse_casdi_tax,
            "total_casdi_tax_cents": total_casdi_tax,
            "casdi_withheld_cents": casdi_wh_effective,
            "casdi_withholding_diff_cents": casdi_wh_effective - total_casdi_tax,
        },
        "states": states_out,
        "combined": {
            "total_income_tax_cents": total_income_tax,
            "total_withheld_cents": total_withheld,
            "total_balance_due_cents": total_income_tax - total_withheld,
        },
    }
    if ca_active:
        out["california"] = ca_payload
    if ny_active:
        out["new_york"] = ny_payload
    return out


def _parse_date(val: Any) -> date | None:
    if isinstance(val, datetime):
        return val.date()
    if isinstance(val, date):
        return val
    if isinstance(val, str) and val:
        return date.fromisoformat(val[:10])
    return None


def _quarterly_due_dates(tax_year: int) -> tuple[date, date, date, date]:
    return (
        date(tax_year, 4, 15),
        date(tax_year, 6, 15),
        date(tax_year, 9, 15),
        date(tax_year + 1, 1, 15),
    )


def _payment_quarter(payment_date: date, due_dates: tuple[date, date, date, date]) -> int:
    for idx, due in enumerate(due_dates, start=1):
        if payment_date <= due:
            return idx
    return 4


def _build_mode_plan(
    *,
    annual_target_cents: int,
    rule_used: str,
    weights: Sequence[Any],
    due_dates: tuple[date, date, date, date],
    total_withheld_cents: int,
    direct_by_quarter: dict[int, int],
    as_of_date: date,
) -> dict[str, Any]:
    """Build Q1-Q4 cumulative schedule, mid-year catchup, and remaining split for one mode."""
    remaining_quarters = [idx for idx, due in enumerate(due_dates, start=1) if due >= as_of_date]
    next_unpaid_quarter = remaining_quarters[0] if remaining_quarters else None

    total_direct_paid = sum(direct_by_quarter.values())
    annual_remaining_shortfall = max(0, annual_target_cents - (total_withheld_cents + total_direct_paid))
    if remaining_quarters:
        even_split = _round_cents(Decimal(annual_remaining_shortfall) / Decimal(len(remaining_quarters)))
    else:
        even_split = 0

    quarters: list[dict[str, Any]] = []
    cum_weight = _ZERO
    prev_req_cum = 0
    prev_wh_cum = 0
    cum_direct = 0
    next_catchup = 0

    for idx in range(1, 5):
        weight_dec = Decimal(str(weights[idx - 1]))
        cum_weight += weight_dec
        req_cum = _round_cents(Decimal(annual_target_cents) * cum_weight)
        period_req = req_cum - prev_req_cum
        prev_req_cum = req_cum

        wh_cum = _round_cents(Decimal(total_withheld_cents) * Decimal(idx) / Decimal(4))
        wh_period = wh_cum - prev_wh_cum
        prev_wh_cum = wh_cum

        direct_period = direct_by_quarter.get(idx, 0)
        cum_direct += direct_period
        credited_cum = wh_cum + cum_direct

        shortfall_cum = max(0, req_cum - credited_cum)
        overpayment_cum = max(0, credited_cum - req_cum)
        due = due_dates[idx - 1]
        is_past_due = due < as_of_date
        is_remaining = due >= as_of_date

        if shortfall_cum == 0:
            status = "covered"
        elif is_past_due:
            status = "past_due_shortfall"
        else:
            status = "upcoming"

        if idx == next_unpaid_quarter:
            next_catchup = shortfall_cum

        quarters.append(
            {
                "quarter": idx,
                "due_date": due.isoformat(),
                "weight": str(weights[idx - 1]),
                "is_past_due": is_past_due,
                "is_remaining": is_remaining,
                "period_required_cents": period_req,
                "required_cumulative_cents": req_cum,
                "withholding_period_cents": wh_period,
                "withholding_cumulative_cents": wh_cum,
                "direct_payments_period_cents": direct_period,
                "direct_payments_cumulative_cents": cum_direct,
                "credited_cumulative_cents": credited_cum,
                "cumulative_shortfall_cents": shortfall_cum,
                "cumulative_overpayment_cents": overpayment_cum,
                "cumulative_catchup_cents": shortfall_cum if is_remaining else 0,
                "even_remaining_split_cents": even_split if is_remaining else 0,
                "status": status,
            }
        )

    return {
        "annual_target_cents": annual_target_cents,
        "rule_used": rule_used,
        "annual_remaining_shortfall_cents": annual_remaining_shortfall,
        "next_unpaid_quarter": next_unpaid_quarter,
        "cumulative_catchup_cents": next_catchup,
        "remaining_quarters": remaining_quarters,
        "even_remaining_split_cents": even_split,
        "quarters": quarters,
    }


def _annualize_events_to_tax_input(
    tax_year: int,
    events: Sequence[dict[str, Any]],
    period_end: date,
    factor: Decimal,
) -> TaxInput:
    """Aggregate dated income events up to period_end and annualize by factor."""
    totals: dict[str, int] = {
        "user_fed_wages_cents": 0,
        "spouse_fed_wages_cents": 0,
        "user_medicare_wages_cents": 0,
        "spouse_medicare_wages_cents": 0,
        "user_casdi_wages_cents": 0,
        "spouse_casdi_wages_cents": 0,
        "ny_sourced_wages_cents": 0,
        "ordinary_interest_cents": 0,
        "us_treasury_interest_cents": 0,
        "tax_exempt_interest_cents": 0,
        "ordinary_dividends_cents": 0,
        "qualified_dividends_cents": 0,
        "short_term_cap_gain_cents": 0,
        "long_term_cap_gain_cents": 0,
        "hsa_fed_exempt_contrib_cents": 0,
        "hsa_earnings_cents": 0,
        "ca_commuter_addback_cents": 0,
    }
    period_start = date(tax_year, 1, 1)

    for ev in events:
        ev_date = _parse_date(ev.get("event_date") or ev.get("date"))
        if ev_date is None or ev_date < period_start or ev_date > period_end:
            continue
        amt = int(ev.get("amount_cents") or 0)
        cat = str(ev.get("category") or ev.get("income_type") or "wages").lower()
        owner = str(ev.get("owner") or "user").lower()

        if cat in _WAGE_EVENT_CATEGORIES:
            if owner == "spouse":
                totals["spouse_fed_wages_cents"] += amt
                if ev.get("taxable_fica", True):
                    totals["spouse_medicare_wages_cents"] += amt
                if ev.get("taxable_casdi", False):
                    totals["spouse_casdi_wages_cents"] += amt
            else:
                totals["user_fed_wages_cents"] += amt
                if ev.get("taxable_fica", True):
                    totals["user_medicare_wages_cents"] += amt
                if ev.get("taxable_casdi", False):
                    totals["user_casdi_wages_cents"] += amt

            if "ny_sourced_cents" in ev and ev["ny_sourced_cents"] is not None:
                totals["ny_sourced_wages_cents"] += int(ev["ny_sourced_cents"])
            elif "ny_allocation_pct" in ev and ev["ny_allocation_pct"] is not None:
                totals["ny_sourced_wages_cents"] += _round_cents(
                    Decimal(amt) * Decimal(str(ev["ny_allocation_pct"]))
                )
            elif ev.get("taxable_ny", False):
                totals["ny_sourced_wages_cents"] += amt
        elif cat in {"interest", "ordinary_interest"}:
            totals["ordinary_interest_cents"] += amt
        elif cat == "us_treasury_interest":
            totals["us_treasury_interest_cents"] += amt
        elif cat == "tax_exempt_interest":
            totals["tax_exempt_interest_cents"] += amt
        elif cat == "ordinary_dividends":
            totals["ordinary_dividends_cents"] += amt
        elif cat == "qualified_dividends":
            totals["qualified_dividends_cents"] += amt
            totals["ordinary_dividends_cents"] += amt
        elif cat == "short_term_cap_gain":
            totals["short_term_cap_gain_cents"] += amt
        elif cat == "long_term_cap_gain":
            totals["long_term_cap_gain_cents"] += amt
        elif cat == "hsa_addback":
            totals["hsa_fed_exempt_contrib_cents"] += amt
        elif cat == "hsa_earnings":
            totals["hsa_earnings_cents"] += amt
        elif cat == "ca_commuter_addback":
            totals["ca_commuter_addback_cents"] += amt

    annualized = {k: _round_cents(Decimal(v) * factor) for k, v in totals.items()}
    return TaxInput(tax_year=tax_year, **annualized)


def _build_schedule_ai(
    *,
    tax_year: int,
    jurisdiction: str,
    weights: Sequence[Any],
    safe_harbor_quarters: Sequence[dict[str, Any]],
    dated_events: Sequence[dict[str, Any]] | None,
    cfg: dict[str, Any],
) -> dict[str, Any]:
    """Compute IRS Form 2210 Schedule AI / FTB 5805 annualized installments."""
    has_events = bool(dated_events)
    quarters_out: list[dict[str, Any]] = []
    cum_weight = _ZERO

    for q_idx, (start_md, end_md, factor) in enumerate(
        [(p[1], p[2], p[3]) for p in _SCHEDULE_AI_PERIODS], start=1
    ):
        period_start = date(tax_year, start_md[0], start_md[1])
        period_end = date(tax_year, end_md[0], end_md[1])
        cum_weight += Decimal(str(weights[q_idx - 1]))
        cum_pct = Decimal("0.90") * cum_weight

        sh_q = safe_harbor_quarters[q_idx - 1]
        if has_events and dated_events is not None:
            ann_inp = _annualize_events_to_tax_input(tax_year, dated_events, period_end, factor)
            ann_res = compute_annual_taxes(ann_inp, cfg)
            ann_agi = int(ann_res[jurisdiction]["agi_cents"])
            ann_tax = int(ann_res[jurisdiction]["total_tax_cents"])
            ann_cum = _round_cents(Decimal(ann_tax) * cum_pct)
        else:
            ann_agi = 0
            ann_tax = 0
            ann_cum = int(sh_q["required_cumulative_cents"])

        effective_cum = min(ann_cum, int(sh_q["required_cumulative_cents"]))
        credited_cum = int(sh_q["credited_cumulative_cents"])

        quarters_out.append(
            {
                "quarter": q_idx,
                "period_start": period_start.isoformat(),
                "period_end": period_end.isoformat(),
                "annualization_factor": str(factor),
                "annualized_agi_cents": ann_agi,
                "annualized_total_tax_cents": ann_tax,
                "cumulative_pct": str(cum_pct),
                "annualized_cumulative_cents": ann_cum,
                "effective_cumulative_cents": effective_cum,
                "credited_cumulative_cents": credited_cum,
                "cumulative_shortfall_cents": max(0, effective_cum - credited_cum),
            }
        )

    return {
        "has_dated_events": has_events,
        "quarters": quarters_out,
    }


def compute_quarterly_plan(
    annual_result: dict[str, Any],
    prior_year: dict[str, Any] | None,
    direct_payments: list[dict[str, Any]],
    cfg: dict[str, Any],
    *,
    as_of_date: date,
    schedule_ai: bool = False,
    dated_events: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Compute side-by-side Safe Harbor vs Projected Actual quarterly plans for Fed, CA, NY."""
    validate_tax_config(cfg)
    tax_year = int(annual_result["tax_year"])
    due_dates = _quarterly_due_dates(tax_year)

    prior_confirmed = prior_year is not None and bool(prior_year.get("confirmed", True))
    prior_year_missing = not prior_confirmed
    prior_fed_agi = int(prior_year.get("fed_agi_cents") or 0) if prior_confirmed and prior_year else 0
    hi_threshold = int(cfg.get("prior_year_high_income_agi_cents", _HUNDRED_THOUSAND_FIFTY_AGI_CENTS))
    hi_pct = Decimal(str(cfg.get("safe_harbor_high_income_pct", "1.10")))
    prior_pct = hi_pct if prior_fed_agi > hi_threshold else Decimal("1.00")

    ca_agi = int((annual_result.get("california") or {}).get("agi_cents") or 0)
    ca_high_income_threshold = int(cfg.get("ca_high_income_safe_harbor_agi_cents", 100000000))

    raw_active_states = annual_result.get("active_states")
    if isinstance(raw_active_states, list):
        active_states = [
            code
            for entry in raw_active_states
            if (code := normalize_state_code(entry)) is not None
        ]
    else:
        active_states = []
        if "california" in annual_result:
            active_states.append("CA")
        if "new_york" in annual_result:
            active_states.append("NY")

    ca_high_income_rule_applied = ("CA" in active_states) and (ca_agi >= ca_high_income_threshold)

    direct_map: dict[str, dict[int, int]] = {"federal": {1: 0, 2: 0, 3: 0, 4: 0}}
    for st in active_states:
        direct_map[legacy_key_for_state(st)] = {1: 0, 2: 0, 3: 0, 4: 0}

    for payment in direct_payments:
        raw_jur = str(payment.get("jurisdiction") or "").strip()
        if raw_jur.lower() == "federal":
            jur = "federal"
        else:
            st_code = jurisdiction_to_state_code(raw_jur)
            jur = legacy_key_for_state(st_code) if st_code else raw_jur.lower()
        if jur not in direct_map:
            continue
        amount = int(payment.get("amount_cents") or 0)
        p_date = _parse_date(payment.get("payment_date"))
        if p_date is not None:
            q = _payment_quarter(p_date, due_dates)
        elif payment.get("quarter") in (1, 2, 3, 4):
            q = int(payment["quarter"])
        else:
            q = 4
        direct_map[jur][q] += amount

    default_state_weights = [Decimal("0.25"), Decimal("0.25"), Decimal("0.25"), Decimal("0.25")]
    jurisdiction_specs: list[tuple[str, str | None, str | None, list[Decimal], dict[str, Any]]] = [
        ("federal", None, "fed_total_tax_cents", cfg["fed_quarterly_weights"], annual_result["federal"]),
    ]
    states_map = annual_result.get("states") or {}
    for st in active_states:
        leg_key = legacy_key_for_state(st)
        st_data = states_map.get(st) or annual_result.get(leg_key) or {}
        if st == "CA":
            weights = cfg["ca_quarterly_weights"]
            prior_col = "ca_total_tax_cents"
        elif st == "NY":
            weights = cfg["ny_quarterly_weights"]
            prior_col = "ny_total_tax_cents"
        else:
            weights = default_state_weights
            prior_col = None
        jurisdiction_specs.append((leg_key, st, prior_col, weights, st_data))

    jurisdictions_out: dict[str, Any] = {}
    states_quarterly_out: dict[str, Any] = {}
    state_returns_json = (
        prior_year.get("state_returns_json") or {}
        if prior_confirmed and prior_year is not None
        else {}
    )

    for jur, st_code, prior_tax_key, weights, data_obj in jurisdiction_specs:
        curr_tax = int(data_obj.get("total_tax_cents") or 0)
        curr_90 = _round_cents(Decimal(curr_tax) * Decimal("0.90"))
        withheld = int(data_obj.get("withheld_cents") or 0)
        if jur == "federal":
            withheld += int(annual_result["federal"].get("excess_oasdi_credit_cents", 0))

        prior_tax: int | None = None
        if prior_confirmed and prior_year is not None:
            if prior_tax_key and prior_tax_key in prior_year:
                prior_tax = int(prior_year.get(prior_tax_key) or 0)
            elif st_code and isinstance(state_returns_json, dict) and st_code in state_returns_json:
                prior_tax = int((state_returns_json.get(st_code) or {}).get("total_tax_cents") or 0)

        if jur == "california" and ca_high_income_rule_applied:
            sh_target = curr_90
            sh_rule = "ca_1m_90pct_current"
        elif prior_year_missing or prior_tax is None:
            sh_target = curr_90
            sh_rule = "90pct_current"
        else:
            prior_target = _round_cents(Decimal(prior_tax) * prior_pct)
            if prior_target <= curr_90:
                sh_target = prior_target
                sh_rule = "110pct_prior" if prior_pct == Decimal("1.10") else "100pct_prior"
            else:
                sh_target = curr_90
                sh_rule = "90pct_current"

        sh_plan = _build_mode_plan(
            annual_target_cents=sh_target,
            rule_used=sh_rule,
            weights=weights,
            due_dates=due_dates,
            total_withheld_cents=withheld,
            direct_by_quarter=direct_map[jur],
            as_of_date=as_of_date,
        )
        proj_plan = _build_mode_plan(
            annual_target_cents=curr_tax,
            rule_used="100pct_current",
            weights=weights,
            due_dates=due_dates,
            total_withheld_cents=withheld,
            direct_by_quarter=direct_map[jur],
            as_of_date=as_of_date,
        )

        sched_ai_data = (
            _build_schedule_ai(
                tax_year=tax_year,
                jurisdiction=jur,
                weights=weights,
                safe_harbor_quarters=sh_plan["quarters"],
                dated_events=dated_events,
                cfg=cfg,
            )
            if schedule_ai and jur in ("federal", "california", "new_york")
            else None
        )

        entry = {
            "jurisdiction": jur,
            "state_code": st_code,
            "state_name": state_name(st_code) if st_code else "Federal",
            "current_total_tax_cents": curr_tax,
            "prior_total_tax_cents": prior_tax,
            "withheld_cents": withheld,
            "direct_payments_total_cents": sum(direct_map[jur].values()),
            "quarterly_weights": [str(w) for w in weights],
            "safe_harbor": sh_plan,
            "projected_actual": proj_plan,
            "schedule_ai": sched_ai_data,
        }
        jurisdictions_out[jur] = entry
        if st_code:
            states_quarterly_out[st_code] = entry

    return {
        "tax_year": tax_year,
        "as_of_date": as_of_date.isoformat(),
        "prior_year_missing": prior_year_missing,
        "ca_high_income_rule_applied": ca_high_income_rule_applied,
        "schedule_ai_enabled": schedule_ai,
        "active_states": active_states,
        "jurisdictions": jurisdictions_out,
        "states": states_quarterly_out,
    }
