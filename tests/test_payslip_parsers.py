from __future__ import annotations

from datetime import date
import unittest

from src.parsers.cal_employee_connect import CalEmployeeConnectPayslipParser
from src.parsers.workday_payslip import WorkdayPayslipParser


def _workday_page1_tables() -> list[list[list[str | None]]]:
    """Build 11-table Workday structure for 02/01/2026 - 02/15/2026."""
    # Earnings sum:
    # Current: Salary Pay 6500.00 + GTL 5.00 + Commuter Credits 145.00 = 6650.00
    # YTD: Salary Pay 26000.00 + RSU 12000.00 + Wellbeing 500.00 + Cell Phone 100.00 + GTL 20.00 + Commuter Credits 380.00 = 39000.00
    # Section 125 Pre-Tax:
    # Current: Dental 15.00 + Medical 125.00 + Vision 5.00 + HCRA 55.00 = 200.00
    # YTD: Dental 60.00 + Medical 500.00 + Vision 20.00 + HCRA 220.00 = 800.00
    # 401(k): Current 650.00, YTD 2600.00
    # Pre Tax total: Current 850.00, YTD 3400.00
    # OASDI Taxable Wages: Current = 6650.00 - 200.00 = 6450.00; YTD = 39000.00 - 800.00 = 38200.00
    # Fed/CA Taxable Wages: Current = 6450.00 - 650.00 = 5800.00; YTD = 38200.00 - 2600.00 = 35600.00
    # Employee Taxes:
    # Current: OASDI 399.90 + Medicare 93.53 + Fed 1100.00 + CA 420.00 + CAVDI 76.57 = 2090.00
    # YTD: OASDI 2368.40 + Medicare 553.90 + Fed 8400.00 + CA 3600.00 + NY 180.00 + CAVDI 457.70 = 15560.00
    # Post Tax:
    # Current: ESPP 400.00; YTD: ESPP 1600.00 + RSU Offset 6400.00 = 8000.00
    # Net Pay:
    # Current: 6650.00 - 850.00 - 2090.00 - 400.00 = 3310.00
    # YTD: 39000.00 - 3400.00 - 15560.00 - 8000.00 = 12040.00
    return [
        # Table 0: Header / Employee / Period
        [
            ["Company", "Acme Corp, Inc.", "Pay Period Begin", "02/01/2026"],
            ["Name", "Alice Example", "Pay Period End", "02/15/2026"],
            ["Employee ID", "123456", "Check Date", "02/13/2026"],
        ],
        # Table 1: Summary
        [
            ["Summary", "Current", "YTD"],
            ["Gross Pay", "6,650.00", "39,000.00"],
            ["Pre Tax Deductions", "850.00", "3,400.00"],
            ["Employee Taxes", "2,090.00", "15,560.00"],
            ["Post Tax Deductions", "400.00", "8,000.00"],
            ["Net Pay", "3,310.00", "12,040.00"],
        ],
        # Table 2: Earnings (includes single-number YTD rows with 0 hours/missing current)
        [
            ["Earnings", "Dates", "Hours", "Rate", "Amount", "YTD"],
            ["Salary Pay", "02/01/2026 - 02/15/2026", "86.67", "75.00", "6,500.00", "26,000.00"],
            ["Restricted Stock Units", None, "0", None, None, "12,000.00"],
            ["Wellbeing Reimbursement", None, "0", None, None, "500.00"],
            ["Cell Phone", None, None, None, "100.00", None],
            ["GTL", None, None, None, "5.00", "20.00"],
            ["Commuter Credits (Imputed Income)", None, None, None, "145.00", "380.00"],
            ["Earnings", None, None, None, "6,650.00", "39,000.00"],
        ],
        # Table 3: Employee Taxes (includes single-number Work - NY)
        [
            ["Employee Taxes", "Current", "YTD"],
            ["OASDI", "399.90", "2,368.40"],
            ["Medicare", "93.53", "553.90"],
            ["Federal Withholding", "1,100.00", "8,400.00"],
            ["Work - CA", "420.00", "3,600.00"],
            ["Work - NY", "180.00", None],
            ["CA VDI - CAVDI", "76.57", "457.70"],
            ["Employee Taxes", "2,090.00", "15,560.00"],
        ],
        # Table 4: Pre Tax Deductions
        [
            ["Pre Tax Deductions", "Current", "YTD"],
            ["401(k)", "650.00", "2,600.00"],
            ["Dental Pre-Tax", "15.00", "60.00"],
            ["Medical Pre-Tax", "125.00", "500.00"],
            ["Vision Pre-Tax", "5.00", "20.00"],
            ["Health Care Reimb Acct", "55.00", "220.00"],
            ["Pre Tax Deductions", "850.00", "3,400.00"],
        ],
        # Table 5: Post Tax Deductions
        [
            ["Post Tax Deductions", "Current", "YTD"],
            ["ESPP May Purchase", "400.00", "1,600.00"],
            ["Restricted Stock Unit Offset", "6,400.00", None],
            ["Post Tax Deductions", "400.00", "8,000.00"],
        ],
        # Table 6: Employer Paid Benefits
        [
            ["Employer Paid Benefits", "Current", "YTD"],
            ["401(k) Match", "325.00", "1,300.00"],
            ["401(k) Match True-Up", "750.00", None],
            ["Dental ER", "35.00", "140.00"],
            ["LTD ER", "15.00", "60.00"],
            ["Medical ER", "400.00", "1,600.00"],
            ["Vision ER", "10.00", "40.00"],
            ["Employer Paid Benefits", "785.00", "3,890.00"],
        ],
        # Table 7: Taxable Wages
        [
            ["Taxable Wages", "Current", "YTD"],
            ["OASDI - Taxable Wages", "6,450.00", "38,200.00"],
            ["Medicare - Taxable Wages", "6,450.00", "38,200.00"],
            ["Federal Withholding - Taxable Wages", "5,800.00", "35,600.00"],
            ["Work Taxable Wages - CA", "5,800.00", "35,600.00"],
            ["Work Taxable Wages - NY", "2,400.00", None],
        ],
        # Table 8: Tax Withholding Elections
        [
            ["Withholding", "Marital Status", "Allowances", "Additional Withholding"],
            ["Federal W-4", "Married Filing Jointly", "0", "200.00"],
            ["CA DE-4", "Married", "1", "0.00"],
        ],
        # Table 9: Payment Information
        [
            ["Payment Information", "Account", "Amount"],
            ["Checking ****1234", "Direct Deposit", "3,310.00"],
        ],
        # Table 10: Absence Plans
        [
            ["Absence Plans", "Balance"],
            ["Paid Time Off", "80.00"],
        ],
    ]


def _workday_page2_tables() -> list[list[list[str | None]]]:
    """Build 11-table Workday structure for 02/16/2026 - 02/28/2026."""
    return [
        [
            ["Company", "Acme Corp, Inc.", "Pay Period Begin", "02/16/2026"],
            ["Name", "Alice Example", "Pay Period End", "02/28/2026"],
            ["Employee ID", "123456", "Check Date", "02/27/2026"],
        ],
        [
            ["Summary", "Current", "YTD"],
            ["Gross Pay", "6,505.00", "45,505.00"],
            ["Pre Tax Deductions", "850.00", "4,250.00"],
            ["Employee Taxes", "2,020.00", "17,580.00"],
            ["Post Tax Deductions", "400.00", "8,400.00"],
            ["Net Pay", "3,235.00", "15,275.00"],
        ],
        [
            ["Earnings", "Dates", "Hours", "Rate", "Amount", "YTD"],
            ["Salary Pay", "02/16/2026 - 02/28/2026", "86.67", "75.00", "6,500.00", "32,500.00"],
            ["Restricted Stock Units", None, "0", None, None, "12,000.00"],
            ["Wellbeing Reimbursement", None, "0", None, None, "500.00"],
            ["Cell Phone", None, None, None, "100.00", None],
            ["GTL", None, None, None, "5.00", "25.00"],
            ["Commuter Credits (Imputed Income)", None, "0", None, None, "380.00"],
            ["Earnings", None, None, None, "6,505.00", "45,505.00"],
        ],
        [
            ["Employee Taxes", "Current", "YTD"],
            ["OASDI", "390.91", "2,759.31"],
            ["Medicare", "91.42", "645.32"],
            ["Federal Withholding", "1,060.00", "9,460.00"],
            ["Work - CA", "405.00", "4,005.00"],
            ["Work - NY", "180.00", None],
            ["CA VDI - CAVDI", "72.67", "530.37"],
            ["Employee Taxes", "2,020.00", "17,580.00"],
        ],
        [
            ["Pre Tax Deductions", "Current", "YTD"],
            ["401(k)", "650.00", "3,250.00"],
            ["Dental Pre-Tax", "15.00", "75.00"],
            ["Medical Pre-Tax", "125.00", "625.00"],
            ["Vision Pre-Tax", "5.00", "25.00"],
            ["Health Care Reimb Acct", "55.00", "275.00"],
            ["Pre Tax Deductions", "850.00", "4,250.00"],
        ],
        [
            ["Post Tax Deductions", "Current", "YTD"],
            ["ESPP May Purchase", "400.00", "2,000.00"],
            ["Restricted Stock Unit Offset", "6,400.00", None],
            ["Post Tax Deductions", "400.00", "8,400.00"],
        ],
        [
            ["Employer Paid Benefits", "Current", "YTD"],
            ["401(k) Match", "325.00", "1,625.00"],
            ["401(k) Match True-Up", "750.00", None],
            ["Dental ER", "35.00", "175.00"],
            ["LTD ER", "15.00", "75.00"],
            ["Medical ER", "400.00", "2,000.00"],
            ["Vision ER", "10.00", "50.00"],
            ["Employer Paid Benefits", "785.00", "4,675.00"],
        ],
        [
            ["Taxable Wages", "Current", "YTD"],
            ["OASDI - Taxable Wages", "6,305.00", "44,505.00"],
            ["Medicare - Taxable Wages", "6,305.00", "44,505.00"],
            ["Federal Withholding - Taxable Wages", "5,655.00", "41,255.00"],
            ["Work Taxable Wages - CA", "5,655.00", "41,255.00"],
            ["Work Taxable Wages - NY", "2,400.00", None],
        ],
        [
            ["Withholding", "Marital Status", "Allowances", "Additional Withholding"],
            ["Federal W-4", "Married Filing Jointly", "0", "200.00"],
            ["CA DE-4", "Married", "1", "0.00"],
        ],
        [
            ["Payment Information", "Account", "Amount"],
            ["Checking ****1234", "Direct Deposit", "3,235.00"],
        ],
        [
            ["Absence Plans", "Balance"],
            ["Paid Time Off", "84.00"],
        ],
    ]


class WorkdayPayslipParserTests(unittest.TestCase):
    def setUp(self) -> None:
        self.parser = WorkdayPayslipParser()

    def test_can_parse_detects_workday_and_rejects_others(self) -> None:
        pages = [
            {
                "page_number": 1,
                "raw_text": "Acme Corp, Inc. Pay Period Begin 02/01/2026 Pay Period End 02/15/2026",
                "tables_json": [],
            }
        ]
        self.assertAlmostEqual(self.parser.can_parse(pages, "payslip.pdf"), 0.98)

        # Detection via tables_json only
        table_pages = [
            {
                "page_number": 1,
                "raw_text": "",
                "tables_json": _workday_page1_tables()[:2],
            }
        ]
        self.assertAlmostEqual(self.parser.can_parse(table_pages, "other.pdf"), 0.98)

        # Non-Workday page returns 0.0
        cec_pages = [
            {
                "page_number": 1,
                "raw_text": "CAL EMPLOYEE CONNECT STATE CONTROLLER AGY/UNIT UNIT-101",
                "tables_json": [],
            }
        ]
        self.assertEqual(self.parser.can_parse(cec_pages, "cec.pdf"), 0.0)

    def test_multipage_extraction_single_number_ytd_and_arithmetic_checks(self) -> None:
        pages = [
            {
                "page_number": 1,
                "raw_text": "Acme Corp, Inc.\nPay Period Begin 02/01/2026 Pay Period End 02/15/2026 Check Date 02/13/2026",
                "tables_json": _workday_page1_tables(),
            },
            {
                "page_number": 2,
                "raw_text": "Acme Corp, Inc.\nPay Period Begin 02/16/2026 Pay Period End 02/28/2026 Check Date 02/27/2026",
                "tables_json": _workday_page2_tables(),
            },
        ]
        result = self.parser.parse(pages, "feb_payslips.pdf")

        self.assertEqual(result.parser_name, "workday_payslip")
        self.assertEqual(result.parser_version, "1.0")
        self.assertEqual(result.doc_category, "payslip")
        self.assertEqual(result.doc_owner, "user")
        self.assertEqual(result.institution, "Acme Corp")
        self.assertEqual(result.tax_wrapper, "taxable")
        self.assertEqual(result.tax_year, 2026)
        self.assertEqual(result.suggested_folder_category, "Payslips")
        self.assertEqual(result.suggested_filename, "Payslip - February.pdf")
        self.assertAlmostEqual(result.confidence, 0.98)

        # Metadata checks
        self.assertTrue(result.metadata["ytd_taxes_available"])
        self.assertEqual(result.metadata["pay_frequency"], "semi_monthly")
        self.assertEqual(result.metadata["regular_salary_cents"], 650000)
        self.assertEqual(result.metadata["regular_fed_withholding_cents"], 106000)
        self.assertEqual(result.metadata["regular_ca_withholding_cents"], 40500)
        self.assertIn("withholding_elections", result.metadata)
        self.assertTrue(len(result.metadata["withholding_elections"]) >= 2)

        # Page 1 single-number YTD rows MUST NOT emit period rows (current=0)
        p1_rsu = [
            li for li in result.line_items
            if li.page_number == 1 and li.label == "Restricted Stock Units"
        ]
        self.assertEqual(len(p1_rsu), 1)
        self.assertEqual(p1_rsu[0].amount_scope, "ytd")
        self.assertEqual(p1_rsu[0].amount_cents, 1200000)
        self.assertEqual(p1_rsu[0].category, "rsu_income")
        self.assertTrue(p1_rsu[0].taxable_fed)
        self.assertTrue(p1_rsu[0].taxable_ca)
        self.assertTrue(p1_rsu[0].taxable_fica)
        self.assertEqual(p1_rsu[0].pay_period_start, date(2026, 2, 1))
        self.assertEqual(p1_rsu[0].pay_period_end, date(2026, 2, 15))
        self.assertEqual(p1_rsu[0].statement_date, date(2026, 2, 13))

        p1_cell = [li for li in result.line_items if li.page_number == 1 and li.label == "Cell Phone"]
        self.assertEqual(len(p1_cell), 1)
        self.assertEqual(p1_cell[0].amount_scope, "ytd")
        self.assertEqual(p1_cell[0].amount_cents, 10000)
        self.assertEqual(p1_cell[0].category, "wage_regular")

        p1_ny_tax = [li for li in result.line_items if li.page_number == 1 and li.label == "Work - NY"]
        self.assertEqual(len(p1_ny_tax), 1)
        self.assertEqual(p1_ny_tax[0].amount_scope, "ytd")
        self.assertEqual(p1_ny_tax[0].amount_cents, 18000)
        self.assertEqual(p1_ny_tax[0].category, "withholding_ny")

        p1_rsu_offset = [
            li for li in result.line_items
            if li.page_number == 1 and li.label == "Restricted Stock Unit Offset"
        ]
        self.assertEqual(len(p1_rsu_offset), 1)
        self.assertEqual(p1_rsu_offset[0].amount_scope, "ytd")
        self.assertEqual(p1_rsu_offset[0].amount_cents, 640000)
        self.assertEqual(p1_rsu_offset[0].category, "posttax_deduction")

        p1_true_up = [
            li for li in result.line_items
            if li.page_number == 1 and li.label == "401(k) Match True-Up"
        ]
        self.assertEqual(len(p1_true_up), 1)
        self.assertEqual(p1_true_up[0].amount_scope, "ytd")
        self.assertEqual(p1_true_up[0].amount_cents, 75000)
        self.assertEqual(p1_true_up[0].category, "employer_benefit_nontaxable")
        self.assertFalse(p1_true_up[0].taxable_fed)
        self.assertFalse(p1_true_up[0].taxable_ca)
        self.assertFalse(p1_true_up[0].taxable_ny)
        self.assertFalse(p1_true_up[0].taxable_fica)

        # Check 401(k) vs Sec125 vs Taxable Wages NY
        p2_401k_period = [
            li for li in result.line_items
            if li.page_number == 2 and li.label == "401(k)" and li.amount_scope == "period"
        ]
        self.assertEqual(len(p2_401k_period), 1)
        self.assertEqual(p2_401k_period[0].category, "pretax_401k")
        self.assertFalse(p2_401k_period[0].taxable_fed)
        self.assertFalse(p2_401k_period[0].taxable_ca)
        self.assertTrue(p2_401k_period[0].taxable_fica)
        self.assertEqual(p2_401k_period[0].pay_period_start, date(2026, 2, 16))
        self.assertEqual(p2_401k_period[0].pay_period_end, date(2026, 2, 28))
        self.assertEqual(p2_401k_period[0].statement_date, date(2026, 2, 27))

        p1_ny_wages = [
            li for li in result.line_items
            if li.page_number == 1 and li.label == "Work Taxable Wages - NY"
        ]
        self.assertEqual(len(p1_ny_wages), 1)
        self.assertEqual(p1_ny_wages[0].amount_scope, "ytd")
        self.assertEqual(p1_ny_wages[0].category, "taxable_wages_ny")
        self.assertTrue(p1_ny_wages[0].taxable_ny)

        # Arithmetic checks must all pass across both pages
        self.assertTrue(len(result.arithmetic_checks) >= 8)
        for chk in result.arithmetic_checks:
            self.assertTrue(chk["passed"], f"Failed arithmetic check: {chk}")

        # Every emitted line item has a plain-English explanation
        for li in result.line_items:
            self.assertTrue(li.explanation.strip(), f"Missing explanation on {li.label}")

    def test_single_period_suggested_filename_and_hsa_and_label_mapping(self) -> None:
        tables = _workday_page1_tables()
        # Add HSA pre-tax deduction to verify CA-taxable rule
        tables[4] = [
            ["Pre Tax Deductions", "Current", "YTD"],
            ["401(k)", "650.00", "2,600.00"],
            ["HSA", "100.00", "300.00"],
            ["Dental Pre-Tax", "15.00", "60.00"],
            ["Medical Pre-Tax", "125.00", "500.00"],
            ["Vision Pre-Tax", "5.00", "20.00"],
            ["Health Care Reimb Acct", "55.00", "220.00"],
            ["Pre Tax Deductions", "950.00", "3,700.00"],
        ]
        pages = [
            {
                "page_number": 1,
                "raw_text": "Acme Corp, Inc.",
                "tables_json": tables,
            }
        ]
        mappings = [
            {
                "id": 42,
                "institution": "Acme Corp",
                "raw_label": "Wellbeing Reimbursement",
                "mapped_category": "wage_imputed",
                "taxable_fed": True,
                "taxable_ca": True,
                "taxable_ny": False,
                "taxable_fica": True,
                "explanation": "Custom override for wellbeing stipend",
            }
        ]
        result = self.parser.parse(pages, "single.pdf", label_mappings=mappings)
        self.assertEqual(result.suggested_filename, "Payslip - February 15.pdf")

        hsa_items = [li for li in result.line_items if li.label == "HSA"]
        self.assertEqual(len(hsa_items), 2)
        for item in hsa_items:
            self.assertEqual(item.category, "pretax_hsa")
            self.assertFalse(item.taxable_fed)
            self.assertTrue(item.taxable_ca)
            self.assertFalse(item.taxable_fica)

        wb = [li for li in result.line_items if li.label == "Wellbeing Reimbursement"]
        self.assertEqual(len(wb), 1)
        self.assertEqual(wb[0].category, "wage_imputed")
        self.assertEqual(wb[0].source_metadata.get("custom_label_mapping_id"), 42)
        self.assertEqual(wb[0].explanation, "Custom override for wellbeing stipend")

    def test_text_fallback_when_tables_json_missing(self) -> None:
        raw_text = "\n".join(
            [
                "Acme Corp, Inc.",
                "Name Alice Example",
                "Pay Period Begin 03/01/2026",
                "Pay Period End 03/15/2026",
                "Check Date 03/13/2026",
                "Summary Current YTD",
                "Gross Pay 6,500.00 52,005.00",
                "Pre Tax Deductions 850.00 5,100.00",
                "Employee Taxes 2,020.00 19,600.00",
                "Post Tax Deductions 400.00 8,800.00",
                "Net Pay 3,230.00 18,505.00",
                "Earnings",
                "Salary Pay 03/01/2026 - 03/15/2026 86.67 75.00 6,500.00 39,000.00",
                "Restricted Stock Units 0 12,000.00",
                "Earnings 6,500.00 52,005.00",
                "Employee Taxes",
                "OASDI 390.60 3,149.91",
                "Medicare 91.35 736.67",
                "Federal Withholding 1,060.00 10,520.00",
                "Work - CA 405.00 4,410.00",
                "Work - NY 180.00",
                "CA VDI - CAVDI 73.05 603.42",
                "Employee Taxes 2,020.00 19,600.00",
                "Pre Tax Deductions",
                "401(k) 650.00 3,900.00",
                "Medical Pre-Tax 200.00 1,200.00",
                "Pre Tax Deductions 850.00 5,100.00",
                "Taxable Wages",
                "OASDI - Taxable Wages 6,300.00 50,805.00",
                "Federal Withholding - Taxable Wages 5,650.00 46,905.00",
                "Work Taxable Wages - CA 5,650.00 46,905.00",
            ]
        )
        pages = [{"page_number": 1, "raw_text": raw_text, "tables_json": []}]
        result = self.parser.parse(pages, "march15.pdf")
        self.assertEqual(result.suggested_filename, "Payslip - March 15.pdf")
        self.assertEqual(result.metadata["regular_salary_cents"], 650000)
        ny_tax = [li for li in result.line_items if li.label == "Work - NY"]
        self.assertEqual(len(ny_tax), 1)
        self.assertEqual(ny_tax[0].amount_scope, "ytd")
        self.assertEqual(ny_tax[0].amount_cents, 18000)


class CalEmployeeConnectPayslipParserTests(unittest.TestCase):
    def setUp(self) -> None:
        self.parser = CalEmployeeConnectPayslipParser()

    def test_can_parse_detects_cec_and_rejects_workday(self) -> None:
        self.assertAlmostEqual(
            self.parser.can_parse(
                [{"page_number": 1, "raw_text": "CAL EMPLOYEE CONNECT\nAGY/UNIT UNIT-101", "tables_json": []}],
                "cec.pdf",
            ),
            0.98,
        )
        self.assertAlmostEqual(
            self.parser.can_parse(
                [{"page_number": 1, "raw_text": "STATE CONTROLLER\nAGY/UNIT UNIT-102 PAY PERIOD 09/26", "tables_json": []}],
                "sco.pdf",
            ),
            0.98,
        )
        self.assertEqual(
            self.parser.can_parse(
                [{"page_number": 1, "raw_text": "Acme Corp, Inc. Pay Period Begin 02/01/2026", "tables_json": []}],
                "workday.pdf",
            ),
            0.0,
        )

    def test_parse_jan_2026_unit101_payslip_with_casdi_and_trailing_minus(self) -> None:
        # Gross: 9200.00 + 150.00 = 9350.00
        # Pre-tax: 750.00 + 50.00 + 10.00 - 10.00 = 800.00
        # Taxable gross: 9350.00 - 800.00 = 8550.00
        # Deductions: 3100.00, net: 6250.00
        raw_text = "\n".join(
            [
                "CAL EMPLOYEE CONNECT",
                "STATE CONTROLLER, CALIFORNIA",
                "AGY/UNIT UNIT-101 PAY PERIOD 01/26",
                "TAX YEAR 26 ISSUE DATE 01/30/26",
                "ST M00 FD M00 ADTL 400.00",
                "B EXAMPLE",
                "GROSS PAY TAXABLE GROSS TOTAL DEDUCTIONS NET PAY",
                "9350.00 8550.00 3100.00 6250.00",
                "18700.00",
                "REGULAR 9200.00 FEDERAL TAX 950.00",
                "FLEX CASH 150.00 STATE TAX 420.00",
                "OVERTIME .00",
                "*RETIREMENT 750.00",
                "FED TAX ADJ 400.00",
                "*PARKING 50.00",
                "*VISION-VSP 10.00",
                "*BENEFITAMT 10.00-",
                "CASDI 110.00",
                "SEIU1000D 75.00",
                "FE ADM CHG 1.00",
                "EMPLOYER CONTRIBUTIONS",
                "RETIREMNT SOC SEC HLTH/FLEX",
                "2800.00 580.00 700.00",
                "MEDICARE VISION LIFE INS",
                "135.00 10.00 0.00",
            ]
        )
        pages = [{"page_number": 1, "raw_text": raw_text, "tables_json": []}]
        result = self.parser.parse(pages, "2026-01-30.pdf")

        self.assertEqual(result.parser_name, "cal_employee_connect")
        self.assertEqual(result.doc_category, "payslip")
        self.assertEqual(result.doc_owner, "spouse")
        self.assertEqual(result.institution, "Cal Employee Connect")
        self.assertEqual(result.tax_wrapper, "taxable")
        self.assertEqual(result.tax_year, 2026)
        self.assertEqual(result.suggested_folder_category, "Payslips")
        self.assertEqual(result.suggested_filename, "Payslip - January.pdf")

        self.assertFalse(result.metadata["ytd_taxes_available"])
        self.assertEqual(result.metadata["ytd_gross_cents"], 1870000)
        self.assertEqual(result.metadata["gross_cents"], 935000)
        self.assertEqual(result.metadata["pay_period_label"], "01/26")
        self.assertEqual(result.metadata["agency_unit"], "UNIT-101")
        self.assertEqual(result.metadata["pay_frequency"], "monthly")
        self.assertIn("withholding_elections", result.metadata)

        by_label = {li.label: li for li in result.line_items}
        self.assertNotIn("OVERTIME", by_label)

        self.assertEqual(by_label["REGULAR"].category, "wage_regular")
        self.assertEqual(by_label["REGULAR"].amount_cents, 920000)
        self.assertEqual(by_label["REGULAR"].pay_period_start, date(2026, 1, 1))
        self.assertEqual(by_label["REGULAR"].pay_period_end, date(2026, 1, 31))
        self.assertEqual(by_label["REGULAR"].statement_date, date(2026, 1, 30))

        self.assertEqual(by_label["FLEX CASH"].category, "wage_regular")
        self.assertEqual(by_label["FLEX CASH"].amount_cents, 15000)

        self.assertEqual(by_label["*RETIREMENT"].category, "pretax_401k")
        self.assertFalse(by_label["*RETIREMENT"].taxable_fed)
        self.assertFalse(by_label["*RETIREMENT"].taxable_ca)
        self.assertTrue(by_label["*RETIREMENT"].taxable_fica)

        self.assertEqual(by_label["*PARKING"].category, "pretax_commuter")
        self.assertFalse(by_label["*PARKING"].taxable_fed)
        self.assertTrue(by_label["*PARKING"].taxable_ca)
        self.assertFalse(by_label["*PARKING"].taxable_fica)

        self.assertEqual(by_label["*VISION-VSP"].category, "pretax_sec125")
        self.assertEqual(by_label["*VISION-VSP"].amount_cents, 1000)
        self.assertEqual(by_label["*BENEFITAMT"].category, "pretax_sec125")
        self.assertEqual(by_label["*BENEFITAMT"].amount_cents, -1000)

        self.assertEqual(by_label["FEDERAL TAX"].category, "withholding_fed")
        self.assertEqual(by_label["FED TAX ADJ"].category, "withholding_fed_extra")
        self.assertEqual(by_label["FED TAX ADJ"].explanation, "Extra Federal withholding per W-4 Step 4(c)")
        self.assertEqual(by_label["STATE TAX"].category, "withholding_ca")
        self.assertEqual(by_label["CASDI"].category, "withholding_casdi")
        self.assertEqual(by_label["SEIU1000D"].category, "posttax_deduction")
        self.assertEqual(by_label["FE ADM CHG"].category, "posttax_deduction")

        self.assertEqual(by_label["Taxable Gross (Federal)"].category, "taxable_wages_fed")
        self.assertEqual(by_label["Taxable Gross (Federal)"].amount_cents, 855000)

        # Employer contributions
        self.assertEqual(by_label["ER RETIREMNT"].category, "employer_benefit_nontaxable")
        self.assertEqual(by_label["ER RETIREMNT"].amount_cents, 280000)
        self.assertFalse(by_label["ER RETIREMNT"].taxable_fed)
        self.assertFalse(by_label["ER RETIREMNT"].taxable_ca)
        self.assertFalse(by_label["ER RETIREMNT"].taxable_fica)
        self.assertEqual(by_label["ER MEDICARE"].amount_cents, 13500)

        # Arithmetic checks
        check_names = {c["check_name"]: c for c in result.arithmetic_checks}
        self.assertTrue(check_names["gross_minus_pretax_equals_taxable_gross"]["passed"])
        self.assertTrue(check_names["gross_minus_deductions_equals_net_pay"]["passed"])

    def test_parse_sep_2026_unit102_without_casdi_and_coben_cash(self) -> None:
        # 9850.00 - 800.00 == 9050.00
        raw_text = "\n".join(
            [
                "CAL EMPLOYEE CONNECT",
                "STATE CONTROLLER, CALIFORNIA",
                "AGY/UNIT UNIT-102 PAY PERIOD 09/26",
                "TAX YEAR 26 ISSUE DATE 09/30/26",
                "ST M00 FD M00",
                "BOB EXAMPLE",
                "9850.00 9050.00 3450.00 6400.00",
                "88650.00",
                "REGULAR 9700.00 FEDERAL TAX 1120.00",
                "COBEN CASH 150.00 STATE TAX 480.00",
                "*RETIREMENT 750.00",
                "*PARKING 50.00",
                "SOC SEC 610.70 MEDICARE 142.83",
                "EMPLOYER CONTRIBUTIONS",
                "RETIREMNT SOC SEC HLTH/FLEX",
                "3000.00 610.70 750.00",
                "MEDICARE VISION LIFE INS",
                "142.83 10.00 15.00",
            ]
        )
        pages = [{"page_number": 1, "raw_text": raw_text, "tables_json": []}]
        result = self.parser.parse(pages, "sep.pdf")

        self.assertEqual(result.suggested_filename, "Payslip - September.pdf")
        self.assertEqual(result.metadata["agency_unit"], "UNIT-102")
        self.assertEqual(result.metadata["ytd_gross_cents"], 8865000)
        by_label = {li.label: li for li in result.line_items}
        self.assertEqual(by_label["COBEN CASH"].category, "wage_regular")
        self.assertEqual(by_label["SOC SEC"].category, "withholding_oasdi")
        self.assertEqual(by_label["MEDICARE"].category, "withholding_medicare")

        # Informational note when CASDI is absent in UNIT-102
        self.assertTrue(
            any(w.get("code") == "casdi_absent" for w in result.warnings),
            f"Expected casdi_absent informational warning, got {result.warnings}",
        )
        for chk in result.arithmetic_checks:
            self.assertTrue(chk["passed"], f"Failed check: {chk}")

    def test_december_prior_year_period_filename_and_label_mapping(self) -> None:
        raw_text = "\n".join(
            [
                "CAL EMPLOYEE CONNECT",
                "AGY/UNIT UNIT-101 PAY PERIOD 12/25",
                "TAX YEAR 26 ISSUE DATE 01/02/26",
                "ST M00 FD M00",
                "B EXAMPLE",
                "9350.00 8550.00 3100.00 6250.00",
                "9350.00",
                "REGULAR 9350.00 FEDERAL TAX 950.00",
                "*RETIREMENT 800.00 STATE TAX 420.00",
            ]
        )
        mappings = [
            {
                "id": 99,
                "institution": "Cal Employee Connect",
                "raw_label": "REGULAR",
                "mapped_category": "wage_regular",
                "taxable_fed": True,
                "taxable_ca": True,
                "taxable_ny": False,
                "taxable_fica": True,
                "explanation": "Base civil service salary",
            }
        ]
        pages = [{"page_number": 1, "raw_text": raw_text, "tables_json": []}]
        result = self.parser.parse(pages, "dec25_jan26.pdf", label_mappings=mappings)
        self.assertEqual(result.tax_year, 2026)
        self.assertEqual(result.suggested_filename, "Payslip - December (2025 Period).pdf")
        reg = next(li for li in result.line_items if li.label == "REGULAR")
        self.assertEqual(reg.pay_period_start, date(2025, 12, 1))
        self.assertEqual(reg.pay_period_end, date(2025, 12, 31))
        self.assertEqual(reg.statement_date, date(2026, 1, 2))
        self.assertEqual(reg.source_metadata.get("custom_label_mapping_id"), 99)
        self.assertEqual(reg.explanation, "Base civil service salary")


class WorkdayRealPdfplumberTableShapeTests(unittest.TestCase):
    def test_parses_packed_multiline_pdfplumber_tables_and_column_summary(self) -> None:
        parser = WorkdayPayslipParser()
        tables = [
            [["Name", "Company", "Employee ID", "Pay Period Begin", "Pay Period End", "Check Date"],
             ["Alice Example", "Acme Corp, Inc.", "EMP001", "02/16/2026", "02/28/2026", "02/27/2026"]],
            [["", "Hours Worked", "Gross Pay", "Pre Tax Deductions", "Employee Taxes", "Post Tax Deductions", "Net Pay"],
             ["Current", "86.67", "6,500.00", "845.00", "2,080.00", "400.00", "3,175.00"],
             ["YTD", "346.68", "38,500.00", "3,380.00", "15,560.00", "8,000.00", "11,560.00"]],
            [["Earnings", None], ["Description", "Dates"],
             ["Cell Phone 0 100.00\nGTL 02/16/2026 - 02/28/2026 0 0 10.00 40.00\nRestricted Stock Units 0 12,000.00\nSalary Pay 02/16/2026 - 02/28/2026 86.67 6500 6,500.00 26,000.00\nCommuter Credits (Imputed Income) 0 200.00\nWellbeing Reimbursement 0 500.00", None],
             ["Earnings 6,510.00 38,840.00", None]],
            [["Employee Taxes"], ["Description Amount YTD"],
             ["OASDI 391.22 2,359.72\nMedicare 91.50 551.87\nFederal Withholding 1,100.00 8,400.00\nWork - CA 420.00 3,600.00\nWork - NY 180.00\nCA VDI - CAVDI 77.28 468.41"],
             ["Employee Taxes 2,080.00 15,560.00"]],
            [["Pre Tax Deductions"], ["Description Amount YTD"],
             ["401(k) 650.00 2,600.00\nDental Pre-Tax 15.00 60.00\nHealth Care Reimb Acct 50.00 200.00\nMedical Pre-Tax 125.00 500.00\nVision Pre-Tax 5.00 20.00"],
             ["Pre Tax Deductions 845.00 3,380.00"]],
            [["Post Tax Deductions"], ["Description Amount YTD"],
             ["ESPP May Purchase 400.00 1,600.00\nRestricted Stock Unit Offset 6,400.00"],
             ["Post Tax Deductions 400.00 8,000.00"]],
            [["Employer Paid Benefits"], ["Description Amount YTD"],
             ["401(k) Match True-Up 750.00\n401(k) Match 325.00 1,300.00"],
             ["Employer Paid Benefits 325.00 2,050.00"]],
            [["Taxable Wages"], ["Description Amount YTD"],
             ["OASDI - Taxable Wages 6,315.00 38,060.00\nMedicare - Taxable Wages 6,315.00 38,060.00\nFederal Withholding - Taxable Wages 5,665.00 35,460.00\nWork Taxable Wages - CA 5,665.00 35,460.00\nWork Taxable Wages - NY 0.00 2,400.00"]],
        ]
        res = parser.parse([{"page_number": 2, "raw_text": "Acme Corp, Inc.", "tables_json": tables}], "workday.pdf")
        self.assertGreater(len(res.line_items), 30)
        self.assertTrue(all(chk["passed"] for chk in res.arithmetic_checks), res.arithmetic_checks)
        ny_wh = [i for i in res.line_items if i.category == "withholding_ny" and i.amount_scope == "ytd"]
        self.assertEqual(ny_wh[0].amount_cents, 18000)
        fed_wages = [i for i in res.line_items if i.category == "taxable_wages_fed" and i.amount_scope == "ytd"]
        self.assertEqual(fed_wages[0].amount_cents, 3546000)


if __name__ == "__main__":
    unittest.main()
