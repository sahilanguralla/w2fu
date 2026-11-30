from __future__ import annotations

from datetime import date
from decimal import Decimal
import unittest

from src.rsu_schedule import compute_grant_allocation, project_rsu_year
from src.tax_tables import get_default_tax_config
from src.withholding_planner import extract_empirical_baselines, plan_next_year_withholding


class RsuScheduleTests(unittest.TestCase):
    def test_compute_grant_allocation_workdays_and_percentages(self) -> None:
        ca_pct, ny_pct = compute_grant_allocation({"ny_workdays": 60, "total_workdays": 240})
        self.assertEqual(ca_pct, Decimal("75.0000"))
        self.assertEqual(ny_pct, Decimal("25.0000"))

        ca_pct2, ny_pct2 = compute_grant_allocation({"ny_workdays": 1, "total_workdays": 3})
        self.assertEqual(ny_pct2, Decimal("33.3333"))
        self.assertEqual(ca_pct2, Decimal("66.6667"))
        self.assertEqual(ca_pct2 + ny_pct2, Decimal("100.0000"))

        ca_pct3, ny_pct3 = compute_grant_allocation(
            {"ny_allocation_pct": "12.5000", "ca_allocation_pct": "87.5000"}
        )
        self.assertEqual(ca_pct3, Decimal("87.5000"))
        self.assertEqual(ny_pct3, Decimal("12.5000"))

        # Validation errors
        with self.assertRaises(ValueError):
            compute_grant_allocation({"ny_workdays": 250, "total_workdays": 240})
        with self.assertRaises(ValueError):
            compute_grant_allocation({"ny_workdays": -1, "total_workdays": 240})
        with self.assertRaises(ValueError):
            compute_grant_allocation({"ny_workdays": 0, "total_workdays": 0})
        with self.assertRaises(ValueError):
            compute_grant_allocation({"ny_workdays": True, "total_workdays": 100})
        with self.assertRaises(ValueError):
            compute_grant_allocation({"ny_allocation_pct": "105", "ca_allocation_pct": "0"})
        with self.assertRaises(ValueError):
            compute_grant_allocation({"ny_allocation_pct": "60", "ca_allocation_pct": "50"})

    def test_project_rsu_year_mixed_vested_projected_and_scenario_override(self) -> None:
        grants = [
            {
                "id": 1,
                "grant_label": "2024-NH-RSU",
                "ticker": "ACME",
                "owner": "user",
                "assumed_share_price_cents": 8000,  # $80.00
                "ny_workdays": 60,
                "total_workdays": 240,  # 25% NY, 75% CA
            },
            {
                "id": 2,
                "grant_label": "2025-REF-RSU",
                "ticker": "ACME",
                "owner": "user",
                "assumed_share_price_cents": 8000,
                "ny_allocation_pct": Decimal("0"),
                "ca_allocation_pct": Decimal("100"),
            },
        ]
        vests = [
            # Prior year ignored
            {
                "id": 10,
                "grant_id": 1,
                "vest_date": date(2025, 11, 16),
                "shares": Decimal("100.0000"),
                "status": "vested",
                "actual_gross_cents": 700000,
                "total_taxes_cents": 250000,
            },
            # Vested in 2026 with actual_gross_cents and actual total_taxes_cents
            {
                "id": 11,
                "grant_id": 1,
                "vest_date": "2026-03-16",
                "shares": "100.0000",
                "status": "vested",
                "actual_gross_cents": 800000,  # $8,000 -> $2,000 NY, $6,000 CA
                "total_taxes_cents": 320000,    # $3,200 actual
            },
            # Vested in 2026 without actual_gross_cents (uses shares * actual_fmv_cents) and without total_taxes_cents (estimates)
            {
                "id": 12,
                "grant_id": 2,
                "vest_date": date(2026, 6, 16),
                "shares": Decimal("50.0000"),
                "status": "vested",
                "actual_fmv_cents": 9000,  # $90 -> $4,500 gross (100% CA)
                "total_taxes_cents": None,
            },
            # Projected in 2026
            {
                "id": 13,
                "grant_id": 1,
                "vest_date": date(2026, 9, 16),
                "shares": Decimal("200.0000"),
                "status": "projected",
            },
            {
                "id": 14,
                "grant_id": 2,
                "vest_date": date(2026, 12, 16),
                "shares": Decimal("100.0000"),
                "status": "projected",
            },
        ]

        res = project_rsu_year(grants, vests, 2026)
        self.assertEqual(res["tax_year"], 2026)
        self.assertEqual(res["vested_gross_cents"], 1250000)      # $8,000 + $4,500
        self.assertEqual(res["projected_gross_cents"], 2400000)   # (200 + 100) * $80 = $24,000
        self.assertEqual(res["total_gross_cents"], 3650000)       # $36,500

        # NY: 25% of $8,000 ($2,000) + 25% of $16,000 ($4,000) = $6,000
        self.assertEqual(res["ny_sourced_cents"], 600000)
        self.assertEqual(res["ca_sourced_cents"], 3050000)
        self.assertEqual(res["actual_total_taxes_cents"], 320000)

        # Estimated/projected WH applies to vest 12 ($4,500, 100% CA), vest 13 ($16,000, 75% CA / 25% NY), vest 14 ($8,000, 100% CA)
        # Total gross subject to estimated WH = $28,500 -> fed @ 22% = $6,270 (627000)
        # CA-sourced subject to estimated WH = $4,500 + $12,000 + $8,000 = $24,500 -> @ 10.23% = 250635
        # NY-sourced subject to estimated WH = $4,000 -> @ 11.70% = 46800
        self.assertEqual(res["projected_fed_wh_cents"], 627000)
        self.assertEqual(res["projected_ca_wh_cents"], 250635)
        self.assertEqual(res["projected_ny_wh_cents"], 46800)
        self.assertEqual(res["total_projected_wh_cents"], 627000 + 250635 + 46800)
        self.assertEqual(len(res["vest_events"]), 4)

        # Scenario price override ($100/sh) only changes projected vests, not vested vests
        res_100 = project_rsu_year(
            grants,
            vests,
            2026,
            scenario_price_cents=10000,
            fed_supp_rate=Decimal("0.37"),
        )
        self.assertEqual(res_100["vested_gross_cents"], 1250000)
        self.assertEqual(res_100["projected_gross_cents"], 3000000)
        self.assertEqual(res_100["total_gross_cents"], 4250000)
        self.assertEqual(res_100["projected_fed_wh_cents"], round((450000 + 3000000) * 0.37))


class EmpiricalBaselinesTests(unittest.TestCase):
    def test_extract_empirical_baselines_user_and_spouse(self) -> None:
        documents = [
            # Archived doc should be ignored
            {
                "id": "doc-workday-archived",
                "status": "archived_missing_in_nextcloud",
                "doc_category": "payslip",
                "doc_owner": "user",
                "institution": "Acme Corp",
                "tax_year": 2026,
                "parse_metadata_json": {"regular_salary_cents": 9999999},
            },
            # Older Workday payslip
            {
                "id": "doc-workday-old",
                "status": "active",
                "doc_category": "payslip",
                "doc_owner": "user",
                "institution": "Acme Corp",
                "tax_year": 2026,
                "parse_metadata_json": {"pay_frequency": "semi_monthly", "regular_salary_cents": 800000},
            },
            # Latest Workday payslip (2 pages; page 2 is newer)
            {
                "id": "doc-workday-new",
                "status": "active",
                "doc_category": "payslip",
                "doc_owner": "user",
                "institution": "Acme Corp",
                "tax_year": 2026,
                "parse_metadata_json": {
                    "pay_frequency": "semi_monthly",
                    "regular_salary_cents": 850000,
                    "regular_fed_withholding_cents": 140000,
                    "regular_ca_withholding_cents": 60000,
                    "withholding_elections": {"federal": "MFJ", "ca": "M1"},
                },
            },
            # Older CEC payslip (unit UNIT-101 WITH CASDI)
            {
                "id": "doc-cec-jan",
                "status": "active",
                "doc_category": "payslip",
                "doc_owner": "spouse",
                "institution": "Cal Employee Connect",
                "tax_year": 2026,
                "parse_metadata_json": {
                    "pay_period_label": "01/26",
                    "agency_unit": "UNIT-101",
                    "casdi_present": True,
                },
            },
            # Latest CEC payslip (unit UNIT-102 WITHOUT CASDI, COBEN CASH, FED TAX ADJ)
            {
                "id": "doc-cec-sep",
                "status": "active",
                "doc_category": "payslip",
                "doc_owner": "spouse",
                "institution": "Cal Employee Connect",
                "tax_year": 2026,
                "parse_metadata_json": {
                    "pay_period_label": "09/26",
                    "agency_unit": "UNIT-102",
                    "casdi_present": False,
                },
            },
        ]

        line_items = [
            # Older Workday period items (should lose to 2026-09-30)
            {
                "id": 1,
                "document_id": "doc-workday-old",
                "owner": "user",
                "category": "wage_regular",
                "label": "Salary Pay",
                "amount_cents": 800000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 2, 15),
                "reconciliation_status": "superseded_by_newer_ytd",
            },
            # Latest Workday period items (note reconciliation marks period items superseded_by_newer_ytd!)
            {
                "id": 2,
                "document_id": "doc-workday-new",
                "owner": "user",
                "page_number": 2,
                "category": "wage_regular",
                "label": "Salary Pay",
                "amount_cents": 850000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
                "reconciliation_status": "superseded_by_newer_ytd",
            },
            {
                "id": 3,
                "document_id": "doc-workday-new",
                "owner": "user",
                "page_number": 2,
                "category": "wage_regular",
                "label": "Wellbeing Reimbursement",
                "amount_cents": 15000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "reconciliation_status": "superseded_by_newer_ytd",
            },
            {
                "id": 4,
                "document_id": "doc-workday-new",
                "owner": "user",
                "page_number": 2,
                "category": "withholding_fed",
                "label": "Federal Withholding",
                "amount_cents": 140000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "reconciliation_status": "superseded_by_newer_ytd",
            },
            {
                "id": 5,
                "document_id": "doc-workday-new",
                "owner": "user",
                "page_number": 2,
                "category": "withholding_ca",
                "label": "Work - CA",
                "amount_cents": 60000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "reconciliation_status": "superseded_by_newer_ytd",
            },
            {
                "id": 6,
                "document_id": "doc-workday-new",
                "owner": "user",
                "page_number": 2,
                "category": "pretax_401k",
                "label": "401(k)",
                "amount_cents": 95000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "reconciliation_status": "superseded_by_newer_ytd",
            },
            {
                "id": 7,
                "document_id": "doc-workday-new",
                "owner": "user",
                "page_number": 2,
                "category": "pretax_sec125",
                "label": "Medical Pre-Tax",
                "amount_cents": 17500,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "reconciliation_status": "superseded_by_newer_ytd",
            },
            {
                "id": 8,
                "document_id": "doc-workday-new",
                "owner": "user",
                "page_number": 2,
                "category": "pretax_hsa",
                "label": "HSA",
                "amount_cents": 20000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "reconciliation_status": "superseded_by_newer_ytd",
            },
            # YTD row should NOT be summed into per-paycheck baseline
            {
                "id": 9,
                "document_id": "doc-workday-new",
                "owner": "user",
                "page_number": 2,
                "category": "withholding_fed",
                "label": "Federal Withholding",
                "amount_cents": 2500000,
                "amount_scope": "ytd",
                "pay_period_end": date(2026, 9, 30),
                "reconciliation_status": "active",
            },
            # Spouse Jan (with CASDI)
            {
                "id": 20,
                "document_id": "doc-cec-jan",
                "owner": "spouse",
                "category": "wage_regular",
                "label": "REGULAR",
                "amount_cents": 920000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 1, 31),
                "statement_date": date(2026, 1, 30),
            },
            {
                "id": 21,
                "document_id": "doc-cec-jan",
                "owner": "spouse",
                "category": "withholding_casdi",
                "label": "CASDI",
                "amount_cents": 11000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 1, 31),
                "statement_date": date(2026, 1, 30),
            },
            # Spouse Sep (latest, unit UNIT-102, no CASDI)
            {
                "id": 30,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "wage_regular",
                "label": "REGULAR",
                "amount_cents": 970000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 31,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "wage_regular",
                "label": "COBEN CASH",
                "amount_cents": 15000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 32,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "wage_regular",
                "label": "OVERTIME",
                "amount_cents": 50000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 33,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "withholding_fed",
                "label": "FEDERAL TAX",
                "amount_cents": 150000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 34,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "withholding_fed_extra",
                "label": "FED TAX ADJ",
                "amount_cents": 40000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 35,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "withholding_ca",
                "label": "STATE TAX",
                "amount_cents": 65000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 36,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "pretax_401k",
                "label": "*RETIREMENT",
                "amount_cents": 75000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 37,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "pretax_commuter",
                "label": "*PARKING",
                "amount_cents": 6000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 38,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "pretax_sec125",
                "label": "*VISION-VSP",
                "amount_cents": 1000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
            {
                "id": 39,
                "document_id": "doc-cec-sep",
                "owner": "spouse",
                "category": "pretax_sec125",
                "label": "*BENEFITAMT",
                "amount_cents": -1000,
                "amount_scope": "period",
                "pay_period_end": date(2026, 9, 30),
                "statement_date": date(2026, 9, 30),
            },
        ]

        baselines = extract_empirical_baselines(documents, line_items)
        u = baselines["user"]
        self.assertTrue(u["found"])
        self.assertEqual(u["pay_periods_per_year"], 24)
        self.assertEqual(u["regular_salary_cents"], 850000)
        self.assertEqual(u["annual_salary_cents"], 850000 * 24)
        self.assertEqual(u["withholding_fed_cents"], 140000)
        self.assertEqual(u["withholding_ca_cents"], 60000)
        self.assertEqual(u["pretax_401k_cents"], 95000)
        self.assertEqual(u["pretax_sec125_cents"], 17500)
        self.assertEqual(u["pretax_hsa_cents"], 20000)

        s = baselines["spouse"]
        self.assertTrue(s["found"])
        self.assertEqual(s["pay_periods_per_year"], 12)
        self.assertEqual(s["regular_salary_cents"], 970000 + 15000)  # excludes OVERTIME
        self.assertEqual(s["withholding_fed_cents"], 150000)  # separated from FED TAX ADJ
        self.assertEqual(s["withholding_fed_extra_cents"], 40000)
        self.assertEqual(s["withholding_ca_cents"], 65000)
        self.assertEqual(s["pretax_401k_cents"], 75000)
        self.assertEqual(s["pretax_commuter_cents"], 6000)
        self.assertEqual(s["pretax_sec125_cents"], 0)  # 1000 + (-1000)
        self.assertFalse(s["casdi_covered"])
        self.assertEqual(s["agency_unit"], "UNIT-102")

    def test_extract_empirical_baselines_metadata_fallback_and_casdi_true(self) -> None:
        documents = [
            {
                "id": "doc-workday-meta",
                "status": "active",
                "doc_category": "payslip",
                "doc_owner": "user",
                "institution": "Acme Corp",
                "tax_year": 2026,
                "parse_metadata_json": {
                    "regular_salary_cents": 900000,
                    "regular_fed_withholding_cents": 150000,
                    "regular_ca_withholding_cents": 65000,
                },
            },
            {
                "id": "doc-cec-275625",
                "status": "active",
                "doc_category": "payslip",
                "doc_owner": "spouse",
                "institution": "Cal Employee Connect",
                "tax_year": 2026,
                "parse_metadata_json": {
                    "pay_period_label": "01/26",
                    "agency_unit": "UNIT-101",
                    "casdi_present": True,
                },
            },
        ]
        line_items = [
            {
                "id": 100,
                "document_id": "doc-cec-275625",
                "owner": "spouse",
                "category": "wage_regular",
                "label": "REGULAR",
                "amount_cents": 1200000,
                "amount_scope": "period",
            },
            {
                "id": 101,
                "document_id": "doc-cec-275625",
                "owner": "spouse",
                "category": "withholding_casdi",
                "label": "CASDI",
                "amount_cents": 15600,
                "amount_scope": "period",
            },
        ]
        baselines = extract_empirical_baselines(documents, line_items)
        self.assertEqual(baselines["user"]["regular_salary_cents"], 900000)
        self.assertEqual(baselines["user"]["withholding_fed_cents"], 150000)
        self.assertEqual(baselines["user"]["withholding_ca_cents"], 65000)
        self.assertTrue(baselines["spouse"]["casdi_covered"])


class WithholdingPlannerTests(unittest.TestCase):
    def _sample_baselines(self, *, casdi_covered: bool = False) -> dict:
        return {
            "user": {
                "found": True,
                "pay_periods_per_year": 24,
                "regular_salary_cents": 850000,          # $204,000/yr
                "annual_salary_cents": 850000 * 24,
                "withholding_fed_cents": 135000,         # $32,400/yr
                "withholding_fed_extra_cents": 0,
                "withholding_ca_cents": 57500,           # $13,800/yr
                "pretax_401k_cents": 95000,              # $22,800/yr
                "pretax_sec125_cents": 17500,            # $4,200/yr
                "pretax_hsa_cents": 20000,               # $4,800/yr
                "pretax_commuter_cents": 0,
            },
            "spouse": {
                "found": True,
                "pay_periods_per_year": 12,
                "regular_salary_cents": 1400000,         # $168,000/yr
                "annual_salary_cents": 1400000 * 12,
                "withholding_fed_cents": 150000,         # $18,000/yr
                "withholding_fed_extra_cents": 100000,   # $12,000/yr existing FED TAX ADJ
                "withholding_ca_cents": 65000,           # $7,800/yr
                "pretax_401k_cents": 115000,             # $13,800/yr
                "pretax_commuter_cents": 6000,           # $720/yr
                "pretax_sec125_cents": 0,
                "pretax_hsa_cents": 0,
                "casdi_covered": casdi_covered,
            },
        }

    def test_plan_next_year_rsu_supp_rates_scaling_ca_1m_rule_and_splits(self) -> None:
        cfg_2027 = get_default_tax_config(2027)
        baselines = self._sample_baselines(casdi_covered=False)

        grants = [
            {
                "id": 1,
                "grant_label": "2025-RSU",
                "ticker": "ACME",
                "owner": "user",
                "assumed_share_price_cents": 10000,  # $100
                "ny_workdays": 40,
                "total_workdays": 200,  # 20% NY, 80% CA
            }
        ]
        vests = [
            {
                "id": 1,
                "grant_id": 1,
                "vest_date": date(2027, 3, 16),
                "shares": Decimal("7000.0000"),  # $700,000 RSU -> pushes CA AGI >= $1,000,000!
                "status": "projected",
            }
        ]
        rsu_proj = project_rsu_year(grants, vests, 2027)

        prior_year = {
            "tax_year": 2026,
            "confirmed": True,
            "fed_agi_cents": 40000000,     # > $150k -> 110% Federal safe harbor
            "fed_total_tax_cents": 8000000,
            "ca_agi_cents": 40000000,
            "ca_total_tax_cents": 3000000,  # Would be $33k @ 110%, overridden by CA $1M rule!
            "ny_agi_cents": 0,
            "ny_total_tax_cents": 0,
        }

        assumptions_22 = {
            "target_year": 2027,
            "user_annual_salary_cents": round(850000 * 24 * 1.10),  # 10% raise -> scales WH 1.10x
            "spouse_annual_salary_cents": 1400000 * 12,
            "expected_interest_cents": 500000,
            "expected_us_treasury_interest_cents": 400000,
            "expected_ordinary_div_cents": 1000000,
            "expected_qualified_div_cents": 800000,
            "expected_lt_cap_gain_cents": 2000000,
            "rsu_fed_supp_rate": "0.22",
            "rsu_ca_supp_rate": "0.1023",
            "rsu_ny_supp_rate": "0.1170",
            "user_extra_fed_per_check_cents": 0,
            "spouse_extra_fed_per_check_cents": 0,
            "split_user_share_pct": 50,
        }

        plan_22 = plan_next_year_withholding(baselines, rsu_proj, assumptions_22, cfg_2027, prior_year)
        self.assertEqual(plan_22["target_year"], 2027)
        self.assertTrue(plan_22["ca_high_income_rule_applied"])

        # Empirical scaling check:
        # User fed WH scaled 1.10x: 32,400 * 1.10 = 35,640 (3564000)
        # Spouse fed base WH: 18,000 (1800000)
        # RSU fed WH @ 22% on $700k = 154,000 (15400000)
        # Total projected fed WH = 3,564,000 + 1,800,000 + 15,400,000 = 20,764,000
        self.assertEqual(plan_22["projected_withholding"]["federal"]["total_cents"], 20764000)

        # CA $1M rule forces CA Safe Harbor to 90% of projected CA tax (ignoring $33k 110% prior year)
        ca_sh = plan_22["targets"]["safe_harbor"]["california"]
        self.assertEqual(ca_sh["rule_used"], "ca_1m_90pct_current")
        self.assertEqual(
            ca_sh["target_cents"],
            round(plan_22["annual_taxes"]["california"]["total_tax_cents"] * 0.90),
        )

        # CA non-conformity addbacks (HSA 4,800 + commuter 720 = 5,520) included in CA AGI
        self.assertEqual(plan_22["annual_taxes"]["california"]["hsa_addback_cents"], 480000)
        self.assertEqual(plan_22["annual_taxes"]["california"]["ca_commuter_addback_cents"], 72000)

        # Spouse casdi_covered=False -> spouse_casdi_tax_cents == 0
        self.assertEqual(plan_22["annual_taxes"]["payroll"]["spouse_casdi_tax_cents"], 0)

        # NY gap exists if 11.70% NY supp WH != NY IT-203 tax
        ny_zero = plan_22["targets"]["zero_april_balance"]["new_york"]
        self.assertIn("gap_cents", ny_zero)
        self.assertIn("overwithheld_cents", ny_zero)

        # W-4 Step 4(c) split across User (24) and Spouse (12) for $0 April balance
        fed_zero_22 = plan_22["targets"]["zero_april_balance"]["federal"]
        self.assertGreater(fed_zero_22["gap_cents"], 0)
        self.assertEqual(
            fed_zero_22["user_annual_extra_cents"] + fed_zero_22["spouse_annual_extra_cents"],
            fed_zero_22["gap_cents"],
        )
        self.assertAlmostEqual(
            fed_zero_22["user_w4_step4c_per_check_cents"] * 24
            + fed_zero_22["spouse_w4_step4c_per_check_cents"] * 12,
            fed_zero_22["gap_cents"],
            delta=36,
        )

        # CA DE-4 split check
        ca_zero_22 = plan_22["targets"]["zero_april_balance"]["california"]
        self.assertGreaterEqual(ca_zero_22["gap_cents"], 0)
        self.assertIn("user_de4_extra_per_check_cents", ca_zero_22)
        self.assertIn("spouse_de4_extra_per_check_cents", ca_zero_22)

        # Raising RSU sell-to-cover to 30% and 37% proportionally lowers W-4 Step 4(c)
        assumptions_30 = {**assumptions_22, "rsu_fed_supp_rate": "0.30"}
        plan_30 = plan_next_year_withholding(baselines, rsu_proj, assumptions_30, cfg_2027, prior_year)
        self.assertEqual(
            plan_30["projected_withholding"]["federal"]["total_cents"],
            plan_22["projected_withholding"]["federal"]["total_cents"] + 5600000,
        )

        assumptions_37 = {**assumptions_22, "rsu_fed_supp_rate": "0.37"}
        plan_37 = plan_next_year_withholding(baselines, rsu_proj, assumptions_37, cfg_2027, prior_year)
        self.assertEqual(
            plan_37["projected_withholding"]["federal"]["total_cents"],
            plan_22["projected_withholding"]["federal"]["total_cents"] + 10500000,
        )
        self.assertLess(
            plan_37["targets"]["zero_april_balance"]["federal"]["user_w4_step4c_per_check_cents"],
            plan_30["targets"]["zero_april_balance"]["federal"]["user_w4_step4c_per_check_cents"],
        )
        self.assertLess(
            plan_30["targets"]["zero_april_balance"]["federal"]["user_w4_step4c_per_check_cents"],
            fed_zero_22["user_w4_step4c_per_check_cents"],
        )

    def test_100pct_prior_year_safe_harbor_and_empty_baselines(self) -> None:
        cfg_2027 = get_default_tax_config(2027)
        empty_baselines = extract_empirical_baselines([], [])
        self.assertFalse(empty_baselines["user"]["found"])
        self.assertFalse(empty_baselines["spouse"]["found"])

        rsu_proj = project_rsu_year([], [], 2027)
        prior_low_agi = {
            "tax_year": 2026,
            "confirmed": True,
            "fed_agi_cents": 14000000,   # <= $150k -> 100% prior year Safe Harbor
            "fed_total_tax_cents": 1500000,
            "ca_agi_cents": 14000000,
            "ca_total_tax_cents": 400000,
            "ny_agi_cents": 0,
            "ny_total_tax_cents": 0,
        }
        plan = plan_next_year_withholding(
            empty_baselines,
            rsu_proj,
            {"target_year": 2027, "user_annual_salary_cents": 30000000},
            cfg_2027,
            prior_low_agi,
        )
        self.assertFalse(plan["ca_high_income_rule_applied"])
        self.assertEqual(plan["targets"]["safe_harbor"]["federal"]["rule_used"], "100pct_prior")
        self.assertEqual(plan["targets"]["safe_harbor"]["federal"]["target_cents"], 1500000)
        self.assertEqual(plan["targets"]["safe_harbor"]["california"]["rule_used"], "100pct_prior")
        self.assertEqual(plan["targets"]["safe_harbor"]["california"]["target_cents"], 400000)

    def test_spouse_casdi_covered_and_custom_split_and_overwithholding(self) -> None:
        cfg_2027 = get_default_tax_config(2027)
        baselines = self._sample_baselines(casdi_covered=True)
        rsu_proj = project_rsu_year([], [], 2027)  # $0 RSU

        assumptions = {
            "target_year": 2027,
            "user_extra_fed_per_check_cents": 200000,  # Huge extra WH -> overwithheld
            "split_user_share_pct": 70,
        }
        plan = plan_next_year_withholding(baselines, rsu_proj, assumptions, cfg_2027, None)

        self.assertGreater(plan["annual_taxes"]["payroll"]["spouse_casdi_tax_cents"], 0)
        self.assertTrue(plan["prior_year_missing"])

        # Overwithheld Federal -> 0 additional needed
        fed_zero = plan["targets"]["zero_april_balance"]["federal"]
        self.assertEqual(fed_zero["remaining_gap_cents"], 0)
        self.assertGreater(fed_zero["overwithheld_cents"], 0)
        self.assertEqual(fed_zero["user_additional_per_check_cents"], 0)
        self.assertEqual(fed_zero["spouse_additional_per_check_cents"], 0)

        # California likely has small gap or 0; check split ratio if gap > 0
        ca_zero = plan["targets"]["zero_april_balance"]["california"]
        if ca_zero["gap_cents"] > 0:
            self.assertAlmostEqual(
                ca_zero["user_annual_extra_cents"] / ca_zero["gap_cents"],
                0.70,
                places=2,
            )


if __name__ == "__main__":
    unittest.main()
