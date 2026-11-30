from __future__ import annotations

from datetime import date
from decimal import Decimal
import unittest

from src.parsers.forms_1099 import (
    AppleSavings1099IntParser,
    Chase1099IntParser,
    FidelityConsolidated1099Parser,
    WealthfrontConsolidated1099Parser,
)
from src.parsers.shareworks import Shareworks1099BParser, ShareworksQuarterlyParser
from src.parsers.statements_other import (
    AppleCardStatementParser,
    FidelityNetBenefits401kParser,
)
from src.parsers.w2_and_returns import PriorYearReturnParser, W2Parser


def _pages(*texts: str) -> list[dict]:
    return [
        {"page_number": idx, "raw_text": txt, "tables_json": []}
        for idx, txt in enumerate(texts, start=1)
    ]


class ShareworksQuarterlyParserTests(unittest.TestCase):
    def setUp(self):
        self.parser = ShareworksQuarterlyParser()
        # Synthetic Q3 2026 PDF quirks: reversed Page 1 mailing name, (cid:151) dash,
        # Page 3 FMVs, and Pages 4-5 3-line Release blocks.
        self.pages = _pages(
            # Page 1
            "\n".join(
                [
                    "Morgan Stanley",
                    "www.shareworks.com",
                    "elpmaxE / ecilA",
                    "100 Example Way, Springfield, CA",
                    "Plan Number: PLAN01",
                    "Account Number: CS****1001",
                    "Acme Corp, Inc.",
                    "For the Period July 1 (cid:151) September 30, 2026",
                    "Opening Value 1,000.000 $50,000.00",
                    "Closing Value 1,300.000 $67,600.00",
                    "Share Price $52.0000",
                ]
            ),
            # Page 2
            "Plan Summary and Account Information\nAcme Corp, Inc.",
            # Page 3
            "\n".join(
                [
                    "SHARE PURCHASE AND HOLDINGS SUMMARY",
                    "7/16/26 RSU Vest 200.000 $50.0000 $10,000.00",
                    "8/16/26 RSU Vest 200.000 $55.0000 $11,000.00",
                    "9/16/26 RSU Vest 200.000 $52.0000 $10,400.00",
                ]
            ),
            # Page 4
            "\n".join(
                [
                    "STOCK OPTION AND AWARD ACTIVITY",
                    "7/16/26 Release G1001 120.000 $6,000.00 -$3,000.00 $3,000.00",
                    "7/17/26 RST $50.0000 60.000",
                    "60.000",
                    "7/16/26 Release G1002 80.000 $4,000.00 -$2,000.00 $2,000.00",
                    "7/17/26 RST $50.0000 40.000",
                    "40.000",
                    "8/16/26 Release G1001 200.000 $11,000.00 -$5,500.00 $5,500.00",
                    "8/17/26 RST $55.0000 100.000",
                    "100.000",
                ]
            ),
            # Page 5
            "\n".join(
                [
                    "STOCK OPTION AND AWARD ACTIVITY (Continued)",
                    "9/16/26 Release G1002 200.000 $10,400.00 -$5,200.00 $5,200.00",
                    "9/17/26 RST $52.0000 100.000",
                    "100.000",
                ]
            ),
        )

    def test_detects_and_parses_shareworks_quarterly_with_reversed_name_and_cid(self):
        self.assertGreaterEqual(self.parser.can_parse(self.pages, "stmt.pdf"), 0.9)
        res = self.parser.parse(self.pages, "stmt.pdf")

        self.assertEqual(res.parser_name, "shareworks_quarterly")
        self.assertEqual(res.doc_category, "rsu_statement")
        self.assertEqual(res.doc_owner, "user")
        self.assertEqual(res.plan_number, "PLAN01")
        self.assertEqual(res.account_last4, "1001")
        self.assertEqual(res.tax_year, 2026)
        self.assertEqual(res.metadata["quarter"], 3)
        self.assertEqual(res.suggested_folder_category, "RSU - Shareworks")
        self.assertEqual(res.suggested_filename, "Shareworks - 2026 Q3 Statement.pdf")

        self.assertEqual(len(res.rsu_releases), 4)
        self.assertEqual(res.rsu_releases[0].grant_label, "G1001")
        self.assertEqual(res.rsu_releases[0].vest_date, date(2026, 7, 16))
        self.assertEqual(res.rsu_releases[0].settlement_date, date(2026, 7, 17))
        self.assertEqual(res.rsu_releases[0].gross_shares, Decimal("120.000"))
        self.assertEqual(res.rsu_releases[0].tax_shares_sold, Decimal("60.000"))
        self.assertEqual(res.rsu_releases[0].net_shares, Decimal("60.000"))
        self.assertEqual(res.rsu_releases[0].vest_fmv_cents, 5000)
        self.assertEqual(res.rsu_releases[0].sale_price_cents, 5000)

        # Arithmetic checks: 4 per-release + 1 roll-forward (1000 + 60 + 40 + 100 + 100 = 1300)
        self.assertTrue(all(c["passed"] for c in res.arithmetic_checks))
        self.assertEqual(res.warnings, [])

        # Per-vest-date aggregated rsu_income (3 dates: 7/16, 8/16, 9/16) + rsu_withholding_total
        rsu_incomes = [i for i in res.line_items if i.category == "rsu_income"]
        rsu_whs = [i for i in res.line_items if i.category == "rsu_withholding_total"]
        self.assertEqual(len(rsu_incomes), 3)
        self.assertEqual(rsu_incomes[0].statement_date, date(2026, 7, 16))
        # 200 * $50.00 = $10,000.00 = 1000000 cents
        self.assertEqual(rsu_incomes[0].amount_cents, 1000000)
        self.assertTrue(rsu_incomes[0].taxable_fed)
        self.assertTrue(rsu_incomes[0].taxable_ca)
        self.assertFalse(rsu_incomes[0].taxable_ny)
        self.assertEqual(
            sum(i.amount_cents for i in rsu_whs),
            300000 + 200000 + 550000 + 520000,
        )

    def test_does_not_match_shareworks_1099b(self):
        pages_1099b = _pages(
            "STOCK PLAN ACCOUNT\nFORM 1099\nMorgan Stanley Capital Management\nPlan Number: PLAN01"
        )
        self.assertEqual(self.parser.can_parse(pages_1099b, "1099b.pdf"), 0.0)

    def test_opening_dollar_before_shares_fallback_fmv_mismatch_warning_and_label_mapping(self):
        pages = _pages(
            "\n".join(
                [
                    "Morgan Stanley www.shareworks.com",
                    "Plan Number: PLAN01 Account Number: CS****1001",
                    "For the Period April 1 — June 30, 2026",
                    "Opening Value $100,000.00 1,000.000",
                    "Closing Value $110,000.00 1,100.000",
                ]
            ),
            "\n".join(
                [
                    "STOCK OPTION AND AWARD ACTIVITY",
                    "5/16/26 Release G99 100.000 $7,000.00 -$3,000.00 $4,000.00",
                    "5/17/26 RST $70.0000 40.000",
                    "60.000",
                ]
            ),
        )
        mappings = [
            {
                "id": 42,
                "institution": "Shareworks",
                "raw_label": "RSU Vest Income (2026-05-16)",
                "mapped_category": "rsu_income",
                "taxable_fed": True,
                "taxable_ca": True,
                "taxable_ny": True,
                "explanation": "Custom NY-allocated override",
            }
        ]
        res = self.parser.parse(pages, "q2.pdf", label_mappings=mappings)
        self.assertEqual(res.tax_year, 2026)
        self.assertEqual(res.suggested_filename, "Shareworks - 2026 Q2 Statement.pdf")
        # 1000 + 60 = 1060 != 1100 -> rollforward check fails + warning
        roll_check = next(
            c for c in res.arithmetic_checks if c["name"] == "shareworks_quarterly_share_rollforward"
        )
        self.assertFalse(roll_check["passed"])
        self.assertTrue(any(w["code"] == "shareworks_rollforward_mismatch" for w in res.warnings))
        inc = next(i for i in res.line_items if i.category == "rsu_income")
        self.assertEqual(inc.amount_cents, 700000)
        self.assertTrue(inc.taxable_ny)
        self.assertEqual(inc.source_metadata["custom_label_mapping_id"], 42)


class Shareworks1099BParserTests(unittest.TestCase):
    def setUp(self):
        self.parser = Shareworks1099BParser()
        self.pages = _pages(
            "STOCK PLAN ACCOUNT\n2025 FORM 1099\nwww.shareworks.com\nPlan Number: PLAN01\nAccount Number: ****2002",
            "Important Tax Information\nMorgan Stanley Capital Management\nAlice Example",
            "\n".join(
                [
                    "CONSOLIDATED TAX SUMMARY",
                    "FORM 1099-DIV",
                    "1a Total ordinary dividends $120.50",
                    "1b Qualified dividends $85.00",
                    "2a Total capital gain distr. $0.00",
                    "4 Federal income tax withheld $0.00",
                    "7 Foreign tax paid $12.30",
                    "FORM 1099-B",
                    "1d PROCEEDS $62,000.00",
                    "COVERED SECURITIES $0.00",
                    "NONCOVERED SECURITIES $62,000.00",
                    "1e COST OR OTHER BASIS OF COVERED SECURITIES $0.00",
                    "1g WASH SALE LOSS DISALLOWED $450.00",
                    "4 FEDERAL INCOME TAX WITHHELD $0.00",
                ]
            ),
            "\n".join(
                [
                    "DETAIL FOR FORM 1099-B",
                    "Total Short Term – Noncovered Securities $40,000.00 $39,500.00 $300.00",
                    "Total Long Term - Noncovered Securities $22,000.00 $14,000.00 $150.00",
                ]
            ),
        )

    def test_parses_1099b_and_flags_noncovered_basis_trap(self):
        self.assertGreaterEqual(self.parser.can_parse(self.pages, "sw_1099.pdf"), 0.9)
        res = self.parser.parse(self.pages, "sw_1099.pdf")

        self.assertEqual(res.parser_name, "shareworks_1099b")
        self.assertEqual(res.doc_category, "form_1099_b")
        self.assertEqual(res.doc_owner, "user")
        self.assertEqual(res.tax_year, 2025)
        self.assertEqual(res.account_last4, "2002")
        self.assertEqual(res.plan_number, "PLAN01")
        self.assertEqual(res.suggested_folder_category, "1099s")
        self.assertEqual(res.suggested_filename, "Form 1099-B - Shareworks (2002).pdf")

        self.assertTrue(res.metadata["noncovered_basis_trap"])
        self.assertIn("$0.00", res.metadata["noncovered_basis_message"])
        self.assertIn("8949", res.metadata["noncovered_basis_message"])
        self.assertTrue(all(c["passed"] for c in res.arithmetic_checks))

        st = next(i for i in res.line_items if i.category == "cap_gain_short_term")
        lt = next(i for i in res.line_items if i.category == "cap_gain_long_term")
        # 40,000.00 - 39,500.00 + 300.00 = +800.00 (80000 cents)
        self.assertEqual(st.amount_cents, 80000)
        self.assertEqual(st.source_metadata["proceeds_cents"], 4000000)
        self.assertEqual(st.source_metadata["informational_basis_cents"], 3950000)
        self.assertEqual(st.source_metadata["wash_sale_cents"], 30000)
        self.assertEqual(st.source_metadata["irs_reported_basis_cents"], 0)
        # 22,000.00 - 14,000.00 + 150.00 = +8,150.00 (815000 cents)
        self.assertEqual(lt.amount_cents, 815000)

        div_ord = next(i for i in res.line_items if i.category == "dividend_ordinary")
        self.assertEqual(div_ord.amount_cents, 12050)
        div_qual = next(i for i in res.line_items if i.category == "dividend_qualified")
        self.assertEqual(div_qual.amount_cents, 8500)
        self.assertEqual(div_qual.amount_scope, "informational")
        ftax = next(i for i in res.line_items if i.category == "foreign_tax_paid")
        self.assertEqual(ftax.amount_cents, 1230)

    def test_1099b_proceeds_mismatch_triggers_warning(self):
        pages = _pages(
            "STOCK PLAN ACCOUNT\n2025 FORM 1099\nwww.shareworks.com\nPlan Number: PLAN01\nAccount: ****2002",
            "CONSOLIDATED TAX SUMMARY\nFORM 1099-B\n1d PROCEEDS $99,999.00\n1g WASH SALE LOSS DISALLOWED $0.00",
            "Total Short Term - Noncovered Securities $10,000.00 $9,000.00 $0.00",
        )
        res = self.parser.parse(pages, "mismatch.pdf")
        self.assertTrue(any(w["code"] == "shareworks_1099b_proceeds_mismatch" for w in res.warnings))


class Forms1099ParsersTests(unittest.TestCase):
    def test_apple_savings_1099_int(self):
        parser = AppleSavings1099IntParser()
        pages = _pages(
            "\n".join(
                [
                    "Goldman Sachs Bank USA",
                    "Apple Card Savings",
                    "2025 Form 1099-INT",
                    "Recipient: Alice Example",
                    "Account Number: ****9012",
                    "1 Interest income $1,250.00",
                    "2 Early withdrawal penalty $0.00",
                    "3 Interest on U.S. Savings Bonds and Treasury obligations $0.00",
                    "4 Federal income tax withheld $25.00",
                    "6 Foreign tax paid $0.00",
                    "8 Tax-exempt interest $0.00",
                    "17 State tax withheld $0.00",
                ]
            )
        )
        self.assertGreaterEqual(parser.can_parse(pages, "apple_1099.pdf"), 0.9)
        res = parser.parse(pages, "apple_1099.pdf")
        self.assertEqual(res.doc_category, "form_1099_int")
        self.assertEqual(res.doc_owner, "user")
        self.assertEqual(res.account_last4, "9012")
        self.assertEqual(res.tax_year, 2025)
        self.assertEqual(res.suggested_folder_category, "1099s")
        self.assertEqual(res.suggested_filename, "Form 1099-INT - Apple Savings (9012).pdf")
        interest = next(i for i in res.line_items if i.category == "interest_income")
        self.assertEqual(interest.amount_cents, 125000)
        fed_wh = next(i for i in res.line_items if i.category == "withholding_fed")
        self.assertEqual(fed_wh.amount_cents, 2500)

    def test_chase_1099_int_summary_details_crosscheck_and_bonus_note(self):
        parser = Chase1099IntParser()
        pages = _pages(
            "\n".join(
                [
                    "JPMORGAN CHASE BANK, N.A.",
                    "2025 Form 1099-INT",
                    "BOB EXAMPLE",
                    "Summary Information",
                    "Account Number: ****6677   Box 1 Interest Income: $640.00",
                    "INCLUDES CASH BONUS(ES)",
                    "Details",
                    "1 Interest income $640.00   4 Federal income tax withheld $0.00",
                ]
            )
        )
        self.assertGreaterEqual(parser.can_parse(pages, "chase_1099.pdf"), 0.9)
        res = parser.parse(pages, "chase_1099.pdf")
        self.assertEqual(res.doc_category, "form_1099_int")
        self.assertEqual(res.doc_owner, "spouse")
        self.assertEqual(res.account_last4, "6677")
        self.assertEqual(res.suggested_folder_category, "1099s")
        self.assertEqual(res.suggested_filename, "Form 1099-INT - Chase Bank (6677).pdf")
        self.assertTrue(res.metadata["includes_cash_bonus"])
        self.assertTrue(all(c["passed"] for c in res.arithmetic_checks))
        interest = next(i for i in res.line_items if i.category == "interest_income")
        self.assertEqual(interest.amount_cents, 64000)

    def test_fidelity_consolidated_1099_tolerates_pdfplumber_quirks(self):
        parser = FidelityConsolidated1099Parser()
        pages = _pages(
            "\n".join(
                [
                    "FIDELITY BROKERAGE SERVICES LLC",
                    "2025 TAX REPORTING STATEMENT",
                    "Account No. Z00-112233",
                    "ALICE EXAMPLE",
                    "F orm 1099-DIV",
                    "1a Total Ordinary Dividends.................... $1,234.56   1b Qualified Dividends.................... $1,000.00",
                    "2a Total Capital Gain Distributions............ $45.00   4 Federal Income Tax Withheld............ $0.00",
                    "5 Section 199A Dividends....................... $12.00   7 Foreign Tax Paid......................... $18.25",
                    "12 Exempt-Interest Dividends................... $30.00   16 State Tax Withheld...................... $0.00",
                    "F orm 1099-INT",
                    "1 Interest Income.............................. $55.10   3 Interest on U.S. Savings Bonds and Treas. $210.40",
                    "8 Tax-Exempt Interest.......................... $15.00",
                    "F orm 1099-MISC",
                    "3 Other Income................................. $25.00",
                    "Note: de minimis rules may apply to original issue discount.",
                ]
            ),
            "\n".join(
                [
                    "Summary of 1099-B Proceeds from Broker Transactions",
                    "Short-termtransactionsforwhichbasisisreportedtotheIRS $10,500.00 $9,800.00 $100.00 $800.00",
                    "Long-termtransactionsforwhichbasisisreportedtotheIRS $25,000.00 $20,000.00 $0.00 $5,000.00",
                ]
            ),
        )
        self.assertGreaterEqual(parser.can_parse(pages, "fid_1099.pdf"), 0.9)
        res = parser.parse(pages, "fid_1099.pdf")
        self.assertEqual(res.doc_category, "form_1099_consolidated")
        self.assertEqual(res.doc_owner, "user")
        self.assertEqual(res.account_last4, "2233")
        self.assertEqual(res.tax_year, 2025)
        self.assertEqual(res.suggested_folder_category, "1099s")
        self.assertEqual(res.suggested_filename, "Form 1099 - Fidelity (2233).pdf")
        self.assertTrue(res.metadata["de_minimis_note_present"])

        by_cat = {i.category: i for i in res.line_items}
        self.assertEqual(by_cat["dividend_ordinary"].amount_cents, 123456)
        self.assertEqual(by_cat["dividend_qualified"].amount_cents, 100000)
        self.assertEqual(by_cat["dividend_qualified"].amount_scope, "informational")
        self.assertEqual(by_cat["cap_gain_distrib"].amount_cents, 4500)
        self.assertEqual(by_cat["foreign_tax_paid"].amount_cents, 1825)
        self.assertEqual(by_cat["interest_income"].amount_cents, 5510)
        self.assertEqual(by_cat["interest_us_treasury"].amount_cents, 21040)
        self.assertFalse(by_cat["interest_us_treasury"].taxable_ca)
        self.assertEqual(by_cat["other_income_misc"].amount_cents, 2500)
        self.assertEqual(by_cat["cap_gain_short_term"].amount_cents, 80000)
        self.assertEqual(by_cat["cap_gain_long_term"].amount_cents, 500000)

    def test_wealthfront_consolidated_1099_and_page3_interest_crosscheck(self):
        parser = WealthfrontConsolidated1099Parser()
        pages = _pages(
            "\n".join(
                [
                    "Wealthfront Brokerage LLC",
                    "2025 Tax Information Statement",
                    "Account Number: ACCT0001",
                    "Alice Example",
                    "Summary of 1099-DIV",
                    "1a- Total ordinary dividends $400.00",
                    "1b- Qualified dividends $310.00",
                    "2a- Total capital gain distributions $15.00",
                    "7- Foreign tax paid $9.50",
                    "Summary of 1099-B",
                    "Total Short-Term Gain/(Loss) $1,200.00 $1,000.00 $0.00 $200.00",
                    "Total Long-Term Gain/(Loss) $3,500.00 $2,500.00 $0.00 $1,000.00",
                ]
            ),
            "\n".join(
                [
                    "Form 1099-INT",
                    "1- Interest income $1,500.00",
                    "3- Interest on US Savings Bonds & Treasury obligations $650.25",
                    "4- Federal income tax withheld $0.00",
                    "6- Foreign tax paid $0.00",
                    "8- Tax-exempt interest $0.00",
                ]
            ),
            "\n".join(
                [
                    "Interest Detail",
                    "Total Interest $2,150.25",
                ]
            ),
        )
        self.assertGreaterEqual(parser.can_parse(pages, "wf_1099.pdf"), 0.9)
        res = parser.parse(pages, "wf_1099.pdf")
        self.assertEqual(res.doc_category, "form_1099_consolidated")
        self.assertEqual(res.doc_owner, "user")
        self.assertEqual(res.account_last4, "0001")
        self.assertEqual(res.tax_year, 2025)
        self.assertEqual(res.suggested_folder_category, "1099s")
        self.assertEqual(res.suggested_filename, "Form 1099 - Wealthfront (0001).pdf")
        self.assertTrue(all(c["passed"] for c in res.arithmetic_checks))
        by_cat = {i.category: i for i in res.line_items}
        self.assertEqual(by_cat["interest_income"].amount_cents, 150000)
        self.assertEqual(by_cat["interest_us_treasury"].amount_cents, 65025)
        self.assertEqual(by_cat["dividend_ordinary"].amount_cents, 40000)
        self.assertEqual(by_cat["cap_gain_short_term"].amount_cents, 20000)
        self.assertEqual(by_cat["cap_gain_long_term"].amount_cents, 100000)

    def test_unrelated_text_returns_zero_can_parse(self):
        unrelated = _pages("Random Utility Bill\nAmount Due $50.00")
        for parser in (
            ShareworksQuarterlyParser(),
            Shareworks1099BParser(),
            AppleSavings1099IntParser(),
            Chase1099IntParser(),
            FidelityConsolidated1099Parser(),
            WealthfrontConsolidated1099Parser(),
            FidelityNetBenefits401kParser(),
            AppleCardStatementParser(),
            W2Parser(),
            PriorYearReturnParser(),
        ):
            self.assertEqual(parser.can_parse(unrelated, "other.pdf"), 0.0)

    def test_chase_and_wealthfront_crosscheck_warnings(self):
        chase = Chase1099IntParser()
        chase_res = chase.parse(
            _pages(
                "JPMORGAN CHASE BANK\n2025 Form 1099-INT\nBOB EXAMPLE\n"
                "Account Number: ****6677   Box 1 Interest Income: $500.00\n"
                "Details\n1 Interest income $400.00"
            ),
            "chase_bad.pdf",
        )
        self.assertTrue(any(w["code"] == "chase_1099int_mismatch" for w in chase_res.warnings))

        wf = WealthfrontConsolidated1099Parser()
        wf_res = wf.parse(
            _pages(
                "Wealthfront Brokerage LLC\n2025 Tax Information Statement\nAccount Number: ACCT0001",
                "Form 1099-INT\n1- Interest income $100.00\n3- Interest on US Savings Bonds & Treasury obligations $50.00",
                "Total Interest $999.00",
            ),
            "wf_bad.pdf",
        )
        self.assertTrue(any(w["code"] == "wealthfront_interest_mismatch" for w in wf_res.warnings))


class StatementsOtherParsersTests(unittest.TestCase):
    def test_fidelity_netbenefits_401k_excluded_wrapper(self):
        parser = FidelityNetBenefits401kParser()
        pages = _pages(
            "\n".join(
                [
                    "Fidelity NetBenefits",
                    "Acme Corp 401(k) Plan",
                    "Alice Example",
                    "Statement Period: 07/01/2026 to 09/30/2026",
                    "Account Number: ****4411",
                    "Your Contributions $5,750.00",
                    "Employer Contributions $2,875.00",
                    "Change in Market Value $4,200.00",
                    "Ending Balance $78,500.00",
                ]
            )
        )
        self.assertGreaterEqual(parser.can_parse(pages, "401k.pdf"), 0.9)
        res = parser.parse(pages, "401k.pdf")
        self.assertEqual(res.doc_category, "retirement_401k")
        self.assertEqual(res.tax_wrapper, "tax_deferred_401k_ira")
        self.assertEqual(res.doc_owner, "user")
        self.assertEqual(res.tax_year, 2026)
        self.assertEqual(res.suggested_folder_category, "Brokerage")
        self.assertEqual(res.suggested_filename, "Fidelity 401k - 2026 Q3 Statement.pdf")
        self.assertEqual(len(res.line_items), 4)
        for item in res.line_items:
            self.assertEqual(item.amount_scope, "informational")
            self.assertFalse(item.taxable_fed)
            self.assertFalse(item.taxable_ca)
            self.assertFalse(item.taxable_ny)
            self.assertFalse(item.taxable_fica)
        bal = next(i for i in res.line_items if i.category == "retirement_balance")
        self.assertEqual(bal.amount_cents, 7850000)

    def test_apple_card_co_owners_joint_and_non_taxable_daily_cash(self):
        parser = AppleCardStatementParser()
        pages = _pages(
            "\n".join(
                [
                    "Apple Card",
                    "Goldman Sachs Bank USA",
                    "Apple Card Co-Owners",
                    "Alice Example and Bob Example",
                    "Statement Period: 08/01/2026 - 08/31/2026",
                    "Total Balance $415.25",
                    "Total payments for this period -$1,200.00",
                    "Total charges, credits, and returns for this period $415.25",
                    "Total Daily Cash to account $12.50",
                ]
            )
        )
        self.assertGreaterEqual(parser.can_parse(pages, "apple_card.pdf"), 0.9)
        res = parser.parse(pages, "apple_card.pdf")
        self.assertEqual(res.doc_category, "credit_card")
        self.assertEqual(res.tax_wrapper, "credit_card")
        self.assertEqual(res.doc_owner, "joint")
        self.assertEqual(res.tax_year, 2026)
        self.assertEqual(res.suggested_folder_category, "Credit Cards")
        self.assertEqual(res.suggested_filename, "Apple Card - 2026-08 Statement.pdf")
        daily = next(i for i in res.line_items if i.category == "credit_card_daily_cash")
        self.assertEqual(daily.amount_cents, 1250)
        self.assertIn("76-96", daily.explanation)
        for item in res.line_items:
            self.assertEqual(item.amount_scope, "informational")
            self.assertFalse(item.taxable_fed)
            self.assertFalse(item.taxable_ca)
            self.assertFalse(item.taxable_ny)


class W2AndPriorReturnParsersTests(unittest.TestCase):
    def test_w2_parser_extracts_boxes_1_to_17(self):
        parser = W2Parser()
        pages = _pages(
            "\n".join(
                [
                    "Form W-2 Wage and Tax Statement 2025",
                    "Employer: Acme Corp, Inc.",
                    "Employee: Alice Example",
                    "1 Wages, tips, other comp. $210,000.00   2 Federal income tax withheld $42,000.00",
                    "3 Social security wages $160,000.00   4 Social security tax withheld $9,920.00",
                    "5 Medicare wages and tips $233,500.00   6 Medicare tax withheld $3,685.75",
                    "12a D $23,500.00   12b W $4,150.00   12c DD $18,200.00",
                    "15 State CA   16 State wages, tips, etc. $214,150.00   17 State income tax $18,500.00",
                    "15 State NY   16 State wages, tips, etc. $42,000.00   17 State income tax $2,800.00",
                ]
            )
        )
        self.assertGreaterEqual(parser.can_parse(pages, "w2.pdf"), 0.9)
        res = parser.parse(pages, "w2.pdf")
        self.assertEqual(res.doc_category, "w2")
        self.assertEqual(res.doc_owner, "user")
        self.assertEqual(res.tax_year, 2025)
        self.assertEqual(res.suggested_folder_category, "W-2")

        by_cat = {i.category: i for i in res.line_items}
        self.assertEqual(by_cat["w2_box1_wages"].amount_cents, 21000000)
        self.assertEqual(by_cat["withholding_fed"].amount_cents, 4200000)
        self.assertEqual(by_cat["w2_box3_ss_wages"].amount_cents, 16000000)
        self.assertEqual(by_cat["withholding_oasdi"].amount_cents, 992000)
        self.assertEqual(by_cat["w2_box5_medicare_wages"].amount_cents, 23350000)
        self.assertEqual(by_cat["withholding_medicare"].amount_cents, 368575)
        self.assertEqual(by_cat["w2_box12_d"].amount_cents, 2350000)
        self.assertEqual(by_cat["w2_box12_w"].amount_cents, 415000)
        self.assertTrue(by_cat["w2_box12_w"].taxable_ca)
        self.assertEqual(by_cat["w2_box12_dd"].amount_cents, 1820000)
        self.assertEqual(by_cat["w2_box16_ca_wages"].amount_cents, 21415000)
        self.assertEqual(by_cat["withholding_ca"].amount_cents, 1850000)
        self.assertEqual(by_cat["w2_box16_ny_wages"].amount_cents, 4200000)
        self.assertEqual(by_cat["withholding_ny"].amount_cents, 280000)

    def test_prior_year_return_parser_requires_confirmation(self):
        parser = PriorYearReturnParser()
        pages = _pages(
            "\n".join(
                [
                    "Form 1040 U.S. Individual Income Tax Return 2025",
                    "Married filing jointly",
                    "11 Adjusted gross income $425,000.00",
                    "24 Total tax $82,450.00",
                ]
            ),
            "\n".join(
                [
                    "California Form 540 California Resident Income Tax Return 2025",
                    "17 CA AGI $429,150.00",
                    "64 Total tax $33,120.00",
                ]
            ),
            "\n".join(
                [
                    "New York Form IT-203 Nonresident and Part-Year Resident Income Tax Return 2025",
                    "19 Federal AGI $425,000.00",
                    "50 NY tax $3,400.00",
                ]
            ),
        )
        self.assertGreaterEqual(parser.can_parse(pages, "2025_return.pdf"), 0.9)
        res = parser.parse(pages, "2025_return.pdf")
        self.assertEqual(res.doc_category, "tax_return")
        self.assertEqual(res.doc_owner, "joint")
        self.assertEqual(res.tax_year, 2025)
        self.assertEqual(res.suggested_folder_category, "Tax Returns")
        self.assertEqual(res.parse_status, "needs_confirmation")
        self.assertTrue(len(res.line_items) >= 6)
        for item in res.line_items:
            self.assertEqual(item.confidence_status, "needs_confirmation")
        by_cat = {i.category: i for i in res.line_items}
        self.assertEqual(by_cat["prior_year_fed_agi"].amount_cents, 42500000)
        self.assertEqual(by_cat["prior_year_fed_total_tax"].amount_cents, 8245000)
        self.assertEqual(by_cat["prior_year_ca_agi"].amount_cents, 42915000)
        self.assertEqual(by_cat["prior_year_ca_total_tax"].amount_cents, 3312000)
        self.assertEqual(by_cat["prior_year_ny_total_tax"].amount_cents, 340000)

    def test_real_pdf_quirks_regression_suite(self):
        # 1. Apple Savings: "account updates" must not hijack account_last4
        apple_res = AppleSavings1099IntParser().parse(
            _pages(
                "Goldman Sachs Bank USA\nForm 1099-INT\n"
                "Your Savings account updates are sent to email\n"
                "Tax Year: 2024 Account Number: 9999993344\nAlice Example\n"
                "1. INTEREST INCOME 85.20\n"
            ),
            "apple.pdf",
        )
        self.assertEqual(apple_res.account_last4, "3344")
        self.assertEqual(apple_res.suggested_filename, "Form 1099-INT - Apple Savings (3344).pdf")

        # 2. Chase 1099-INT: Summary "Account Number" header + tabular Details row
        chase_res = Chase1099IntParser().parse(
            _pages(
                "JPMORGAN CHASE BANK, N.A.\nTax Year 2024 Form 1099-INT\nBOB EXAMPLE\n"
                "Summary of Form 1099-INT: Interest Income\n"
                "1. Interest income $250.40 10. Market discount $0.00\n"
                "Details of Form 1099-INT - Interest Income\n"
                "Account Number Box #1 Box #2\n"
                "99996677 $250.40 $0.00 $0.00\n"
                "INCLUDES CASH BONUS(ES) OF $200.00\n"
            ),
            "chase.pdf",
        )
        self.assertEqual(chase_res.account_last4, "6677")
        self.assertEqual(chase_res.line_items[0].amount_cents, 25040)
        self.assertTrue(all(c["passed"] for c in chase_res.arithmetic_checks))

        # 3. Wealthfront: Statement Date 01/21/2025 vs 2024 tax year & parenthetical Box 1
        wf_res = WealthfrontConsolidated1099Parser().parse(
            _pages(
                "Wealthfront Brokerage LLC Tax Information Statement Date: 01/21/2025 2024\n"
                "Account ACCT0001\nAlice Example\n",
                "INTEREST INCOME 2024 1099-INT\n"
                "1- Interest income (not included in line 3) 315.40\n"
                "3- Interest on US Savings Bonds & Treasury obligations 0.00\n",
                "315.40 Total Interest\n",
            ),
            "wf.pdf",
        )
        self.assertEqual(wf_res.tax_year, 2024)
        self.assertEqual(wf_res.account_last4, "0001")
        self.assertEqual(wf_res.line_items[0].amount_cents, 31540)

        # 4. Shareworks 1099-B unmasked account number + Q3 FMV without $ sign
        sw_1099_res = Shareworks1099BParser().parse(
            _pages(
                "STOCK PLAN ACCOUNT\nFORM 1099 FOR 2025\nPlan Number: PLAN01\n"
                "Account Number: 1122334455\nVisit www.shareworks.com/login\n"
                "1d. PROCEEDS $500.00\n1e. COST OR OTHER BASIS OF COVERED SECURITIES $0.00\n"
                "1g. WASH SALE LOSS DISALLOWED $0.00\n"
                "Total Short Term – Noncovered Securities $500.00 $400.00 $0.00\n"
            ),
            "sw_1099.pdf",
        )
        self.assertEqual(sw_1099_res.account_last4, "4455")
        self.assertTrue(any(w["code"] == "noncovered_1099b_trap" for w in sw_1099_res.warnings))

        sw_q = ShareworksQuarterlyParser().parse(
            _pages(
                "STATEMENT For the Period July 1 — September 30, 2026\nMorgan Stanley\nwww.shareworks.com\n"
                "Plan Number: PLAN01\nAccount Number: CS****1001\nOpening Value 10.000\nClosing Value 15.000\nShare Price $52.0000\n",
                "SHARE PURCHASE AND HOLDINGS\n8/16/26 Release 5.000 55.0000\n",
                "STOCK OPTION AND AWARD ACTIVITY\n8/16/26 Release GRNT001 10.000 $275.00 $275.00 $0.00\n8/18/26 RST 54.8000 5.000\n5.000\n",
            ),
            "sw_q.pdf",
        )
        rsu_inc = next(i for i in sw_q.line_items if i.category == "rsu_income")
        self.assertEqual(rsu_inc.amount_cents, 55000)


if __name__ == "__main__":
    unittest.main()
