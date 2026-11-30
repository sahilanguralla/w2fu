from __future__ import annotations

from datetime import date
import unittest

from src.account_registry import AccountRegistry
from src.parsers.base import parse_dollars_to_cents, parse_us_date
from src.reconciliation import reconcile_tax_year


class _InMemoryAccountDb:
    def __init__(self):
        self.accounts = []
        self._next_id = 1

    def list_accounts(self, *, active_only: bool = False):
        return [a for a in self.accounts if not active_only or a.get("is_active", True)]

    def upsert_account(
        self,
        *,
        institution: str,
        account_label: str,
        account_last4: str = "",
        owner: str = "joint",
        tax_wrapper: str = "taxable",
        plan_number: str = "",
        assumptions_json=None,
        is_active: bool = True,
    ):
        for acct in self.accounts:
            if (
                acct["institution"].lower() == institution.lower()
                and acct["account_last4"] == account_last4
                and acct["owner"] == owner
                and acct["plan_number"] == plan_number
            ):
                return acct
        row = {
            "id": self._next_id,
            "institution": institution,
            "account_label": account_label,
            "account_last4": account_last4,
            "owner": owner,
            "tax_wrapper": tax_wrapper,
            "plan_number": plan_number,
            "assumptions_json": assumptions_json or {},
            "is_active": is_active,
        }
        self._next_id += 1
        self.accounts.append(row)
        return row


class ParserBaseAndReconciliationTests(unittest.TestCase):
    def test_parse_dollars_to_cents_supports_trailing_minus_and_parens(self):
        self.assertEqual(parse_dollars_to_cents("$8,575.00"), 857500)
        self.assertEqual(parse_dollars_to_cents("-$1,429.60"), -142960)
        self.assertEqual(parse_dollars_to_cents("(123.45)"), -12345)
        self.assertEqual(parse_dollars_to_cents("8.10-"), -810)
        self.assertEqual(parse_dollars_to_cents(".00"), 0)
        self.assertEqual(parse_us_date("02/28/2026"), date(2026, 2, 28))
        self.assertEqual(parse_us_date("7/16/26"), date(2026, 7, 16))

    def test_account_registry_creates_and_reuses_accounts(self):
        db = _InMemoryAccountDb()
        reg = AccountRegistry(db)
        a1 = reg.resolve_or_create(
            institution="Fidelity Brokerage",
            account_last4="2233",
            plan_number="",
            owner="user",
            tax_wrapper="taxable",
            label="Fidelity Brokerage (****2233)",
        )
        a2 = reg.resolve_or_create(
            institution="fidelity brokerage",
            account_last4="2233",
            plan_number="",
            owner="user",
            tax_wrapper="taxable",
            label="Duplicate",
        )
        self.assertEqual(a1["id"], a2["id"])
        self.assertEqual(a1["assumptions_json"]["qualified_div_pct"], 0.0)
        self.assertEqual(a1["assumptions_json"]["us_treasury_interest_pct"], 0.0)

    def test_workday_ytd_supersedes_older_ytd_and_period_rows_without_double_counting(self):
        docs = [
            {
                "id": "doc-workday-feb",
                "status": "active",
                "tax_year": 2026,
                "doc_owner": "user",
                "doc_category": "payslip",
                "institution": "Acme Corp",
                "parse_status": "parsed",
                "parse_metadata_json": {"ytd_taxes_available": True},
            }
        ]
        items = [
            # Page 1 period + YTD (02/15)
            {
                "id": 1,
                "document_id": "doc-workday-feb",
                "tax_year": 2026,
                "owner": "user",
                "category": "taxable_wages_fed",
                "amount_cents": 580000,
                "amount_scope": "period",
                "pay_period_start": date(2026, 2, 1),
                "pay_period_end": date(2026, 2, 15),
                "confidence_status": "confirmed",
            },
            {
                "id": 2,
                "document_id": "doc-workday-feb",
                "tax_year": 2026,
                "owner": "user",
                "category": "taxable_wages_fed",
                "amount_cents": 2400000,
                "amount_scope": "ytd",
                "pay_period_start": date(2026, 2, 1),
                "pay_period_end": date(2026, 2, 15),
                "confidence_status": "confirmed",
            },
            # Page 2 period + YTD (02/28) - latest YTD!
            {
                "id": 3,
                "document_id": "doc-workday-feb",
                "tax_year": 2026,
                "owner": "user",
                "category": "taxable_wages_fed",
                "amount_cents": 565500,
                "amount_scope": "period",
                "pay_period_start": date(2026, 2, 16),
                "pay_period_end": date(2026, 2, 28),
                "confidence_status": "confirmed",
            },
            {
                "id": 4,
                "document_id": "doc-workday-feb",
                "tax_year": 2026,
                "owner": "user",
                "category": "taxable_wages_fed",
                "amount_cents": 3560000,
                "amount_scope": "ytd",
                "pay_period_start": date(2026, 2, 16),
                "pay_period_end": date(2026, 2, 28),
                "confidence_status": "confirmed",
            },
        ]
        report = reconcile_tax_year(docs, items, {})
        self.assertEqual(report.status_updates[1][0], "superseded_by_newer_ytd")
        self.assertEqual(report.status_updates[2][0], "superseded_by_newer_ytd")
        self.assertEqual(report.status_updates[3][0], "superseded_by_newer_ytd")
        self.assertEqual(report.status_updates[4][0], "active")

    def test_w2_supersedes_payslip_ytd_and_1099_supersedes_monthly(self):
        docs = [
            {
                "id": "doc-workday",
                "status": "active",
                "tax_year": 2025,
                "doc_owner": "user",
                "doc_category": "payslip",
                "institution": "Acme Corp",
                "parse_status": "parsed",
                "parse_metadata_json": {"ytd_taxes_available": True},
            },
            {
                "id": "doc-w2",
                "status": "active",
                "tax_year": 2025,
                "doc_owner": "user",
                "doc_category": "w2",
                "institution": "Acme Corp",
                "parse_status": "parsed",
                "parse_metadata_json": {},
            },
            {
                "id": "doc-monthly",
                "status": "active",
                "tax_year": 2025,
                "doc_owner": "user",
                "doc_category": "brokerage_statement",
                "institution": "Fidelity",
                "account_id": 10,
                "parse_status": "parsed",
                "parse_metadata_json": {},
            },
            {
                "id": "doc-1099",
                "status": "active",
                "tax_year": 2025,
                "doc_owner": "user",
                "doc_category": "form_1099_consolidated",
                "institution": "Fidelity",
                "account_id": 10,
                "parse_status": "parsed",
                "parse_metadata_json": {},
            },
        ]
        items = [
            {
                "id": 10,
                "document_id": "doc-workday",
                "tax_year": 2025,
                "owner": "user",
                "category": "taxable_wages_fed",
                "amount_cents": 20000000,
                "amount_scope": "ytd",
                "pay_period_end": date(2025, 12, 31),
                "confidence_status": "confirmed",
            },
            {
                "id": 11,
                "document_id": "doc-w2",
                "tax_year": 2025,
                "owner": "user",
                "category": "w2_box1_wages",
                "amount_cents": 20500000,
                "amount_scope": "annual",
                "confidence_status": "confirmed",
            },
            {
                "id": 12,
                "document_id": "doc-monthly",
                "tax_year": 2025,
                "account_id": 10,
                "owner": "user",
                "category": "dividend_ordinary",
                "amount_cents": 500,
                "amount_scope": "period",
                "confidence_status": "confirmed",
            },
            {
                "id": 13,
                "document_id": "doc-1099",
                "tax_year": 2025,
                "account_id": 10,
                "owner": "user",
                "category": "dividend_ordinary",
                "amount_cents": 2450,
                "amount_scope": "annual",
                "confidence_status": "confirmed",
            },
        ]
        report = reconcile_tax_year(docs, items, {10: {"id": 10, "tax_wrapper": "taxable"}})
        self.assertEqual(report.status_updates[10][0], "superseded_by_w2")
        self.assertEqual(report.status_updates[11][0], "active")
        self.assertEqual(report.status_updates[12][0], "superseded_by_1099")
        self.assertEqual(report.status_updates[13][0], "active")

    def test_spouse_monthly_summing_flags_missing_months_and_ytd_gap(self):
        docs = [
            {
                "id": f"m-{m}",
                "status": "active",
                "tax_year": 2026,
                "doc_owner": "spouse",
                "doc_category": "payslip",
                "institution": "Cal Employee Connect",
                "parse_status": "parsed",
                "parse_metadata_json": {
                    "ytd_taxes_available": False,
                    "ytd_gross_cents": ytd,
                    "gross_cents": gross,
                    "pay_period_label": lbl,
                },
            }
            for m, lbl, gross, ytd in [
                ("01", "01/26", 935000, 1870000),
                ("02", "02/26", 935000, 2805000),
                ("07", "07/26", 935000, 7480000),
                ("09", "09/26", 985000, 9450000),
            ]
        ]
        items = [
            {
                "id": 100 + i,
                "document_id": f"m-{m}",
                "tax_year": 2026,
                "owner": "spouse",
                "category": "wage_regular",
                "amount_cents": gross,
                "amount_scope": "period",
                "pay_period_start": date(2026, int(m), 1),
                "pay_period_end": date(2026, int(m), 28),
                "confidence_status": "confirmed",
            }
            for i, (m, gross) in enumerate([(1, 935000), (2, 935000), (7, 935000), (9, 985000)])
            for m in [f"{m:02d}"]
        ]
        report = reconcile_tax_year(docs, items, {})
        for i in range(4):
            self.assertEqual(report.status_updates[100 + i][0], "active")
        warning_codes = {w["code"] for w in report.warnings}
        self.assertIn("missing_monthly_payslips", warning_codes)
        self.assertIn("monthly_ytd_gross_gap", warning_codes)
        gap_warning = next(w for w in report.warnings if w["code"] == "monthly_ytd_gross_gap")
        self.assertEqual(gap_warning["details"]["gap_cents"], 5660000)

    def test_wrapper_exclusion_and_shareworks_rsu_date_dedup(self):
        docs = [
            {
                "id": "doc-401k",
                "status": "active",
                "tax_year": 2026,
                "doc_owner": "user",
                "doc_category": "retirement_401k",
                "account_id": 1,
                "parse_status": "parsed",
                "parse_metadata_json": {},
            },
            {
                "id": "doc-card",
                "status": "active",
                "tax_year": 2026,
                "doc_owner": "joint",
                "doc_category": "credit_card",
                "account_id": 2,
                "parse_status": "parsed",
                "parse_metadata_json": {},
            },
            {
                "id": "doc-workday",
                "status": "active",
                "tax_year": 2026,
                "doc_owner": "user",
                "doc_category": "payslip",
                "institution": "Acme Corp",
                "parse_status": "parsed",
                "parse_metadata_json": {"ytd_taxes_available": True},
            },
            {
                "id": "doc-sw",
                "status": "active",
                "tax_year": 2026,
                "doc_owner": "user",
                "doc_category": "rsu_statement",
                "institution": "Shareworks",
                "account_id": 3,
                "parse_status": "parsed",
                "parse_metadata_json": {},
            },
        ]
        accounts = {
            1: {"id": 1, "tax_wrapper": "tax_deferred_401k_ira"},
            2: {"id": 2, "tax_wrapper": "credit_card"},
            3: {"id": 3, "tax_wrapper": "taxable"},
        }
        items = [
            {
                "id": 1,
                "document_id": "doc-401k",
                "account_id": 1,
                "tax_year": 2026,
                "owner": "user",
                "category": "retirement_balance",
                "amount_cents": 7850000,
                "amount_scope": "informational",
                "confidence_status": "confirmed",
            },
            {
                "id": 2,
                "document_id": "doc-card",
                "account_id": 2,
                "tax_year": 2026,
                "owner": "joint",
                "category": "credit_card_balance",
                "amount_cents": 41525,
                "amount_scope": "informational",
                "confidence_status": "confirmed",
            },
            {
                "id": 3,
                "document_id": "doc-workday",
                "tax_year": 2026,
                "owner": "user",
                "category": "rsu_income",
                "amount_cents": 1200000,
                "amount_scope": "ytd",
                "pay_period_end": date(2026, 2, 28),
                "confidence_status": "confirmed",
            },
            {
                "id": 4,
                "document_id": "doc-sw",
                "account_id": 3,
                "tax_year": 2026,
                "owner": "user",
                "category": "rsu_income",
                "amount_cents": 1000000,
                "amount_scope": "period",
                "statement_date": date(2026, 2, 16),
                "confidence_status": "confirmed",
            },
            {
                "id": 5,
                "document_id": "doc-sw",
                "account_id": 3,
                "tax_year": 2026,
                "owner": "user",
                "category": "rsu_income",
                "amount_cents": 2500000,
                "amount_scope": "period",
                "statement_date": date(2026, 7, 16),
                "confidence_status": "confirmed",
            },
        ]
        report = reconcile_tax_year(docs, items, accounts)
        self.assertEqual(report.status_updates[1][0], "excluded_wrapper")
        self.assertEqual(report.status_updates[2][0], "excluded_wrapper")
        self.assertEqual(report.status_updates[3][0], "active")
        self.assertEqual(report.status_updates[4][0], "matched_rsu_dedup")
        self.assertEqual(report.status_updates[5][0], "active")


if __name__ == "__main__":
    unittest.main()
