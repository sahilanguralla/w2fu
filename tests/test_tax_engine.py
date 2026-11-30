from __future__ import annotations

import copy
from datetime import date
from decimal import Decimal
import json
import unittest

from src.tax_engine import TaxInput, compute_annual_taxes, compute_quarterly_plan
from src.tax_tables import get_default_tax_config, validate_tax_config


class TaxTablesTests(unittest.TestCase):
    def test_2025_official_constants(self) -> None:
        cfg = get_default_tax_config(2025)
        validate_tax_config(cfg)

        self.assertEqual(cfg["tax_year"], 2025)
        self.assertIsNone(cfg.get("derived_from_year"))
        self.assertEqual(cfg["fed_std_deduction_cents"], 3150000)
        self.assertEqual(cfg["oasdi_wage_base_cents"], 17610000)
        self.assertEqual(cfg["fed_niit_threshold_cents"], 25000000)
        self.assertEqual(cfg["fed_niit_rate"], "0.038")
        self.assertEqual(cfg["fed_addl_medicare_threshold_cents"], 25000000)
        self.assertEqual(cfg["fed_addl_medicare_rate"], "0.009")
        self.assertEqual(cfg["fed_quarterly_weights"], ["0.25", "0.25", "0.25", "0.25"])

        self.assertEqual(cfg["ca_std_deduction_cents"], 1141200)
        self.assertEqual(cfg["ca_personal_exemption_credit_cents"], 30600)
        self.assertEqual(cfg["ca_exemption_phaseout_agi_cents"], 50441100)
        self.assertEqual(cfg["ca_sdi_rate"], "0.012")
        self.assertEqual(cfg["ca_quarterly_weights"], ["0.30", "0.40", "0.00", "0.30"])
        self.assertEqual(cfg["ca_high_income_safe_harbor_agi_cents"], 100000000)

        self.assertEqual(cfg["ny_std_deduction_cents"], 1605000)
        self.assertEqual(cfg["ny_recapture_agi_threshold_cents"], 10765000)
        self.assertEqual(cfg["ny_brackets"][0][1], "0.040")
        self.assertEqual(cfg["ny_quarterly_weights"], ["0.25", "0.25", "0.25", "0.25"])

    def test_2026_official_constants_and_uncertain_metadata(self) -> None:
        cfg = get_default_tax_config(2026)
        validate_tax_config(cfg)

        self.assertEqual(cfg["tax_year"], 2026)
        self.assertIsNone(cfg.get("derived_from_year"))
        self.assertEqual(cfg["fed_std_deduction_cents"], 3220000)
        self.assertEqual(cfg["oasdi_wage_base_cents"], 18450000)
        self.assertEqual(cfg["ca_std_deduction_cents"], 1180000)
        self.assertEqual(cfg["ca_personal_exemption_credit_cents"], 31600)
        self.assertEqual(cfg["ca_exemption_phaseout_agi_cents"], 52156100)
        self.assertIn("ca_exemption_phaseout_agi_cents", cfg.get("uncertain_fields", []))
        self.assertEqual(cfg["ca_sdi_rate"], "0.013")
        self.assertEqual(cfg["ny_std_deduction_cents"], 1605000)
        self.assertEqual(cfg["ny_brackets"][0][1], "0.039")
        self.assertEqual(cfg["ny_brackets"][4][1], "0.059")

    def test_2027_derived_from_2026(self) -> None:
        cfg2026 = get_default_tax_config(2026)
        cfg2027 = get_default_tax_config(2027)
        validate_tax_config(cfg2027)

        self.assertEqual(cfg2027["tax_year"], 2027)
        self.assertEqual(cfg2027["derived_from_year"], 2026)
        self.assertEqual(cfg2027["fed_std_deduction_cents"], cfg2026["fed_std_deduction_cents"])
        self.assertEqual(cfg2027["ca_sdi_rate"], cfg2026["ca_sdi_rate"])

        with self.assertRaises(ValueError):
            get_default_tax_config(2024)

    def test_validate_tax_config_rejects_invalid_inputs(self) -> None:
        base = get_default_tax_config(2025)

        bad_neg = copy.deepcopy(base)
        bad_neg["fed_std_deduction_cents"] = -100
        with self.assertRaises(ValueError):
            validate_tax_config(bad_neg)

        bad_bool = copy.deepcopy(base)
        bad_bool["fed_std_deduction_cents"] = True  # type: ignore[assignment]
        with self.assertRaises(ValueError):
            validate_tax_config(bad_bool)

        bad_brackets = copy.deepcopy(base)
        bad_brackets["fed_ltcg_brackets"] = [(60005000, "0.00"), (9670000, "0.15"), (None, "0.20")]
        with self.assertRaises(ValueError):
            validate_tax_config(bad_brackets)

        bad_terminal = copy.deepcopy(base)
        bad_terminal["fed_ltcg_brackets"] = [(9670000, "0.00"), (60005000, "0.15")]
        with self.assertRaises(ValueError):
            validate_tax_config(bad_terminal)

        bad_rate = copy.deepcopy(base)
        bad_rate["fed_niit_rate"] = "1.25"
        with self.assertRaises(ValueError):
            validate_tax_config(bad_rate)

        bad_weights = copy.deepcopy(base)
        bad_weights["ca_quarterly_weights"] = ["0.30", "0.40", "0.00", "0.20"]
        with self.assertRaises(ValueError):
            validate_tax_config(bad_weights)


class AnnualTaxEngineTests(unittest.TestCase):
    def test_federal_ordinary_ltcg_stacking_ftc_niit_and_addl_medicare(self) -> None:
        cfg = get_default_tax_config(2025)
        inp = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=22000000,    # $220,000
            spouse_fed_wages_cents=10000000,  # $100,000 -> total Fed wages $320,000
            user_medicare_wages_cents=23000000,
            spouse_medicare_wages_cents=10500000,  # $335,000 Medicare wages
            ordinary_interest_cents=500000,   # $5,000
            us_treasury_interest_cents=300000,  # $3,000
            ordinary_dividends_cents=1200000,   # $12,000 total (10k qual, 2k non-qual)
            qualified_dividends_cents=1000000,  # $10,000
            short_term_cap_gain_cents=400000,   # $4,000
            long_term_cap_gain_cents=2000000,   # $20,000
            foreign_tax_credit_cents=150000,    # $1,500
        )
        res = compute_annual_taxes(inp, cfg)
        fed = res["federal"]

        # Fed AGI = 320,000 + 8,000 + 12,000 + 24,000 = 364,000
        self.assertEqual(fed["agi_cents"], 36400000)
        # Taxable = 364,000 - 31,500 = 332,500
        self.assertEqual(fed["taxable_income_cents"], 33250000)
        # Preferential = 10,000 (qual div) + 20,000 (ltcg) = 30,000
        self.assertEqual(fed["preferential_income_cents"], 3000000)
        # Ordinary taxable = 332,500 - 30,000 = 302,500
        self.assertEqual(fed["ordinary_taxable_income_cents"], 30250000)

        # Expected ordinary tax on $302,500 (2025):
        # 23,850 * 0.10 = 2,385.00
        # (96,950 - 23,850) * 0.12 = 73,100 * 0.12 = 8,772.00
        # (206,700 - 96,950) * 0.22 = 109,750 * 0.22 = 24,145.00
        # (302,500 - 206,700) * 0.24 = 95,800 * 0.24 = 22,992.00
        # Total = 58,294.00 = 5,829,400 cents
        self.assertEqual(fed["ordinary_tax_cents"], 5829400)

        # Preferential $30,000 stacked on $302,500 -> all in 15% bracket ($96,700..$600,050)
        # 30,000 * 0.15 = 4,500.00 = 450,000 cents
        self.assertEqual(fed["ltcg_tax_cents"], 450000)
        self.assertEqual(fed["regular_tax_before_credits_cents"], 6279400)
        self.assertEqual(fed["foreign_tax_credit_applied_cents"], 150000)
        self.assertEqual(fed["income_tax_after_credits_cents"], 6129400)

        # Addl Medicare: 0.9% * (335,000 - 250,000) = 0.009 * 85,000 = 765.00 = 76,500 cents
        self.assertEqual(fed["addl_medicare_tax_cents"], 76500)

        # NII = 8,000 interest + 12,000 div + 24,000 cap gain = 44,000
        # MAGI excess = 364,000 - 250,000 = 114,000
        # NIIT = 3.8% * min(44,000, 114,000) = 0.038 * 44,000 = 1,672.00 = 167,200 cents
        self.assertEqual(fed["niit_tax_cents"], 167200)
        self.assertEqual(fed["total_tax_cents"], 6129400 + 76500 + 167200)

    def test_federal_ltcg_zero_percent_boundary_and_cap_loss_limit(self) -> None:
        cfg = get_default_tax_config(2025)
        # Test 0% LTCG bracket boundary + $3,000 net capital loss carryforward
        inp = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=10000000,  # $100,000
            long_term_cap_gain_cents=200000,  # $2,000
            fed_cap_loss_carryforward_cents=1000000,  # $10,000 loss CF -> net -$8,000
        )
        res = compute_annual_taxes(inp, cfg)
        fed = res["federal"]
        # Net cap loss capped at -$3,000; remaining carryforward = $5,000
        self.assertEqual(fed["net_cap_gain_in_agi_cents"], -300000)
        self.assertEqual(fed["remaining_cap_loss_carryforward_cents"], 500000)
        self.assertEqual(fed["agi_cents"], 9700000)
        self.assertEqual(fed["preferential_income_cents"], 0)

        # Test 0%/15% LTCG split: $100k wages + $30k LTCG -> taxable = $98,500
        # Ordinary taxable = $68,500; LTCG = $30,000 (first $28,200 at 0% up to $96,700, last $1,800 at 15%)
        inp2 = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=10000000,
            long_term_cap_gain_cents=3000000,
        )
        res2 = compute_annual_taxes(inp2, cfg)
        self.assertEqual(res2["federal"]["ltcg_tax_cents"], 27000)  # $1,800 * 15% = $270

    def test_oasdi_cap_and_excess_oasdi_withholding(self) -> None:
        cfg = get_default_tax_config(2025)
        inp = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=20000000,
            spouse_fed_wages_cents=10000000,
            user_oasdi_wages_cents=21000000,    # Exceeds $176,100 cap (two jobs!)
            spouse_oasdi_wages_cents=10000000,  # Below cap
            oasdi_withheld_cents=round(21000000 * 0.062) + round(10000000 * 0.062),
        )
        res = compute_annual_taxes(inp, cfg)
        payroll = res["payroll"]
        expected_user_oasdi = round(17610000 * 0.062)
        expected_spouse_oasdi = round(10000000 * 0.062)
        self.assertEqual(payroll["user_oasdi_tax_cents"], expected_user_oasdi)
        self.assertEqual(payroll["spouse_oasdi_tax_cents"], expected_spouse_oasdi)
        self.assertGreater(payroll["excess_oasdi_withheld_cents"], 0)
        self.assertEqual(
            payroll["excess_oasdi_withheld_cents"],
            inp.oasdi_withheld_cents - (expected_user_oasdi + expected_spouse_oasdi),
        )
        self.assertEqual(res["federal"]["excess_oasdi_credit_cents"], payroll["excess_oasdi_withheld_cents"])

    def test_ny_it203_recapture_bands_and_apportionment(self) -> None:
        cfg = get_default_tax_config(2025)

        # Case 1: NY AGI == $107,650 (no recapture)
        inp_low = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=10765000,
            ny_sourced_wages_cents=10765000,
        )
        res_low = compute_annual_taxes(inp_low, cfg)
        self.assertEqual(res_low["new_york"]["recapture_tax_cents"], 0)

        # Case 2: NY AGI == $157,650 (100% of first-tier recapture -> flat 5.50% on taxable $141,600)
        inp_mid = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=15765000,
            ny_sourced_wages_cents=15765000,
        )
        res_mid = compute_annual_taxes(inp_mid, cfg)
        self.assertEqual(res_mid["new_york"]["base_taxable_income_cents"], 14160000)
        # 141,600 * 0.055 = 7,788.00
        self.assertEqual(res_mid["new_york"]["base_total_tax_cents"], 778800)
        self.assertGreater(res_mid["new_york"]["recapture_tax_cents"], 0)

        # Case 3: NY AGI == $400,000 (above $373,200 -> flat 6.85%), US Treasury exempt, 10% NY-sourced
        inp_high = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=39500000,
            us_treasury_interest_cents=1000000,  # $10,000 excluded from NY AGI -> NY AGI = $395,000? Wait: 395k + 10k = 405k Fed AGI, NY AGI = 395k
            ny_sourced_wages_cents=3950000,      # 10% of NY AGI
        )
        res_high = compute_annual_taxes(inp_high, cfg)
        ny = res_high["new_york"]
        self.assertEqual(ny["agi_cents"], 39500000)
        # Taxable = 395,000 - 16,050 = 378,950
        self.assertEqual(ny["base_taxable_income_cents"], 37895000)
        # Flat 6.85% on 378,950 = 25,958.075 -> 2,595,808 cents
        expected_base = int((Decimal("37895000") * Decimal("0.0685")).quantize(Decimal("1")))
        self.assertEqual(ny["base_total_tax_cents"], expected_base)
        # 10% NY apportionment
        self.assertEqual(ny["total_tax_cents"], round(expected_base * 0.10))

    def test_california_conformity_exemption_phaseout_ostc_mhst_and_casdi(self) -> None:
        cfg = get_default_tax_config(2025)
        inp = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=50000000,     # $500,000
            spouse_fed_wages_cents=55000000,   # $550,000 -> Fed wages $1,050,000
            ny_sourced_wages_cents=10000000,   # $100,000 NY-allocated RSU
            user_casdi_wages_cents=50000000,   # Primary CA covered
            spouse_casdi_wages_cents=0,        # State unit UNIT-102 CASDI-exempt!
            us_treasury_interest_cents=500000, # $5,000 CA-exempt
            long_term_cap_gain_cents=2000000,  # $20,000
            fed_cap_loss_carryforward_cents=0,
            ca_cap_loss_carryforward_cents=500000,  # $5,000 CA-only carryforward
            hsa_fed_exempt_contrib_cents=830000,    # $8,300 CA add-back
            hsa_earnings_cents=120000,              # $1,200 CA add-back
            ca_commuter_addback_cents=150000,       # $1,500 CA add-back
        )
        res = compute_annual_taxes(inp, cfg)
        ca = res["california"]
        ny = res["new_york"]

        # Fed AGI = 1,050,000 + 5,000 + 20,000 = 1,075,000
        self.assertEqual(res["federal"]["agi_cents"], 107500000)

        # CA AGI = 1,075,000 - 5,000 (Treas) + 8,300 + 1,200 (HSA) + 1,500 (commuter) - 5,000 (CA CF) = 1,076,000
        self.assertEqual(ca["agi_cents"], 107600000)

        # Fed AGI > $504,411 by ~$570,589 -> >27 steps * $12 > $306 -> exemption credit phased out to $0
        self.assertEqual(ca["personal_exemption_credit_cents"], 0)

        # CA taxable = 1,076,000 - 11,412 = 1,064,588 > $1,000,000 -> MHST = 1% * 64,588 = $645.88
        self.assertEqual(ca["taxable_income_cents"], 106458800)
        self.assertEqual(ca["mental_health_tax_cents"], 64588)

        # OSTC = min(ny_total_tax, ca_tax_before_ostc * 100,000 / 1,076,000)
        self.assertEqual(ca["double_taxed_income_cents"], 10000000)
        self.assertGreater(ca["ostc_cents"], 0)
        self.assertLessEqual(ca["ostc_cents"], ny["total_tax_cents"])
        self.assertEqual(ca["total_tax_cents"], ca["tax_before_ostc_cents"] - ca["ostc_cents"])

        # CASDI only on user's $500,000 * 1.2% = $6,000 (spouse unit exempt)
        self.assertEqual(ca["casdi_tax_cents"], 600000)

    def test_california_partial_exemption_phaseout(self) -> None:
        cfg = get_default_tax_config(2025)
        # Fed AGI = $504,411 + $2,501 = $506,912 -> 2 steps -> -$24 -> $306 - $24 = $282
        inp = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=50691200,
        )
        res = compute_annual_taxes(inp, cfg)
        self.assertEqual(res["california"]["personal_exemption_credit_cents"], 28200)

    def test_2026_tables_produce_different_taxes_than_2025(self) -> None:
        inp25 = TaxInput(
            tax_year=2025,
            user_fed_wages_cents=25000000,
            user_casdi_wages_cents=25000000,
            ny_sourced_wages_cents=5000000,
        )
        inp26 = TaxInput(
            tax_year=2026,
            user_fed_wages_cents=25000000,
            user_casdi_wages_cents=25000000,
            ny_sourced_wages_cents=5000000,
        )
        res25 = compute_annual_taxes(inp25, get_default_tax_config(2025))
        res26 = compute_annual_taxes(inp26, get_default_tax_config(2026))
        self.assertLess(res26["federal"]["total_tax_cents"], res25["federal"]["total_tax_cents"])
        self.assertLess(res26["new_york"]["total_tax_cents"], res25["new_york"]["total_tax_cents"])
        self.assertGreater(res26["california"]["casdi_tax_cents"], res25["california"]["casdi_tax_cents"])


class QuarterlyPlanTests(unittest.TestCase):
    def test_safe_harbor_prior_year_110_vs_90_and_ca_30_40_0_30(self) -> None:
        cfg = get_default_tax_config(2026)
        inp = TaxInput(
            tax_year=2026,
            user_fed_wages_cents=40000000,
            ny_sourced_wages_cents=5000000,
            fed_withheld_cents=4000000,   # $40,000 ($10k/qtr)
            ca_withheld_cents=1200000,    # $12,000 ($3k/qtr)
            ny_withheld_cents=200000,     # $2,000 ($500/qtr)
        )
        annual = compute_annual_taxes(inp, cfg)
        prior_year = {
            "tax_year": 2025,
            "confirmed": True,
            "fed_agi_cents": 20000000,     # > $150k -> 110%
            "fed_total_tax_cents": 4000000,  # 110% = $44,000 (< 90% of current)
            "ca_agi_cents": 20000000,
            "ca_total_tax_cents": 1500000,   # 110% = $16,500
            "ny_agi_cents": 20000000,
            "ny_total_tax_cents": 250000,    # 110% = $2,750
        }
        direct_payments = [
            {"jurisdiction": "federal", "payment_date": "2026-04-14", "amount_cents": 100000},  # Q1
            {"jurisdiction": "california", "payment_date": date(2026, 6, 15), "amount_cents": 250000},  # Q2
        ]
        plan = compute_quarterly_plan(
            annual,
            prior_year,
            direct_payments,
            cfg,
            as_of_date=date(2026, 7, 1),  # After Q1 & Q2, before Q3 & Q4
        )
        self.assertFalse(plan["prior_year_missing"])
        self.assertFalse(plan["ca_high_income_rule_applied"])

        fed_sh = plan["jurisdictions"]["federal"]["safe_harbor"]
        self.assertEqual(fed_sh["annual_target_cents"], 4400000)
        self.assertEqual(fed_sh["next_unpaid_quarter"], 3)
        self.assertEqual(fed_sh["remaining_quarters"], [3, 4])
        # Q1-Q3 required cum = 33,000; Q1-Q3 wh = 30,000 + Q1 direct 1,000 = 31,000 -> catchup = 2,000
        self.assertEqual(fed_sh["cumulative_catchup_cents"], 200000)
        # Total annual remaining = 44,000 - 40,000 - 1,000 = 3,000 across Q3 & Q4 = 1,500 each
        self.assertEqual(fed_sh["even_remaining_split_cents"], 150000)

        ca_sh = plan["jurisdictions"]["california"]["safe_harbor"]
        self.assertEqual(ca_sh["annual_target_cents"], 1650000)
        ca_qs = ca_sh["quarters"]
        self.assertEqual([q["weight"] for q in ca_qs], ["0.30", "0.40", "0.00", "0.30"])
        self.assertEqual(ca_qs[2]["period_required_cents"], 0)
        self.assertEqual(ca_qs[1]["direct_payments_period_cents"], 250000)

    def test_missing_or_unconfirmed_prior_year_defaults_to_90_percent(self) -> None:
        cfg = get_default_tax_config(2026)
        annual = compute_annual_taxes(TaxInput(tax_year=2026, user_fed_wages_cents=30000000), cfg)

        plan_none = compute_quarterly_plan(annual, None, [], cfg, as_of_date=date(2026, 3, 1))
        self.assertTrue(plan_none["prior_year_missing"])
        fed_sh = plan_none["jurisdictions"]["federal"]["safe_harbor"]
        self.assertEqual(
            fed_sh["annual_target_cents"],
            round(annual["federal"]["total_tax_cents"] * 0.90),
        )

        plan_unconfirmed = compute_quarterly_plan(
            annual,
            {"tax_year": 2025, "confirmed": False, "fed_agi_cents": 10000000, "fed_total_tax_cents": 1000000},
            [],
            cfg,
            as_of_date=date(2026, 3, 1),
        )
        self.assertTrue(plan_unconfirmed["prior_year_missing"])

    def test_california_1m_high_income_safe_harbor_override(self) -> None:
        cfg = get_default_tax_config(2026)
        annual = compute_annual_taxes(
            TaxInput(tax_year=2026, user_fed_wages_cents=110000000),  # $1.1M -> CA AGI >= $1M
            cfg,
        )
        prior_year = {
            "tax_year": 2025,
            "confirmed": True,
            "fed_agi_cents": 20000000,
            "fed_total_tax_cents": 3000000,
            "ca_agi_cents": 20000000,
            "ca_total_tax_cents": 1000000,  # 110% would be $11,000, much less than 90% of $1.1M tax!
            "ny_agi_cents": 0,
            "ny_total_tax_cents": 0,
        }
        plan = compute_quarterly_plan(annual, prior_year, [], cfg, as_of_date=date(2026, 4, 1))
        self.assertTrue(plan["ca_high_income_rule_applied"])
        ca_sh = plan["jurisdictions"]["california"]["safe_harbor"]
        self.assertEqual(ca_sh["rule_used"], "ca_1m_90pct_current")
        self.assertEqual(
            ca_sh["annual_target_cents"],
            round(annual["california"]["total_tax_cents"] * 0.90),
        )

    def test_schedule_ai_annualized_installment_with_q4_rsu_spike(self) -> None:
        cfg = get_default_tax_config(2026)
        # $200k steady salary ($50k/qtr: 16,667/mo) + $400k RSU vest in Nov (Q4)
        dated_events = [
            {"event_date": "2026-03-15", "category": "wages", "amount_cents": 5000000},
            {"event_date": "2026-05-15", "category": "wages", "amount_cents": 3333333},
            {"event_date": "2026-08-15", "category": "wages", "amount_cents": 5000000},
            {"event_date": "2026-11-15", "category": "wages", "amount_cents": 6666667},
            {"event_date": "2026-11-15", "category": "rsu_income", "amount_cents": 40000000},
        ]
        annual = compute_annual_taxes(
            TaxInput(
                tax_year=2026,
                user_fed_wages_cents=60000000,
                user_medicare_wages_cents=60000000,
            ),
            cfg,
        )
        plan = compute_quarterly_plan(
            annual,
            None,
            [],
            cfg,
            as_of_date=date(2026, 4, 1),
            schedule_ai=True,
            dated_events=dated_events,
        )
        self.assertTrue(plan["schedule_ai_enabled"])
        fed_ai = plan["jurisdictions"]["federal"]["schedule_ai"]
        self.assertTrue(fed_ai["has_dated_events"])
        q1_ai, q2_ai, q3_ai, q4_ai = fed_ai["quarters"]

        self.assertEqual(q1_ai["annualization_factor"], "4")
        self.assertEqual(q2_ai["annualization_factor"], "2.4")
        self.assertEqual(q3_ai["annualization_factor"], "1.5")
        self.assertEqual(q4_ai["annualization_factor"], "1.0")

        # Q1 annualized AGI = $50k * 4 = $200k, much lower than Q4 $600k
        self.assertEqual(q1_ai["annualized_agi_cents"], 20000000)
        self.assertEqual(q4_ai["annualized_agi_cents"], 60000000)

        fed_sh_q1 = plan["jurisdictions"]["federal"]["safe_harbor"]["quarters"][0]["required_cumulative_cents"]
        self.assertLess(q1_ai["annualized_cumulative_cents"], fed_sh_q1)

    def test_json_roundtrip_config_and_100pct_prior_year_and_post_q4_date(self) -> None:
        cfg = json.loads(json.dumps(get_default_tax_config(2025)))
        validate_tax_config(cfg)

        annual = compute_annual_taxes(
            TaxInput(tax_year=2025, user_fed_wages_cents=25000000, fed_withheld_cents=1000000),
            cfg,
        )
        prior_year = {
            "tax_year": 2024,
            "confirmed": True,
            "fed_agi_cents": 14000000,     # <= $150k -> 100% rule!
            "fed_total_tax_cents": 1800000,
            "ca_agi_cents": 14000000,
            "ca_total_tax_cents": 500000,
            "ny_agi_cents": 0,
            "ny_total_tax_cents": 0,
        }
        plan = compute_quarterly_plan(
            annual,
            prior_year,
            [],
            cfg,
            as_of_date=date(2026, 2, 1),  # After Jan 15 Q4 deadline
        )
        fed_sh = plan["jurisdictions"]["federal"]["safe_harbor"]
        self.assertEqual(fed_sh["rule_used"], "100pct_prior")
        self.assertEqual(fed_sh["annual_target_cents"], 1800000)
        self.assertEqual(fed_sh["remaining_quarters"], [])
        self.assertIsNone(fed_sh["next_unpaid_quarter"])
        self.assertEqual(fed_sh["even_remaining_split_cents"], 0)
        self.assertEqual(fed_sh["annual_remaining_shortfall_cents"], 800000)


if __name__ == "__main__":
    unittest.main()
