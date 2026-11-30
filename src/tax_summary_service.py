from __future__ import annotations

from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from src.reconciliation import reconcile_tax_year
from src.rsu_schedule import project_rsu_year
from src.security import mask_pii
from src.state_registry import (
    DEFAULT_HOUSEHOLD_SETTINGS,
    normalize_state_code,
    resolve_active_states,
)
from src.tax_engine import TaxInput, compute_annual_taxes, compute_quarterly_plan
from src.tax_tables import get_default_tax_config
from src.withholding_planner import extract_empirical_baselines, plan_next_year_withholding


def _to_date(val: Any) -> date | None:
    if isinstance(val, date):
        return val
    if isinstance(val, str) and val:
        try:
            return date.fromisoformat(val[:10])
        except ValueError:
            return None
    return None


def _pct_int(cents: int, pct: Any) -> int:
    try:
        dec_pct = Decimal(str(pct))
    except Exception:
        return 0
    return int((Decimal(cents) * dec_pct / Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


class TaxSummaryService:
    """Aggregates reconciled line items, RSU schedules, and tax tables into dashboard outputs."""

    def __init__(self, db: Any) -> None:
        self.db = db

    def _load_year_context(self, tax_year: int) -> dict[str, Any]:
        all_docs = self.db.list_documents(tax_year=tax_year, include_archived=False)
        all_items = self.db.list_line_items(tax_year=tax_year, active_docs_only=True)
        accounts = self.db.list_accounts(active_only=False)
        accounts_by_id = {int(a["id"]): a for a in accounts}
        recon = reconcile_tax_year(all_docs, all_items, accounts_by_id)
        if recon.status_updates:
            self.db.update_line_item_reconciliation(recon.status_updates)
            # Refresh in-memory items with computed reconciliation statuses
            for item in all_items:
                iid = int(item["id"])
                if item.get("confidence_status") == "excluded" or item.get("reconciliation_status") == "excluded_user":
                    continue
                if iid in recon.status_updates:
                    st, note = recon.status_updates[iid]
                    item["reconciliation_status"] = st
                    item["reconciliation_note"] = note

        cfg_row = self.db.get_tax_config(tax_year)
        tax_cfg = (
            dict(cfg_row["config_json"])
            if cfg_row and isinstance(cfg_row.get("config_json"), dict) and cfg_row["config_json"]
            else get_default_tax_config(tax_year)
        )
        prior_year = self.db.get_prior_year_return(tax_year - 1)
        direct_payments = self.db.list_estimated_payments(tax_year)
        grants = self.db.list_rsu_grants()
        vests = self.db.list_rsu_vests()
        household_settings = (
            self.db.get_household_settings()
            if callable(getattr(self.db, "get_household_settings", None))
            else dict(DEFAULT_HOUSEHOLD_SETTINGS)
        )
        return {
            "docs": all_docs,
            "items": all_items,
            "accounts_by_id": accounts_by_id,
            "recon": recon,
            "tax_cfg": tax_cfg,
            "prior_year": prior_year,
            "direct_payments": direct_payments,
            "grants": grants,
            "vests": vests,
            "household_settings": household_settings,
        }

    def get_year_summary(
        self,
        tax_year: int,
        *,
        scenario_price_cents: int | None = None,
        schedule_ai: bool = False,
        rsu_fed_rate: Decimal = Decimal("0.22"),
        rsu_ca_rate: Decimal = Decimal("0.1023"),
        rsu_ny_rate: Decimal = Decimal("0.1170"),
        include_projected_rsus: bool = True,
        as_of_date: date | None = None,
    ) -> dict[str, Any]:
        ctx = self._load_year_context(tax_year)
        docs = ctx["docs"]
        items = ctx["items"]
        accounts_by_id = ctx["accounts_by_id"]
        recon = ctx["recon"]
        tax_cfg = ctx["tax_cfg"]
        prior_year = ctx["prior_year"]
        direct_payments = ctx["direct_payments"]

        rsu_proj = project_rsu_year(
            ctx["grants"],
            ctx["vests"],
            tax_year,
            scenario_price_cents=scenario_price_cents,
            fed_supp_rate=rsu_fed_rate,
            ca_supp_rate=rsu_ca_rate,
            ny_supp_rate=rsu_ny_rate,
        )

        active_items = [
            i
            for i in items
            if i.get("reconciliation_status") == "active"
            and i.get("confidence_status") != "excluded"
        ]
        docs_by_id = {str(d["id"]): d for d in docs}

        # Determine whether W-2 overrides payslips per owner
        w2_owners = {
            str(d.get("doc_owner"))
            for d in docs
            if d.get("doc_category") == "w2" and d.get("doc_owner")
        }

        user_fed_wages = 0
        spouse_fed_wages = 0
        user_ca_wages = 0
        spouse_ca_wages = 0
        ny_sourced_wages = 0
        user_oasdi_wages = 0
        spouse_oasdi_wages = 0
        user_medicare_wages = 0
        spouse_medicare_wages = 0
        user_casdi_wages = 0
        spouse_casdi_wages = 0

        ordinary_interest = 0
        us_treasury_interest = 0
        tax_exempt_interest = 0
        ordinary_dividends = 0
        qualified_dividends = 0
        st_cap_gain = 0
        lt_cap_gain = 0
        other_misc_income = 0
        foreign_tax_credit = 0

        hsa_contrib = 0
        hsa_earnings = 0
        ca_commuter_addback = 0

        fed_withheld = 0
        ca_withheld = 0
        ny_withheld = 0
        oasdi_withheld = 0
        medicare_withheld = 0
        casdi_withheld = 0
        post_payslip_rsu_wh_total = 0
        state_wages_map: dict[str, int] = {}
        state_withheld_map: dict[str, int] = {}
        detected_states_set: set[str] = set()

        for d in docs:
            dmeta = d.get("parse_metadata_json") or {}
            if isinstance(dmeta, dict):
                for st_raw in dmeta.get("detected_states") or []:
                    st_norm = normalize_state_code(st_raw)
                    if st_norm:
                        detected_states_set.add(st_norm)

        for grant in ctx["grants"]:
            if int(grant.get("ny_workdays") or 0) > 0 or float(grant.get("ny_allocation_pct") or 0) > 0:
                detected_states_set.add("NY")
            st_allocs = grant.get("state_allocations_json") or {}
            if isinstance(st_allocs, dict):
                for raw_st, pct in st_allocs.items():
                    if float(pct or 0) > 0:
                        st_norm = normalize_state_code(raw_st)
                        if st_norm:
                            detected_states_set.add(st_norm)

        dated_events: list[dict[str, Any]] = []
        owners_with_periodic_wages: set[str] = set()

        # Pre-index period-scoped NY wages & CASDI presence per (doc_id, page_number) for Schedule AI
        ny_period_by_doc_page: dict[tuple[str, int], int] = {}
        casdi_docs: set[str] = set()
        periodic_wage_by_key: dict[tuple[str, str, date], dict[str, Any]] = {}
        for item in items:
            recon_st = str(item.get("reconciliation_status") or "active")
            if recon_st.startswith("excluded"):
                continue
            d_id = str(item.get("document_id") or "")
            d_obj = docs_by_id.get(d_id, {})
            if d_obj.get("doc_category") != "payslip":
                continue
            cat_i = str(item.get("category") or "")
            amt_i = int(item.get("amount_cents") or 0)
            p_num = int(item.get("page_number") or 1)
            scope_i = str(item.get("amount_scope") or "period")
            if cat_i == "withholding_casdi" and amt_i > 0:
                casdi_docs.add(d_id)
            if scope_i == "period":
                if cat_i == "taxable_wages_ny":
                    ny_period_by_doc_page[(d_id, p_num)] = (
                        ny_period_by_doc_page.get((d_id, p_num), 0) + amt_i
                    )
                elif cat_i == "taxable_wages_fed":
                    p_dt = _to_date(item.get("pay_period_end")) or _to_date(item.get("statement_date"))
                    if p_dt is not None:
                        own_i = str(item.get("owner") or "user")
                        inst_i = str(d_obj.get("institution") or "")
                        periodic_wage_by_key[(own_i, inst_i, p_dt)] = {
                            "event_date": p_dt,
                            "category": "wages",
                            "amount_cents": amt_i,
                            "owner": own_i,
                            "doc_id": d_id,
                            "page_number": p_num,
                        }

        for p_ev in periodic_wage_by_key.values():
            own_i = str(p_ev["owner"])
            owners_with_periodic_wages.add(own_i)
            d_id = str(p_ev["doc_id"])
            p_num = int(p_ev["page_number"])
            ny_amt = ny_period_by_doc_page.get((d_id, p_num), 0)
            dated_events.append(
                {
                    "event_date": p_ev["event_date"],
                    "category": "wages",
                    "amount_cents": int(p_ev["amount_cents"]),
                    "owner": own_i,
                    "taxable_fica": True,
                    "taxable_casdi": (own_i == "user") or (d_id in casdi_docs),
                    "ny_sourced_cents": ny_amt,
                }
            )

        # Track spouse monthly payslips per doc for CASDI/FICA taxable wage estimation
        spouse_doc_meta: dict[str, dict[str, Any]] = {}
        for item in active_items:
            cat = str(item.get("category") or "")
            owner = str(item.get("owner") or "joint")
            amt = int(item.get("amount_cents") or 0)
            doc_id = str(item.get("document_id") or "")
            doc = docs_by_id.get(doc_id, {})
            acct = accounts_by_id.get(item.get("account_id") or doc.get("account_id") or -1, {})
            wrapper = str(acct.get("tax_wrapper") or "taxable")
            assumptions = acct.get("assumptions_json") or {}
            stmt_dt = _to_date(item.get("statement_date")) or _to_date(item.get("pay_period_end"))

            # HSA account wrapper non-conformity
            if wrapper == "hsa":
                if cat in ("interest_income", "interest_taxable", "dividend_ordinary", "cap_gain_short_term", "cap_gain_long_term", "hsa_earnings"):
                    hsa_earnings += amt
                    if stmt_dt:
                        dated_events.append({"event_date": stmt_dt, "category": "hsa_earnings", "amount_cents": amt, "owner": owner})
                elif cat in ("pretax_hsa", "w2_box12_w"):
                    hsa_contrib += amt
                    if stmt_dt:
                        dated_events.append({"event_date": stmt_dt, "category": "hsa_addback", "amount_cents": amt, "owner": owner})
                continue

            if cat in ("w2_box1_wages", "taxable_wages_fed"):
                if owner == "spouse":
                    spouse_fed_wages += amt
                    spouse_doc_meta.setdefault(doc_id, {"fed_wages": 0, "has_casdi": False, "parking": 0})[
                        "fed_wages"
                    ] += amt
                else:
                    user_fed_wages += amt
                if stmt_dt and owner not in owners_with_periodic_wages:
                    dated_events.append(
                        {
                            "event_date": stmt_dt,
                            "category": "wages",
                            "amount_cents": amt,
                            "owner": owner,
                            "taxable_fica": True,
                            "taxable_casdi": owner == "user",
                        }
                    )
            elif cat in ("w2_box16_ca_wages", "taxable_wages_ca"):
                detected_states_set.add("CA")
                if owner == "spouse":
                    spouse_ca_wages += amt
                else:
                    user_ca_wages += amt
            elif cat in ("w2_box16_ny_wages", "taxable_wages_ny"):
                detected_states_set.add("NY")
                ny_sourced_wages += amt
            elif cat in ("w2_box16_state_wages", "taxable_wages_state"):
                st_norm = normalize_state_code(item.get("state_code")) or normalize_state_code(item.get("jurisdiction"))
                if st_norm:
                    detected_states_set.add(st_norm)
                    state_wages_map[st_norm] = state_wages_map.get(st_norm, 0) + amt
            elif cat in ("w2_box3_oasdi_wages", "w2_box3_ss_wages", "taxable_wages_oasdi"):
                if owner == "spouse":
                    spouse_oasdi_wages += amt
                else:
                    user_oasdi_wages += amt
            elif cat in ("w2_box5_medicare_wages", "taxable_wages_medicare"):
                if owner == "spouse":
                    spouse_medicare_wages += amt
                else:
                    user_medicare_wages += amt
            elif cat == "rsu_income" and doc.get("doc_category") == "rsu_statement":
                # Only post-latest-payslip Shareworks RSU vests remain active after reconciliation
                if owner == "spouse":
                    spouse_fed_wages += amt
                    spouse_ca_wages += amt
                    spouse_medicare_wages += amt
                    spouse_oasdi_wages += amt
                    spouse_casdi_wages += amt
                else:
                    user_fed_wages += amt
                    user_ca_wages += amt
                    user_medicare_wages += amt
                    user_oasdi_wages += amt
                    user_casdi_wages += amt
                if stmt_dt:
                    dated_events.append(
                        {
                            "event_date": stmt_dt,
                            "category": "wages",
                            "amount_cents": amt,
                            "owner": owner,
                            "taxable_fica": True,
                            "taxable_casdi": True,
                        }
                    )
            elif cat in ("pretax_hsa", "w2_box12_w"):
                hsa_contrib += amt
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "hsa_addback", "amount_cents": amt, "owner": owner})
            elif cat == "pretax_commuter":
                ca_commuter_addback += amt
                if owner == "spouse":
                    spouse_doc_meta.setdefault(doc_id, {"fed_wages": 0, "has_casdi": False, "parking": 0})[
                        "parking"
                    ] += amt
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "ca_commuter_addback", "amount_cents": amt, "owner": owner})
            elif cat in ("interest_income", "interest_taxable"):
                # Apply account assumption % for monthly bank/brokerage statements without 1099
                if doc.get("doc_category") in ("bank_statement", "brokerage_statement"):
                    ust_pct = assumptions.get("us_treasury_interest_pct", 0.0)
                    ust_part = _pct_int(amt, ust_pct)
                    ord_part = amt - ust_part
                    us_treasury_interest += ust_part
                    ordinary_interest += ord_part
                    if stmt_dt:
                        if ust_part:
                            dated_events.append({"event_date": stmt_dt, "category": "us_treasury_interest", "amount_cents": ust_part, "owner": owner})
                        if ord_part:
                            dated_events.append({"event_date": stmt_dt, "category": "ordinary_interest", "amount_cents": ord_part, "owner": owner})
                else:
                    ordinary_interest += amt
                    if stmt_dt:
                        dated_events.append({"event_date": stmt_dt, "category": "ordinary_interest", "amount_cents": amt, "owner": owner})
            elif cat == "interest_us_treasury":
                us_treasury_interest += amt
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "us_treasury_interest", "amount_cents": amt, "owner": owner})
            elif cat in ("interest_tax_exempt", "exempt_interest_dividend"):
                tax_exempt_interest += amt
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "tax_exempt_interest", "amount_cents": amt, "owner": owner})
            elif cat == "dividend_ordinary":
                ordinary_dividends += amt
                if doc.get("doc_category") in ("bank_statement", "brokerage_statement"):
                    q_pct = assumptions.get("qualified_div_pct", 0.0)
                    qualified_dividends += _pct_int(amt, q_pct)
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "ordinary_dividends", "amount_cents": amt, "owner": owner})
            elif cat == "dividend_qualified":
                qualified_dividends += amt
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "qualified_dividends", "amount_cents": amt, "owner": owner})
            elif cat in ("cap_gain_distrib", "cap_gain_dist"):
                lt_cap_gain += amt
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "long_term_cap_gain", "amount_cents": amt, "owner": owner})
            elif cat == "cap_gain_short_term":
                st_cap_gain += amt
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "short_term_cap_gain", "amount_cents": amt, "owner": owner})
            elif cat == "cap_gain_long_term":
                lt_cap_gain += amt
                if stmt_dt:
                    dated_events.append({"event_date": stmt_dt, "category": "long_term_cap_gain", "amount_cents": amt, "owner": owner})
            elif cat == "other_income_misc":
                other_misc_income += amt
            elif cat == "foreign_tax_paid":
                foreign_tax_credit += amt
            elif cat in ("withholding_fed", "withholding_fed_extra"):
                fed_withheld += amt
            elif cat == "withholding_ca":
                detected_states_set.add("CA")
                ca_withheld += amt
            elif cat == "withholding_ny":
                detected_states_set.add("NY")
                ny_withheld += amt
            elif cat == "withholding_state":
                st_norm = normalize_state_code(item.get("state_code")) or normalize_state_code(item.get("jurisdiction"))
                if st_norm:
                    detected_states_set.add(st_norm)
                    state_withheld_map[st_norm] = state_withheld_map.get(st_norm, 0) + amt
            elif cat == "withholding_oasdi":
                oasdi_withheld += amt
            elif cat == "withholding_medicare":
                medicare_withheld += amt
            elif cat == "withholding_casdi":
                detected_states_set.add("CA")
                casdi_withheld += amt
                if owner == "spouse" and amt > 0:
                    spouse_doc_meta.setdefault(doc_id, {"fed_wages": 0, "has_casdi": False, "parking": 0})[
                        "has_casdi"
                    ] = True
            elif cat == "rsu_withholding_total":
                post_payslip_rsu_wh_total += amt

        # If spouse had Cal Employee Connect payslips without explicit CA/OASDI/Medicare wage lines:
        if "spouse" not in w2_owners and spouse_ca_wages == 0 and spouse_fed_wages > 0:
            spouse_ca_wages = spouse_fed_wages
        if "spouse" not in w2_owners and spouse_oasdi_wages == 0 and spouse_fed_wages > 0:
            # FICA wages include *RETIREMENT (since CalPERS *RETIREMENT is subject to FICA on SCO stubs)
            calpers_ret = sum(
                int(i.get("amount_cents") or 0)
                for i in active_items
                if i.get("owner") == "spouse" and i.get("category") == "pretax_401k"
            )
            spouse_oasdi_wages = spouse_fed_wages + calpers_ret
            spouse_medicare_wages = spouse_fed_wages + calpers_ret
            for doc_id, smeta in spouse_doc_meta.items():
                if smeta["has_casdi"]:
                    doc_ret = sum(
                        int(i.get("amount_cents") or 0)
                        for i in active_items
                        if str(i.get("document_id")) == doc_id and i.get("category") == "pretax_401k"
                    )
                    spouse_casdi_wages += smeta["fed_wages"] + doc_ret

        # If primary earner had CA wages without explicit CASDI wages, mirror Medicare wages
        if user_casdi_wages == 0 and user_medicare_wages > 0:
            user_casdi_wages = user_medicare_wages

        household_settings = ctx["household_settings"]
        state_resolution = resolve_active_states(
            detected_states=detected_states_set,
            state_settings=household_settings["state_settings"],
        )
        active_states = state_resolution["active_states"]
        eff_resident = state_resolution["effective_resident_state"]

        # Allocate post-payslip Shareworks RSU sell-to-cover withholding across Fed and active state(s)
        if post_payslip_rsu_wh_total > 0:
            ny_is_active = "NY" in active_states
            ca_is_active = "CA" in active_states
            eff_ny_rate = Decimal("0")
            eff_ca_rate = Decimal("0")
            if ny_is_active and ca_is_active:
                ny_frac = Decimal(rsu_proj["ny_sourced_cents"]) / Decimal(max(1, rsu_proj["total_gross_cents"]))
                eff_ny_rate = rsu_ny_rate * ny_frac
                eff_ca_rate = rsu_ca_rate * (Decimal("1") - ny_frac)
            elif ca_is_active:
                eff_ca_rate = rsu_ca_rate
            elif ny_is_active:
                eff_ny_rate = rsu_ny_rate

            denom = rsu_fed_rate + eff_ca_rate + eff_ny_rate + Decimal("0.0145")
            if denom > 0:
                fed_part = int((Decimal(post_payslip_rsu_wh_total) * rsu_fed_rate / denom).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
                ca_part = int((Decimal(post_payslip_rsu_wh_total) * eff_ca_rate / denom).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
                ny_part = int((Decimal(post_payslip_rsu_wh_total) * eff_ny_rate / denom).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
                med_part = post_payslip_rsu_wh_total - fed_part - ca_part - ny_part
                fed_withheld += fed_part
                ca_withheld += ca_part
                ny_withheld += ny_part
                medicare_withheld += max(0, med_part)

        # Include upcoming projected RSU vests if enabled
        if include_projected_rsus and rsu_proj["projected_gross_cents"] > 0:
            for ev in rsu_proj.get("vest_events", []):
                if ev.get("status") == "vested":
                    continue
                v_gross = int(ev.get("gross_cents") or 0)
                if v_gross <= 0:
                    continue
                if ev.get("owner") == "spouse":
                    spouse_fed_wages += v_gross
                    spouse_ca_wages += v_gross
                    spouse_oasdi_wages += v_gross
                    spouse_medicare_wages += v_gross
                    spouse_casdi_wages += v_gross
                else:
                    user_fed_wages += v_gross
                    user_ca_wages += v_gross
                    user_oasdi_wages += v_gross
                    user_medicare_wages += v_gross
                    user_casdi_wages += v_gross
                v_dt = _to_date(ev.get("vest_date"))
                if v_dt:
                    dated_events.append(
                        {
                            "event_date": v_dt,
                            "category": "wages",
                            "amount_cents": v_gross,
                            "owner": ev.get("owner") or "user",
                            "taxable_fica": True,
                            "taxable_casdi": ("CA" in active_states),
                            "ny_sourced_cents": int(ev.get("ny_sourced_cents") or 0) if ("NY" in active_states) else 0,
                        }
                    )
            fed_withheld += rsu_proj["projected_fed_wh_cents"]
            if "CA" in active_states:
                ca_withheld += rsu_proj["projected_ca_wh_cents"]
            if "NY" in active_states:
                ny_withheld += rsu_proj["projected_ny_wh_cents"]

        # NY-sourced income uses max of payslip/W-2 NY wages and RSU schedule NY-sourced amount
        rsu_ny_sourced = (
            int(rsu_proj["ny_sourced_cents"])
            if include_projected_rsus
            else sum(
                int(ev.get("ny_sourced_cents") or 0)
                for ev in rsu_proj.get("vest_events", [])
                if ev.get("status") == "vested"
            )
        )
        ny_sourced_wages = max(ny_sourced_wages, rsu_ny_sourced) if "NY" in active_states else 0

        state_wages_map.setdefault("CA", user_ca_wages + spouse_ca_wages)
        state_withheld_map.setdefault("CA", ca_withheld)
        state_wages_map.setdefault("NY", ny_sourced_wages)
        state_withheld_map.setdefault("NY", ny_withheld)

        fed_cf = int(prior_year.get("fed_cap_loss_carryforward_cents") or 0) if prior_year else 0
        ca_cf = int(prior_year.get("ca_cap_loss_carryforward_cents") or 0) if prior_year else 0

        tax_input = TaxInput(
            tax_year=tax_year,
            user_fed_wages_cents=user_fed_wages,
            spouse_fed_wages_cents=spouse_fed_wages,
            user_ca_wages_cents=user_ca_wages,
            spouse_ca_wages_cents=spouse_ca_wages,
            ny_sourced_wages_cents=ny_sourced_wages,
            user_oasdi_wages_cents=user_oasdi_wages,
            spouse_oasdi_wages_cents=spouse_oasdi_wages,
            user_medicare_wages_cents=user_medicare_wages,
            spouse_medicare_wages_cents=spouse_medicare_wages,
            user_casdi_wages_cents=user_casdi_wages,
            spouse_casdi_wages_cents=spouse_casdi_wages,
            ordinary_interest_cents=ordinary_interest,
            us_treasury_interest_cents=us_treasury_interest,
            tax_exempt_interest_cents=tax_exempt_interest,
            ordinary_dividends_cents=ordinary_dividends,
            qualified_dividends_cents=min(qualified_dividends, ordinary_dividends),
            short_term_cap_gain_cents=st_cap_gain,
            long_term_cap_gain_cents=lt_cap_gain,
            manual_fed_adjustment_cents=other_misc_income,
            manual_ca_adjustment_cents=other_misc_income,
            fed_cap_loss_carryforward_cents=fed_cf,
            ca_cap_loss_carryforward_cents=ca_cf,
            hsa_fed_exempt_contrib_cents=hsa_contrib,
            hsa_earnings_cents=hsa_earnings,
            ca_commuter_addback_cents=ca_commuter_addback,
            foreign_tax_credit_cents=foreign_tax_credit,
            fed_withheld_cents=fed_withheld,
            ca_withheld_cents=ca_withheld,
            ny_withheld_cents=ny_withheld,
            oasdi_withheld_cents=oasdi_withheld,
            medicare_withheld_cents=medicare_withheld,
            casdi_withheld_cents=casdi_withheld,
            active_states=active_states,
            resident_state=eff_resident,
            custom_state_configs=household_settings["state_settings"]["custom_state_configs"],
            state_wages_cents=state_wages_map,
            state_withheld_cents=state_withheld_map,
        )

        annual = compute_annual_taxes(tax_input, tax_cfg)
        quarterly = compute_quarterly_plan(
            annual,
            prior_year,
            direct_payments,
            tax_cfg,
            as_of_date=as_of_date or date.today(),
            schedule_ai=schedule_ai,
            dated_events=dated_events,
        )

        warnings = list(recon.warnings)
        if "CA" in active_states and (hsa_contrib > 0 or hsa_earnings > 0):
            warnings.append(
                {
                    "code": "ca_hsa_nonconformity",
                    "severity": "info",
                    "title": "California HSA Non-Conformity Add-Back Applied",
                    "message": (
                        f"Added back ${(hsa_contrib + hsa_earnings) / 100:,.2f} in HSA contributions/earnings "
                        "to California AGI (HSA deductions and earnings are tax-exempt Federal, taxable CA)."
                    ),
                }
            )
        if quarterly.get("ca_high_income_rule_applied"):
            warnings.append(
                {
                    "code": "ca_1m_safe_harbor_rule",
                    "severity": "warning",
                    "title": "California $1,000,000 AGI Safe Harbor Rule Active",
                    "message": (
                        "California AGI is >= $1,000,000 (MFJ), so FTB eliminates the 110% prior-year Safe Harbor. "
                        "California Safe Harbor is 90% of current-year projected CA tax."
                    ),
                }
            )

        return {
            "tax_year": tax_year,
            "annual": annual,
            "quarterly": quarterly,
            "rsu_projection": rsu_proj,
            "reconciliation_warnings": warnings,
            "metrics": recon.metrics,
            "state_summary": state_resolution,
            "household_settings": household_settings,
            "inputs_summary": {
                "user_fed_wages_cents": user_fed_wages,
                "spouse_fed_wages_cents": spouse_fed_wages,
                "user_ca_wages_cents": user_ca_wages,
                "spouse_ca_wages_cents": spouse_ca_wages,
                "ny_sourced_wages_cents": ny_sourced_wages,
                "ordinary_interest_cents": ordinary_interest,
                "us_treasury_interest_cents": us_treasury_interest,
                "ordinary_dividends_cents": ordinary_dividends,
                "qualified_dividends_cents": min(qualified_dividends, ordinary_dividends),
                "short_term_cap_gain_cents": st_cap_gain,
                "long_term_cap_gain_cents": lt_cap_gain,
                "hsa_addback_cents": hsa_contrib + hsa_earnings,
                "ca_commuter_addback_cents": ca_commuter_addback,
                "foreign_tax_credit_cents": foreign_tax_credit,
                "fed_withheld_cents": fed_withheld,
                "ca_withheld_cents": ca_withheld,
                "ny_withheld_cents": ny_withheld,
            },
            "prior_year_return": prior_year,
            "estimated_payments": direct_payments,
            "tax_config": tax_cfg,
        }

    def get_waterfall(self, tax_year: int) -> dict[str, Any]:
        ctx = self._load_year_context(tax_year)
        items = ctx["items"]
        docs_by_id = {str(d["id"]): d for d in ctx["docs"]}

        stage_order = {
            "gross": 1,
            "employer_benefit": 2,
            "pretax_deduction": 3,
            "taxable_wages": 4,
            "equity_and_investments": 5,
            "withholding_and_credits": 6,
            "excluded_accounts": 7,
        }
        stage_titles = {
            "gross": "1. Gross Compensation & Earnings",
            "employer_benefit": "2. Non-Taxable Employer Contributions",
            "pretax_deduction": "3. Pre-Tax Payroll Deductions (Fed vs. CA Rules)",
            "taxable_wages": "4. Taxable Wages by Jurisdiction",
            "equity_and_investments": "5. Equity (RSU) & Investment Income",
            "withholding_and_credits": "6. Taxes Already Withheld & Credits",
            "excluded_accounts": "7. Excluded / Tax-Advantaged Accounts",
        }

        def _stage_for(item: dict[str, Any]) -> str:
            if item.get("reconciliation_status") == "excluded_wrapper":
                return "excluded_accounts"
            cat = str(item.get("category") or "")
            if cat in ("wage_regular", "wage_imputed"):
                return "gross"
            if cat == "employer_benefit_nontaxable":
                return "employer_benefit"
            if cat.startswith("pretax_"):
                return "pretax_deduction"
            if cat.startswith("taxable_wages_") or cat.startswith("w2_box1") or cat.startswith("w2_box3") or cat.startswith("w2_box5"):
                return "taxable_wages"
            if cat.startswith("withholding_") or cat in ("rsu_withholding_total", "foreign_tax_paid"):
                return "withholding_and_credits"
            if cat in ("rsu_income", "interest_income", "interest_taxable", "interest_us_treasury", "interest_tax_exempt", "dividend_ordinary", "dividend_qualified", "cap_gain_distrib", "cap_gain_dist", "cap_gain_short_term", "cap_gain_long_term", "other_income_misc"):
                return "equity_and_investments"
            return "excluded_accounts"

        grouped: dict[str, list[dict[str, Any]]] = {k: [] for k in stage_order}
        for item in items:
            doc = docs_by_id.get(str(item.get("document_id") or ""), {})
            stage = _stage_for(item)
            grouped[stage].append(
                {
                    "id": item["id"],
                    "document_id": item["document_id"],
                    "document_filename": doc.get("original_filename", ""),
                    "page_number": item.get("page_number"),
                    "category": item.get("category"),
                    "label": item.get("label"),
                    "amount_cents": int(item.get("amount_cents") or 0),
                    "owner": item.get("owner"),
                    "amount_scope": item.get("amount_scope"),
                    "taxable_fed": bool(item.get("taxable_fed")),
                    "taxable_ca": bool(item.get("taxable_ca")),
                    "taxable_ny": bool(item.get("taxable_ny")),
                    "taxable_fica": bool(item.get("taxable_fica")),
                    "parser_tier": item.get("parser_tier"),
                    "confidence_status": item.get("confidence_status"),
                    "reconciliation_status": item.get("reconciliation_status"),
                    "reconciliation_note": item.get("reconciliation_note"),
                    "explanation": item.get("explanation"),
                }
            )

        stages = []
        for key in sorted(stage_order, key=lambda k: stage_order[k]):
            rows = grouped[key]
            active_total = sum(
                r["amount_cents"]
                for r in rows
                if r["reconciliation_status"] == "active" and r["amount_scope"] != "informational"
            )
            stages.append(
                {
                    "stage_key": key,
                    "title": stage_titles[key],
                    "active_total_cents": active_total,
                    "items": rows,
                }
            )

        return {
            "tax_year": tax_year,
            "stages": stages,
            "reconciliation_warnings": ctx["recon"].warnings,
        }

    def get_line_item_provenance(self, item_id: int, *, masked: bool = True) -> dict[str, Any] | None:
        item = self.db.get_line_item(item_id)
        if item is None:
            return None
        doc = self.db.get_document(str(item["document_id"]))
        acct = self.db.get_account(int(item["account_id"])) if item.get("account_id") else None
        audit = self.db.list_line_item_audit(item_id)
        raw_line = str(item.get("raw_line") or "")
        safe_raw = mask_pii(raw_line) if masked else raw_line
        return {
            "line_item": {**item, "raw_line": safe_raw},
            "document": doc,
            "account": acct,
            "audit_trail": audit,
            "masked": masked,
        }

    def run_withholding_plan(self, payload: dict[str, Any]) -> dict[str, Any]:
        target_year = int(payload.get("target_year") or 2027)
        source_year = int(payload.get("source_year") or (target_year - 1))
        docs = self.db.list_documents(tax_year=source_year, include_archived=False)
        items = self.db.list_line_items(tax_year=source_year, active_docs_only=True)
        baselines = extract_empirical_baselines(docs, items)

        cfg_row = self.db.get_tax_config(target_year)
        tax_cfg = (
            dict(cfg_row["config_json"])
            if cfg_row and isinstance(cfg_row.get("config_json"), dict) and cfg_row["config_json"]
            else get_default_tax_config(target_year)
        )
        prior_year = self.db.get_prior_year_return(target_year - 1)
        grants = self.db.list_rsu_grants()
        vests = self.db.list_rsu_vests()

        scenario_price = payload.get("scenario_price_cents")
        fed_supp = Decimal(str(payload.get("rsu_fed_supp_rate") or "0.22"))
        ca_supp = Decimal(str(payload.get("rsu_ca_supp_rate") or "0.1023"))
        ny_supp = Decimal(str(payload.get("rsu_ny_supp_rate") or "0.1170"))

        rsu_proj = project_rsu_year(
            grants,
            vests,
            target_year,
            scenario_price_cents=int(scenario_price) if scenario_price is not None else None,
            fed_supp_rate=fed_supp,
            ca_supp_rate=ca_supp,
            ny_supp_rate=ny_supp,
        )

        detected_states_set: set[str] = set()
        for d in docs:
            dmeta = d.get("parse_metadata_json") or {}
            if isinstance(dmeta, dict):
                for st_raw in dmeta.get("detected_states") or []:
                    st_norm = normalize_state_code(st_raw)
                    if st_norm:
                        detected_states_set.add(st_norm)
        for item in items:
            if item.get("confidence_status") == "excluded" or str(item.get("reconciliation_status") or "").startswith("excluded"):
                continue
            cat = str(item.get("category") or "")
            if item.get("state_code"):
                st_norm = normalize_state_code(item.get("state_code"))
                if st_norm:
                    detected_states_set.add(st_norm)
            elif cat in (
                "withholding_ca", "taxable_wages_ca", "w2_box16_ca_wages", "withholding_casdi",
                "withholding_ny", "taxable_wages_ny", "w2_box16_ny_wages",
                "withholding_state", "taxable_wages_state", "w2_box16_state_wages",
            ):
                st_norm = normalize_state_code(item.get("jurisdiction"))
                if st_norm:
                    detected_states_set.add(st_norm)
        for g in grants:
            if int(g.get("ny_workdays") or 0) > 0 or float(g.get("ny_allocation_pct") or 0) > 0:
                detected_states_set.add("NY")
            st_allocs = g.get("state_allocations_json") or {}
            if isinstance(st_allocs, dict):
                for raw_st, pct in st_allocs.items():
                    if float(pct or 0) > 0:
                        st_norm = normalize_state_code(raw_st)
                        if st_norm:
                            detected_states_set.add(st_norm)

        household_settings = (
            self.db.get_household_settings()
            if callable(getattr(self.db, "get_household_settings", None))
            else dict(DEFAULT_HOUSEHOLD_SETTINGS)
        )
        state_resolution = resolve_active_states(
            detected_states=detected_states_set,
            state_settings=household_settings["state_settings"],
        )

        plan = plan_next_year_withholding(
            baselines,
            rsu_proj,
            {
                **payload,
                "target_year": target_year,
                "active_states": state_resolution["active_states"],
                "resident_state": state_resolution["effective_resident_state"],
                "custom_state_configs": household_settings["state_settings"]["custom_state_configs"],
            },
            tax_cfg,
            prior_year_return=prior_year,
        )
        return {
            **plan,
            "baselines": baselines,
            "rsu_projection": rsu_proj,
            "state_summary": state_resolution,
            "household_settings": household_settings,
        }
