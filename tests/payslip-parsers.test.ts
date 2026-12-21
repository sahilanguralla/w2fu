import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DocumentPageRecord, LabelMappingRecord, PdfTable } from '../shared/types.js';
import { inferOwnerFromText } from '../src/account-registry.js';
import { CalEmployeeConnectPayslipParser } from '../src/parsers/cal-employee-connect.js';
import { WorkdayPayslipParser } from '../src/parsers/workday-payslip.js';

function workdayPage1Tables(): PdfTable[] {
  return [
    [
      ['Company', 'Acme Corp, Inc.', 'Pay Period Begin', '02/01/2026'],
      ['Name', 'Alice Example', 'Pay Period End', '02/15/2026'],
      ['Employee ID', '123456', 'Check Date', '02/13/2026'],
    ],
    [
      ['Summary', 'Current', 'YTD'],
      ['Gross Pay', '6,650.00', '39,000.00'],
      ['Pre Tax Deductions', '850.00', '3,400.00'],
      ['Employee Taxes', '2,090.00', '15,560.00'],
      ['Post Tax Deductions', '400.00', '8,000.00'],
      ['Net Pay', '3,310.00', '12,040.00'],
    ],
    [
      ['Earnings', 'Dates', 'Hours', 'Rate', 'Amount', 'YTD'],
      ['Salary Pay', '02/01/2026 - 02/15/2026', '86.67', '75.00', '6,500.00', '26,000.00'],
      ['Restricted Stock Units', null, '0', null, null, '12,000.00'],
      ['Wellbeing Reimbursement', null, '0', null, null, '500.00'],
      ['Cell Phone', null, null, null, '100.00', null],
      ['GTL', null, null, null, '5.00', '20.00'],
      ['Commuter Credits (Imputed Income)', null, null, null, '145.00', '380.00'],
      ['Earnings', null, null, null, '6,650.00', '39,000.00'],
    ],
    [
      ['Employee Taxes', 'Current', 'YTD'],
      ['OASDI', '399.90', '2,368.40'],
      ['Medicare', '93.53', '553.90'],
      ['Federal Withholding', '1,100.00', '8,400.00'],
      ['Work - CA', '420.00', '3,600.00'],
      ['Work - NY', '180.00', null],
      ['CA VDI - CAVDI', '76.57', '457.70'],
      ['Employee Taxes', '2,090.00', '15,560.00'],
    ],
    [
      ['Pre Tax Deductions', 'Current', 'YTD'],
      ['401(k)', '650.00', '2,600.00'],
      ['Dental Pre-Tax', '15.00', '60.00'],
      ['Medical Pre-Tax', '125.00', '500.00'],
      ['Vision Pre-Tax', '5.00', '20.00'],
      ['Health Care Reimb Acct', '55.00', '220.00'],
      ['Pre Tax Deductions', '850.00', '3,400.00'],
    ],
    [
      ['Post Tax Deductions', 'Current', 'YTD'],
      ['ESPP May Purchase', '400.00', '1,600.00'],
      ['Restricted Stock Unit Offset', '6,400.00', null],
      ['Post Tax Deductions', '400.00', '8,000.00'],
    ],
    [
      ['Employer Paid Benefits', 'Current', 'YTD'],
      ['401(k) Match', '325.00', '1,300.00'],
      ['401(k) Match True-Up', '750.00', null],
      ['Dental ER', '35.00', '140.00'],
      ['LTD ER', '15.00', '60.00'],
      ['Medical ER', '400.00', '1,600.00'],
      ['Vision ER', '10.00', '40.00'],
      ['Employer Paid Benefits', '785.00', '3,890.00'],
    ],
    [
      ['Taxable Wages', 'Current', 'YTD'],
      ['OASDI - Taxable Wages', '6,450.00', '38,200.00'],
      ['Medicare - Taxable Wages', '6,450.00', '38,200.00'],
      ['Federal Withholding - Taxable Wages', '5,800.00', '35,600.00'],
      ['Work Taxable Wages - CA', '5,800.00', '35,600.00'],
      ['Work Taxable Wages - NY', '2,400.00', null],
    ],
    [
      ['Withholding', 'Marital Status', 'Allowances', 'Additional Withholding'],
      ['Federal W-4', 'Married Filing Jointly', '0', '200.00'],
      ['CA DE-4', 'Married', '1', '0.00'],
    ],
    [
      ['Payment Information', 'Account', 'Amount'],
      ['Checking ****1234', 'Direct Deposit', '3,310.00'],
    ],
    [
      ['Absence Plans', 'Balance'],
      ['Paid Time Off', '80.00'],
    ],
  ];
}

function workdayPage2Tables(): PdfTable[] {
  return [
    [
      ['Company', 'Acme Corp, Inc.', 'Pay Period Begin', '02/16/2026'],
      ['Name', 'Alice Example', 'Pay Period End', '02/28/2026'],
      ['Employee ID', '123456', 'Check Date', '02/27/2026'],
    ],
    [
      ['Summary', 'Current', 'YTD'],
      ['Gross Pay', '6,505.00', '45,505.00'],
      ['Pre Tax Deductions', '850.00', '4,250.00'],
      ['Employee Taxes', '2,020.00', '17,580.00'],
      ['Post Tax Deductions', '400.00', '8,400.00'],
      ['Net Pay', '3,235.00', '15,275.00'],
    ],
    [
      ['Earnings', 'Dates', 'Hours', 'Rate', 'Amount', 'YTD'],
      ['Salary Pay', '02/16/2026 - 02/28/2026', '86.67', '75.00', '6,500.00', '32,500.00'],
      ['Restricted Stock Units', null, '0', null, null, '12,000.00'],
      ['Wellbeing Reimbursement', null, '0', null, null, '500.00'],
      ['Cell Phone', null, null, null, '100.00', null],
      ['GTL', null, null, null, '5.00', '25.00'],
      ['Commuter Credits (Imputed Income)', null, '0', null, null, '380.00'],
      ['Earnings', null, null, null, '6,505.00', '45,505.00'],
    ],
    [
      ['Employee Taxes', 'Current', 'YTD'],
      ['OASDI', '390.91', '2,759.31'],
      ['Medicare', '91.42', '645.32'],
      ['Federal Withholding', '1,060.00', '9,460.00'],
      ['Work - CA', '405.00', '4,005.00'],
      ['Work - NY', '180.00', null],
      ['CA VDI - CAVDI', '72.67', '530.37'],
      ['Employee Taxes', '2,020.00', '17,580.00'],
    ],
    [
      ['Pre Tax Deductions', 'Current', 'YTD'],
      ['401(k)', '650.00', '3,250.00'],
      ['Dental Pre-Tax', '15.00', '75.00'],
      ['Medical Pre-Tax', '125.00', '625.00'],
      ['Vision Pre-Tax', '5.00', '25.00'],
      ['Health Care Reimb Acct', '55.00', '275.00'],
      ['Pre Tax Deductions', '850.00', '4,250.00'],
    ],
    [
      ['Post Tax Deductions', 'Current', 'YTD'],
      ['ESPP May Purchase', '400.00', '2,000.00'],
      ['Restricted Stock Unit Offset', '6,400.00', null],
      ['Post Tax Deductions', '400.00', '8,400.00'],
    ],
    [
      ['Employer Paid Benefits', 'Current', 'YTD'],
      ['401(k) Match', '325.00', '1,625.00'],
      ['401(k) Match True-Up', '750.00', null],
      ['Dental ER', '35.00', '175.00'],
      ['LTD ER', '15.00', '75.00'],
      ['Medical ER', '400.00', '2,000.00'],
      ['Vision ER', '10.00', '50.00'],
      ['Employer Paid Benefits', '785.00', '4,675.00'],
    ],
    [
      ['Taxable Wages', 'Current', 'YTD'],
      ['OASDI - Taxable Wages', '6,305.00', '44,505.00'],
      ['Medicare - Taxable Wages', '6,305.00', '44,505.00'],
      ['Federal Withholding - Taxable Wages', '5,655.00', '41,255.00'],
      ['Work Taxable Wages - CA', '5,655.00', '41,255.00'],
      ['Work Taxable Wages - NY', '2,400.00', null],
    ],
    [
      ['Withholding', 'Marital Status', 'Allowances', 'Additional Withholding'],
      ['Federal W-4', 'Married Filing Jointly', '0', '200.00'],
      ['CA DE-4', 'Married', '1', '0.00'],
    ],
    [
      ['Payment Information', 'Account', 'Amount'],
      ['Checking ****1234', 'Direct Deposit', '3,235.00'],
    ],
    [
      ['Absence Plans', 'Balance'],
      ['Paid Time Off', '84.00'],
    ],
  ];
}

describe('WorkdayPayslipParserTests', () => {
  const parser = new WorkdayPayslipParser();

  it('can_parse detects workday and rejects others', () => {
    const pages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text: 'Acme Corp, Inc. Pay Period Begin 02/01/2026 Pay Period End 02/15/2026',
        tables_json: [],
      },
    ];
    assert.ok(Math.abs(parser.canParse(pages, 'payslip.pdf') - 0.98) < 1e-6);

    const tablePages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text: '',
        tables_json: workdayPage1Tables().slice(0, 2),
      },
    ];
    assert.ok(Math.abs(parser.canParse(tablePages, 'other.pdf') - 0.98) < 1e-6);

    const cecPages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text: 'CAL EMPLOYEE CONNECT STATE CONTROLLER AGY/UNIT UNIT-101',
        tables_json: [],
      },
    ];
    assert.equal(parser.canParse(cecPages, 'cec.pdf'), 0.0);
  });

  it('multipage extraction single number ytd and arithmetic checks', () => {
    const pages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text:
          'Acme Corp, Inc.\nPay Period Begin 02/01/2026 Pay Period End 02/15/2026 Check Date 02/13/2026',
        tables_json: workdayPage1Tables(),
      },
      {
        page_number: 2,
        raw_text:
          'Acme Corp, Inc.\nPay Period Begin 02/16/2026 Pay Period End 02/28/2026 Check Date 02/27/2026',
        tables_json: workdayPage2Tables(),
      },
    ];
    const result = parser.parse(pages, 'feb_payslips.pdf');

    assert.equal(result.parserName, 'workday_payslip');
    assert.equal(result.parserVersion, '1.0');
    assert.equal(result.docCategory, 'payslip');
    assert.equal(result.docOwner, 'user');
    assert.equal(result.institution, 'Acme Corp');
    assert.equal(result.taxWrapper, 'taxable');
    assert.equal(result.taxYear, 2026);
    assert.equal(result.suggestedFolderCategory, 'Payslips');
    assert.equal(result.suggestedFilename, 'Payslip - February.pdf');
    assert.ok(Math.abs(result.confidence - 0.98) < 1e-6);

    assert.equal(result.metadata['ytd_taxes_available'], true);
    assert.equal(result.metadata['pay_frequency'], 'semi_monthly');
    assert.equal(result.metadata['regular_salary_cents'], 650000);
    assert.equal(result.metadata['regular_fed_withholding_cents'], 106000);
    assert.equal(result.metadata['regular_ca_withholding_cents'], 40500);
    assert.ok('withholding_elections' in result.metadata);
    assert.ok((result.metadata['withholding_elections'] as unknown[]).length >= 2);

    const p1Rsu = result.lineItems.filter(
      (li) => li.pageNumber === 1 && li.label === 'Restricted Stock Units',
    );
    assert.equal(p1Rsu.length, 1);
    assert.equal(p1Rsu[0]!.amountScope, 'ytd');
    assert.equal(p1Rsu[0]!.amountCents, 1200000);
    assert.equal(p1Rsu[0]!.category, 'rsu_income');
    assert.equal(p1Rsu[0]!.taxableFed, true);
    assert.equal(p1Rsu[0]!.taxableCa, true);
    assert.equal(p1Rsu[0]!.taxableFica, true);
    assert.equal(p1Rsu[0]!.payPeriodStart, '2026-02-01');
    assert.equal(p1Rsu[0]!.payPeriodEnd, '2026-02-15');
    assert.equal(p1Rsu[0]!.statementDate, '2026-02-13');

    const p1Cell = result.lineItems.filter(
      (li) => li.pageNumber === 1 && li.label === 'Cell Phone',
    );
    assert.equal(p1Cell.length, 1);
    assert.equal(p1Cell[0]!.amountScope, 'ytd');
    assert.equal(p1Cell[0]!.amountCents, 10000);
    assert.equal(p1Cell[0]!.category, 'wage_regular');

    const p1NyTax = result.lineItems.filter(
      (li) => li.pageNumber === 1 && li.label === 'Work - NY',
    );
    assert.equal(p1NyTax.length, 1);
    assert.equal(p1NyTax[0]!.amountScope, 'ytd');
    assert.equal(p1NyTax[0]!.amountCents, 18000);
    assert.equal(p1NyTax[0]!.category, 'withholding_ny');

    const p1RsuOffset = result.lineItems.filter(
      (li) => li.pageNumber === 1 && li.label === 'Restricted Stock Unit Offset',
    );
    assert.equal(p1RsuOffset.length, 1);
    assert.equal(p1RsuOffset[0]!.amountScope, 'ytd');
    assert.equal(p1RsuOffset[0]!.amountCents, 640000);
    assert.equal(p1RsuOffset[0]!.category, 'posttax_deduction');

    const p1TrueUp = result.lineItems.filter(
      (li) => li.pageNumber === 1 && li.label === '401(k) Match True-Up',
    );
    assert.equal(p1TrueUp.length, 1);
    assert.equal(p1TrueUp[0]!.amountScope, 'ytd');
    assert.equal(p1TrueUp[0]!.amountCents, 75000);
    assert.equal(p1TrueUp[0]!.category, 'employer_benefit_nontaxable');
    assert.equal(p1TrueUp[0]!.taxableFed, false);
    assert.equal(p1TrueUp[0]!.taxableCa, false);
    assert.equal(p1TrueUp[0]!.taxableNy, false);
    assert.equal(p1TrueUp[0]!.taxableFica, false);

    const p2_401kPeriod = result.lineItems.filter(
      (li) => li.pageNumber === 2 && li.label === '401(k)' && li.amountScope === 'period',
    );
    assert.equal(p2_401kPeriod.length, 1);
    assert.equal(p2_401kPeriod[0]!.category, 'pretax_401k');
    assert.equal(p2_401kPeriod[0]!.taxableFed, false);
    assert.equal(p2_401kPeriod[0]!.taxableCa, false);
    assert.equal(p2_401kPeriod[0]!.taxableFica, true);
    assert.equal(p2_401kPeriod[0]!.payPeriodStart, '2026-02-16');
    assert.equal(p2_401kPeriod[0]!.payPeriodEnd, '2026-02-28');
    assert.equal(p2_401kPeriod[0]!.statementDate, '2026-02-27');

    const p1NyWages = result.lineItems.filter(
      (li) => li.pageNumber === 1 && li.label === 'Work Taxable Wages - NY',
    );
    assert.equal(p1NyWages.length, 1);
    assert.equal(p1NyWages[0]!.amountScope, 'ytd');
    assert.equal(p1NyWages[0]!.category, 'taxable_wages_ny');
    assert.equal(p1NyWages[0]!.taxableNy, true);

    assert.ok(result.arithmeticChecks.length >= 8);
    for (const chk of result.arithmeticChecks) {
      assert.equal(chk.passed, true, `Failed arithmetic check: ${JSON.stringify(chk)}`);
    }

    for (const li of result.lineItems) {
      assert.ok(li.explanation.trim(), `Missing explanation on ${li.label}`);
    }
  });

  it('single period suggested filename and hsa and label mapping', () => {
    const tables = workdayPage1Tables();
    tables[4] = [
      ['Pre Tax Deductions', 'Current', 'YTD'],
      ['401(k)', '650.00', '2,600.00'],
      ['HSA', '100.00', '300.00'],
      ['Dental Pre-Tax', '15.00', '60.00'],
      ['Medical Pre-Tax', '125.00', '500.00'],
      ['Vision Pre-Tax', '5.00', '20.00'],
      ['Health Care Reimb Acct', '55.00', '220.00'],
      ['Pre Tax Deductions', '950.00', '3,700.00'],
    ];
    const pages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text: 'Acme Corp, Inc.',
        tables_json: tables,
      },
    ];
    const mappings: LabelMappingRecord[] = [
      {
        id: 42,
        institution: 'Acme Corp',
        raw_label: 'Wellbeing Reimbursement',
        mapped_category: 'wage_imputed',
        taxable_fed: true,
        taxable_ca: true,
        taxable_ny: false,
        taxable_fica: true,
        explanation: 'Custom override for wellbeing stipend',
        created_at: '',
        updated_at: '',
      },
    ];
    const result = parser.parse(pages, 'single.pdf', { labelMappings: mappings });
    assert.equal(result.suggestedFilename, 'Payslip - February 15.pdf');

    const hsaItems = result.lineItems.filter((li) => li.label === 'HSA');
    assert.equal(hsaItems.length, 2);
    for (const item of hsaItems) {
      assert.equal(item.category, 'pretax_hsa');
      assert.equal(item.taxableFed, false);
      assert.equal(item.taxableCa, true);
      assert.equal(item.taxableFica, false);
    }

    const wb = result.lineItems.filter((li) => li.label === 'Wellbeing Reimbursement');
    assert.equal(wb.length, 1);
    assert.equal(wb[0]!.category, 'wage_imputed');
    assert.equal(wb[0]!.sourceMetadata['custom_label_mapping_id'], 42);
    assert.equal(wb[0]!.explanation, 'Custom override for wellbeing stipend');
  });

  it('text fallback when tables_json missing', () => {
    const rawText = [
      'Acme Corp, Inc.',
      'Name Alice Example',
      'Pay Period Begin 03/01/2026',
      'Pay Period End 03/15/2026',
      'Check Date 03/13/2026',
      'Summary Current YTD',
      'Gross Pay 6,500.00 52,005.00',
      'Pre Tax Deductions 850.00 5,100.00',
      'Employee Taxes 2,020.00 19,600.00',
      'Post Tax Deductions 400.00 8,800.00',
      'Net Pay 3,230.00 18,505.00',
      'Earnings',
      'Salary Pay 03/01/2026 - 03/15/2026 86.67 75.00 6,500.00 39,000.00',
      'Restricted Stock Units 0 12,000.00',
      'Earnings 6,500.00 52,005.00',
      'Employee Taxes',
      'OASDI 390.60 3,149.91',
      'Medicare 91.35 736.67',
      'Federal Withholding 1,060.00 10,520.00',
      'Work - CA 405.00 4,410.00',
      'Work - NY 180.00',
      'CA VDI - CAVDI 73.05 603.42',
      'Employee Taxes 2,020.00 19,600.00',
      'Pre Tax Deductions',
      '401(k) 650.00 3,900.00',
      'Medical Pre-Tax 200.00 1,200.00',
      'Pre Tax Deductions 850.00 5,100.00',
      'Taxable Wages',
      'OASDI - Taxable Wages 6,300.00 50,805.00',
      'Federal Withholding - Taxable Wages 5,650.00 46,905.00',
      'Work Taxable Wages - CA 5,650.00 46,905.00',
    ].join('\n');
    const pages: DocumentPageRecord[] = [{ page_number: 1, raw_text: rawText, tables_json: [] }];
    const result = parser.parse(pages, 'march15.pdf');
    assert.equal(result.suggestedFilename, 'Payslip - March 15.pdf');
    assert.equal(result.metadata['regular_salary_cents'], 650000);
    const nyTax = result.lineItems.filter((li) => li.label === 'Work - NY');
    assert.equal(nyTax.length, 1);
    assert.equal(nyTax[0]!.amountScope, 'ytd');
    assert.equal(nyTax[0]!.amountCents, 18000);
  });
});

describe('CalEmployeeConnectPayslipParserTests', () => {
  const parser = new CalEmployeeConnectPayslipParser();

  it('can_parse detects cec and rejects workday', () => {
    assert.ok(
      Math.abs(
        parser.canParse(
          [
            {
              page_number: 1,
              raw_text: 'CAL EMPLOYEE CONNECT\nAGY/UNIT UNIT-101',
              tables_json: [],
            },
          ],
          'cec.pdf',
        ) - 0.98,
      ) < 1e-6,
    );
    assert.ok(
      Math.abs(
        parser.canParse(
          [
            {
              page_number: 1,
              raw_text: 'STATE CONTROLLER\nAGY/UNIT UNIT-102 PAY PERIOD 09/26',
              tables_json: [],
            },
          ],
          'sco.pdf',
        ) - 0.98,
      ) < 1e-6,
    );
    assert.equal(
      parser.canParse(
        [
          {
            page_number: 1,
            raw_text: 'Acme Corp, Inc. Pay Period Begin 02/01/2026',
            tables_json: [],
          },
        ],
        'workday.pdf',
      ),
      0.0,
    );
  });

  it('parse jan 2026 unit101 payslip with casdi and trailing minus', () => {
    const rawText = [
      'CAL EMPLOYEE CONNECT',
      'STATE CONTROLLER, CALIFORNIA',
      'AGY/UNIT UNIT-101 PAY PERIOD 01/26',
      'TAX YEAR 26 ISSUE DATE 01/30/26',
      'ST M00 FD M00 ADTL 400.00',
      'B EXAMPLE',
      'GROSS PAY TAXABLE GROSS TOTAL DEDUCTIONS NET PAY',
      '9350.00 8550.00 3100.00 6250.00',
      '18700.00',
      'REGULAR 9200.00 FEDERAL TAX 950.00',
      'FLEX CASH 150.00 STATE TAX 420.00',
      'OVERTIME .00',
      '*RETIREMENT 750.00',
      'FED TAX ADJ 400.00',
      '*PARKING 50.00',
      '*VISION-VSP 10.00',
      '*BENEFITAMT 10.00-',
      'CASDI 110.00',
      'SEIU1000D 75.00',
      'FE ADM CHG 1.00',
      'EMPLOYER CONTRIBUTIONS',
      'RETIREMNT SOC SEC HLTH/FLEX',
      '2800.00 580.00 700.00',
      'MEDICARE VISION LIFE INS',
      '135.00 10.00 0.00',
    ].join('\n');
    const pages: DocumentPageRecord[] = [{ page_number: 1, raw_text: rawText, tables_json: [] }];
    const result = parser.parse(pages, '2026-01-30.pdf');

    assert.equal(result.parserName, 'cal_employee_connect');
    assert.equal(result.docCategory, 'payslip');
    assert.equal(result.docOwner, 'spouse');
    assert.equal(result.institution, 'Cal Employee Connect');
    assert.equal(result.taxWrapper, 'taxable');
    assert.equal(result.taxYear, 2026);
    assert.equal(result.suggestedFolderCategory, 'Payslips');
    assert.equal(result.suggestedFilename, 'Payslip - January.pdf');

    assert.equal(result.metadata['ytd_taxes_available'], false);
    assert.equal(result.metadata['ytd_gross_cents'], 1870000);
    assert.equal(result.metadata['gross_cents'], 935000);
    assert.equal(result.metadata['pay_period_label'], '01/26');
    assert.equal(result.metadata['agency_unit'], 'UNIT-101');
    assert.equal(result.metadata['pay_frequency'], 'monthly');
    assert.ok('withholding_elections' in result.metadata);

    const byLabel = new Map(result.lineItems.map((li) => [li.label, li]));
    assert.equal(byLabel.has('OVERTIME'), false);

    const reg = byLabel.get('REGULAR')!;
    assert.equal(reg.category, 'wage_regular');
    assert.equal(reg.amountCents, 920000);
    assert.equal(reg.payPeriodStart, '2026-01-01');
    assert.equal(reg.payPeriodEnd, '2026-01-31');
    assert.equal(reg.statementDate, '2026-01-30');

    assert.equal(byLabel.get('FLEX CASH')!.category, 'wage_regular');
    assert.equal(byLabel.get('FLEX CASH')!.amountCents, 15000);

    assert.equal(byLabel.get('*RETIREMENT')!.category, 'pretax_401k');
    assert.equal(byLabel.get('*RETIREMENT')!.taxableFed, false);
    assert.equal(byLabel.get('*RETIREMENT')!.taxableCa, false);
    assert.equal(byLabel.get('*RETIREMENT')!.taxableFica, true);

    assert.equal(byLabel.get('*PARKING')!.category, 'pretax_commuter');
    assert.equal(byLabel.get('*PARKING')!.taxableFed, false);
    assert.equal(byLabel.get('*PARKING')!.taxableCa, true);
    assert.equal(byLabel.get('*PARKING')!.taxableFica, false);

    assert.equal(byLabel.get('*VISION-VSP')!.category, 'pretax_sec125');
    assert.equal(byLabel.get('*VISION-VSP')!.amountCents, 1000);
    assert.equal(byLabel.get('*BENEFITAMT')!.category, 'pretax_sec125');
    assert.equal(byLabel.get('*BENEFITAMT')!.amountCents, -1000);

    assert.equal(byLabel.get('FEDERAL TAX')!.category, 'withholding_fed');
    assert.equal(byLabel.get('FED TAX ADJ')!.category, 'withholding_fed_extra');
    assert.equal(
      byLabel.get('FED TAX ADJ')!.explanation,
      'Extra Federal withholding per W-4 Step 4(c)',
    );
    assert.equal(byLabel.get('STATE TAX')!.category, 'withholding_ca');
    assert.equal(byLabel.get('CASDI')!.category, 'withholding_casdi');
    assert.equal(byLabel.get('SEIU1000D')!.category, 'posttax_deduction');
    assert.equal(byLabel.get('FE ADM CHG')!.category, 'posttax_deduction');

    assert.equal(byLabel.get('Taxable Gross (Federal)')!.category, 'taxable_wages_fed');
    assert.equal(byLabel.get('Taxable Gross (Federal)')!.amountCents, 855000);

    assert.equal(byLabel.get('ER RETIREMNT')!.category, 'employer_benefit_nontaxable');
    assert.equal(byLabel.get('ER RETIREMNT')!.amountCents, 280000);
    assert.equal(byLabel.get('ER RETIREMNT')!.taxableFed, false);
    assert.equal(byLabel.get('ER RETIREMNT')!.taxableCa, false);
    assert.equal(byLabel.get('ER RETIREMNT')!.taxableFica, false);
    assert.equal(byLabel.get('ER MEDICARE')!.amountCents, 13500);

    const checkNames = new Map(
      result.arithmeticChecks.map((c) => [String(c['check_name'] ?? c.check), c]),
    );
    assert.equal(checkNames.get('gross_minus_pretax_equals_taxable_gross')!.passed, true);
    assert.equal(checkNames.get('gross_minus_deductions_equals_net_pay')!.passed, true);
  });

  it('parse sep 2026 unit102 without casdi and coben cash', () => {
    const rawText = [
      'CAL EMPLOYEE CONNECT',
      'STATE CONTROLLER, CALIFORNIA',
      'AGY/UNIT UNIT-102 PAY PERIOD 09/26',
      'TAX YEAR 26 ISSUE DATE 09/30/26',
      'ST M00 FD M00',
      'BOB EXAMPLE',
      '9850.00 9050.00 3450.00 6400.00',
      '88650.00',
      'REGULAR 9700.00 FEDERAL TAX 1120.00',
      'COBEN CASH 150.00 STATE TAX 480.00',
      '*RETIREMENT 750.00',
      '*PARKING 50.00',
      'SOC SEC 610.70 MEDICARE 142.83',
      'EMPLOYER CONTRIBUTIONS',
      'RETIREMNT SOC SEC HLTH/FLEX',
      '3000.00 610.70 750.00',
      'MEDICARE VISION LIFE INS',
      '142.83 10.00 15.00',
    ].join('\n');
    const pages: DocumentPageRecord[] = [{ page_number: 1, raw_text: rawText, tables_json: [] }];
    const result = parser.parse(pages, 'sep.pdf');

    assert.equal(result.suggestedFilename, 'Payslip - September.pdf');
    assert.equal(result.metadata['agency_unit'], 'UNIT-102');
    assert.equal(result.metadata['ytd_gross_cents'], 8865000);
    const byLabel = new Map(result.lineItems.map((li) => [li.label, li]));
    assert.equal(byLabel.get('COBEN CASH')!.category, 'wage_regular');
    assert.equal(byLabel.get('SOC SEC')!.category, 'withholding_oasdi');
    assert.equal(byLabel.get('MEDICARE')!.category, 'withholding_medicare');

    assert.ok(
      result.warnings.some((w) => w.code === 'casdi_absent'),
      `Expected casdi_absent warning, got ${JSON.stringify(result.warnings)}`,
    );
    for (const chk of result.arithmeticChecks) {
      assert.equal(chk.passed, true, `Failed check: ${JSON.stringify(chk)}`);
    }
  });

  it('december prior year period filename and label mapping', () => {
    const rawText = [
      'CAL EMPLOYEE CONNECT',
      'AGY/UNIT UNIT-101 PAY PERIOD 12/25',
      'TAX YEAR 26 ISSUE DATE 01/02/26',
      'ST M00 FD M00',
      'B EXAMPLE',
      '9350.00 8550.00 3100.00 6250.00',
      '9350.00',
      'REGULAR 9350.00 FEDERAL TAX 950.00',
      '*RETIREMENT 800.00 STATE TAX 420.00',
    ].join('\n');
    const mappings: LabelMappingRecord[] = [
      {
        id: 99,
        institution: 'Cal Employee Connect',
        raw_label: 'REGULAR',
        mapped_category: 'wage_regular',
        taxable_fed: true,
        taxable_ca: true,
        taxable_ny: false,
        taxable_fica: true,
        explanation: 'Base civil service salary',
        created_at: '',
        updated_at: '',
      },
    ];
    const pages: DocumentPageRecord[] = [{ page_number: 1, raw_text: rawText, tables_json: [] }];
    const result = parser.parse(pages, 'dec25_jan26.pdf', { labelMappings: mappings });
    assert.equal(result.taxYear, 2026);
    assert.equal(result.suggestedFilename, 'Payslip - December (2025 Period).pdf');
    const reg = result.lineItems.find((li) => li.label === 'REGULAR')!;
    assert.equal(reg.payPeriodStart, '2025-12-01');
    assert.equal(reg.payPeriodEnd, '2025-12-31');
    assert.equal(reg.statementDate, '2026-01-02');
    assert.equal(reg.sourceMetadata['custom_label_mapping_id'], 99);
    assert.equal(reg.explanation, 'Base civil service salary');
  });
});

describe('WorkdayRealPdfplumberTableShapeTests', () => {
  it('parses packed multiline pdfplumber tables and column summary', () => {
    const parser = new WorkdayPayslipParser();
    const tables: PdfTable[] = [
      [
        ['Name', 'Company', 'Employee ID', 'Pay Period Begin', 'Pay Period End', 'Check Date'],
        ['Alice Example', 'Acme Corp, Inc.', 'EMP001', '02/16/2026', '02/28/2026', '02/27/2026'],
      ],
      [
        [
          '',
          'Hours Worked',
          'Gross Pay',
          'Pre Tax Deductions',
          'Employee Taxes',
          'Post Tax Deductions',
          'Net Pay',
        ],
        ['Current', '86.67', '6,500.00', '845.00', '2,080.00', '400.00', '3,175.00'],
        ['YTD', '346.68', '38,500.00', '3,380.00', '15,560.00', '8,000.00', '11,560.00'],
      ],
      [
        ['Earnings', null],
        ['Description', 'Dates'],
        [
          'Cell Phone 0 100.00\nGTL 02/16/2026 - 02/28/2026 0 0 10.00 40.00\nRestricted Stock Units 0 12,000.00\nSalary Pay 02/16/2026 - 02/28/2026 86.67 6500 6,500.00 26,000.00\nCommuter Credits (Imputed Income) 0 200.00\nWellbeing Reimbursement 0 500.00',
          null,
        ],
        ['Earnings 6,510.00 38,840.00', null],
      ],
      [
        ['Employee Taxes'],
        ['Description Amount YTD'],
        [
          'OASDI 391.22 2,359.72\nMedicare 91.50 551.87\nFederal Withholding 1,100.00 8,400.00\nWork - CA 420.00 3,600.00\nWork - NY 180.00\nCA VDI - CAVDI 77.28 468.41',
        ],
        ['Employee Taxes 2,080.00 15,560.00'],
      ],
      [
        ['Pre Tax Deductions'],
        ['Description Amount YTD'],
        [
          '401(k) 650.00 2,600.00\nDental Pre-Tax 15.00 60.00\nHealth Care Reimb Acct 50.00 200.00\nMedical Pre-Tax 125.00 500.00\nVision Pre-Tax 5.00 20.00',
        ],
        ['Pre Tax Deductions 845.00 3,380.00'],
      ],
      [
        ['Post Tax Deductions'],
        ['Description Amount YTD'],
        ['ESPP May Purchase 400.00 1,600.00\nRestricted Stock Unit Offset 6,400.00'],
        ['Post Tax Deductions 400.00 8,000.00'],
      ],
      [
        ['Employer Paid Benefits'],
        ['Description Amount YTD'],
        ['401(k) Match True-Up 750.00\n401(k) Match 325.00 1,300.00'],
        ['Employer Paid Benefits 325.00 2,050.00'],
      ],
      [
        ['Taxable Wages'],
        ['Description Amount YTD'],
        [
          'OASDI - Taxable Wages 6,315.00 38,060.00\nMedicare - Taxable Wages 6,315.00 38,060.00\nFederal Withholding - Taxable Wages 5,665.00 35,460.00\nWork Taxable Wages - CA 5,665.00 35,460.00\nWork Taxable Wages - NY 0.00 2,400.00',
        ],
      ],
    ];
    const res = parser.parse(
      [{ page_number: 2, raw_text: 'Acme Corp, Inc.', tables_json: tables }],
      'workday.pdf',
    );
    assert.ok(res.lineItems.length > 30);
    assert.ok(
      res.arithmeticChecks.every((chk) => chk.passed),
      JSON.stringify(res.arithmeticChecks),
    );
    const nyWh = res.lineItems.filter(
      (i) => i.category === 'withholding_ny' && i.amountScope === 'ytd',
    );
    assert.equal(nyWh[0]!.amountCents, 18000);
    const fedWages = res.lineItems.filter(
      (i) => i.category === 'taxable_wages_fed' && i.amountScope === 'ytd',
    );
    assert.equal(fedWages[0]!.amountCents, 3546000);
  });
});

function onlinePayslipRegularPages(): DocumentPageRecord[] {
  const page1Tables: PdfTable[] = [
    [
      ['Employee Name', 'Employee ID', 'Company Name'],
      ['Alice Example', 'EMP001', 'Acme Corp, Inc.(1000)'],
      ['Employee Address', '', 'Company Address'],
      ['100 Main St\nSan Francisco, CA', '', '200 Market St\nSan Francisco, CA'],
    ],
    [
      ['Period Type', 'Period Start Date', 'Period End Date', 'Payment Date'],
      ['Semimonthly', '08/16/2026', '08/31/2026', '08/31/2026'],
    ],
    [
      ['Summary', null, null],
      ['Description', 'Current', 'Year to Date'],
      ['Hours Worked', '88.00', '352.00'],
      ['Gross Pay', '8,000.00', '250,000.00'],
      ['Imputed Earnings', '15.00', '1,200.00'],
      ['Nonpayroll Payment', '0.00', '2,000.00'],
      ['Pretax Deductions', '1,000.00', '15,000.00'],
      ['Employee Tax Deductions', '2,000.00', '95,000.00'],
      ['Post-tax deductions', '0.00', '50,000.00'],
      ['Net Payment', '5,000.00', '92,000.00'],
    ],
    [
      ['Earnings', null, null, null, null, null, null, null],
      [
        'Description',
        'Start Date',
        'End Date',
        'Hours',
        'Rate',
        'Multiple',
        'Current',
        'Year to Date',
      ],
      ['GTL', '08/16/2026', '08/31/2026', '', '', '', '15.00', '200.00'],
      ['Restricted Stock Units', '', '', '', '', '', '0.00', '100,000.00'],
      ['Annual Bonus', '', '', '', '', '', '0.00', '20,000.00'],
      ['ESPP Refund B', '', '', '', '', '', '0.00', '2,000.00'],
      ['Commuter Credits Imputed\nIncome', '', '', '', '', '', '0.00', '950.00'],
      ['Wellbeing', '', '', '', '', '', '0.00', '500.00'],
      ['Cell Phone', '', '', '', '', '', '0.00', '400.00'],
      ['Anniversary Credit Grant', '', '', '', '', '', '0.00', '50.00'],
      ['Salary Pay', '08/16/2026', '08/31/2026', '88.00', '', '', '8,000.00', '129,100.00'],
      ['Earnings Total', '', '', '', null, null, '8,015.00', '253,200.00'],
    ],
    [
      ['Tax Deductions', null, null],
      ['Description', 'Current', 'Year to Date'],
      ['Federal Withholding', '1,300.00', '60,000.00'],
      ['Medicare', '180.00', '4,500.00'],
      ['OASDI', '0.00', '11,439.00'],
      ['CAVPDI', '0.00', '3,500.00'],
      ['Resident - CA', '520.00', '15,061.00'],
      ['SIT Withheld (NY)', '0.00', '500.00'],
      ['Tax Deduction Total', '2,000.00', '95,000.00'],
    ],
    [
      ['Pretax Deductions', null, null],
      ['Description', 'Current', 'Year to Date'],
      ['Dental Pre-Tax', '20.00', '300.00'],
      ['Health Care Reimb Acct', '50.00', '750.00'],
      ['Medical Pre-Tax', '170.00', '2,550.00'],
      ['Retirement Plan 401K', '750.00', '11,250.00'],
    ],
  ];

  const page2Tables: PdfTable[] = [
    [
      ['Vision Pre-Tax', '10.00', '150.00'],
      ['Pretax Deductions Total', '1,000.00', '15,000.00'],
    ],
    [
      ['Post-Tax Deductions', null, null],
      ['Description', 'Current', 'Year to Date'],
      ['Restricted Stock Unit Offset', '', '35,000.00'],
      ['ESPP Deduction B - Offering November 2025-2026', '', '15,000.00'],
      ['Post-tax Deduction Total', '0.00', '50,000.00'],
    ],
    [
      ['Post Tax Deduction ESPP', null],
      ['Description', 'Plan to Date'],
      ['ESPP Deduction B - Offering November 2025-2026', '19,500.00'],
    ],
    [
      ['Employer Paid Benefits', null, null],
      ['Description', 'Current', 'Year to Date'],
      ['Medical ER', '800.00', '12,000.00'],
      ['Retirement Plan 401K Employer Match', '250.00', '3,750.00'],
      ['Retirement Plan 401k Trueup ER Match', '', '1,000.00'],
      ['Employer Paid Benefits Total', '1,050.00', '16,750.00'],
    ],
    [
      ['Taxable Wages', null, null],
      ['Description', 'Current', 'Year to Date'],
      ['Medicare - Taxable Wages', '7,765.00', '247,450.00'],
      ['OASDI - Taxable Wages', '0.00', '184,500.00'],
      ['Federal Withholding - Taxable Wages', '7,015.00', '236,200.00'],
      ['State Withholding - Taxable Wages - CA', '7,015.00', '236,200.00'],
      ['State Withholding - Taxable Wages - NY', '0.00', '15,000.00'],
    ],
    [
      ['Tax Withholding Information', null, null, null],
      ['Type', 'Marital Status', 'Total Dependent Amount', 'Extra Withholding'],
      ['FEDERAL', 'Married filing jointly or Qualifying\nwidow(er)', '0.00', '0.00'],
      ['Tax Withholding Totals', '', '', ''],
    ],
    [
      ['Tax Withholding Information', null, null, null],
      ['Type', 'Marital Status', 'Allowances', 'Additional Amount'],
      ['CA', 'Single or married with two or more\nincomes', '1', '0.00'],
      ['NY', 'Single or Head of household', '0', '0.00'],
      ['Tax Withholding Totals', '', '1', ''],
    ],
    [
      ['Time Off', null, null, null],
      ['Description', 'Accrued', 'Reduced', 'Available'],
    ],
  ];

  const page3Tables: PdfTable[] = [
    [['USA - Unlimited PTO', '0.00', '0.00', '']],
    [
      ['PaymentInformation', null, null, null],
      ['Bank', 'Account Name', 'Account Number', 'Amount'],
      ['BANK', 'Alice Example', 'XXXX1234', '5000.00'],
    ],
  ];

  return [
    {
      page_number: 1,
      raw_text: 'Payslip Page: 1 of 3\nAcme Corp, Inc.(1000)',
      tables_json: page1Tables,
    },
    { page_number: 2, raw_text: 'Payslip Page: 2 of 3', tables_json: page2Tables },
    { page_number: 3, raw_text: 'Payslip Page: 3 of 3', tables_json: page3Tables },
  ];
}

describe('WorkdayUSOnlinePayslipFormatTests', () => {
  const parser = new WorkdayPayslipParser();

  it('canParse detects new Workday USOnlinePayslip layout via tables and text', () => {
    assert.ok(
      Math.abs(
        parser.canParse(onlinePayslipRegularPages(), '12_2026-08-31_USOnlinePayslip.pdf') - 0.98,
      ) < 1e-6,
    );

    const textOnlyPages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text: [
          'Payslip Page: 1 of 3',
          'Period Type Period Start Date Period End Date Payment Date',
          'Semimonthly 08/16/2026 08/31/2026 08/31/2026',
          'Summary',
          'Gross Pay 8,000.00 250,000.00',
          'Net Payment 5,000.00 92,000.00',
        ].join('\n'),
        tables_json: [],
      },
    ];
    assert.ok(Math.abs(parser.canParse(textOnlyPages, 'online.pdf') - 0.98) < 1e-6);
  });

  it('parses 3-page USOnlinePayslip with split pretax table, SS cap, ESPP refund, and CAVPDI', () => {
    const res = parser.parse(onlinePayslipRegularPages(), '12_2026-08-31_USOnlinePayslip.pdf');

    assert.equal(res.parseStatus, 'parsed');
    assert.equal(res.docCategory, 'payslip');
    assert.equal(res.docOwner, 'user');
    assert.equal(res.institution, 'Acme Corp');
    assert.equal(res.taxYear, 2026);
    assert.equal(res.suggestedFilename, 'Payslip - August 31.pdf');
    assert.deepEqual(res.warnings, []);
    assert.ok(res.arithmeticChecks.length >= 6);
    for (const chk of res.arithmeticChecks) {
      assert.equal(chk.passed, true, `Failed arithmetic check: ${JSON.stringify(chk)}`);
    }

    assert.equal(res.metadata['regular_salary_cents'], 800000);
    assert.equal(res.metadata['regular_fed_withholding_cents'], 130000);
    assert.equal(res.metadata['regular_ca_withholding_cents'], 52000);

    // Every emitted item across pages 1 and 2 must carry the pay period dates from page 1
    for (const li of res.lineItems) {
      assert.equal(li.payPeriodStart, '2026-08-16', `Missing start date on ${li.label}`);
      assert.equal(li.payPeriodEnd, '2026-08-31', `Missing end date on ${li.label}`);
      assert.equal(li.statementDate, '2026-08-31', `Missing statement date on ${li.label}`);
    }

    // Split Pretax Deductions continuation row on page 2 must be parsed as pretax_sec125
    const vision = res.lineItems.filter((li) => li.label === 'Vision Pre-Tax');
    assert.equal(vision.length, 2);
    assert.equal(vision.find((li) => li.amountScope === 'period')!.amountCents, 1000);
    assert.equal(vision.find((li) => li.amountScope === 'ytd')!.amountCents, 15000);
    assert.equal(vision[0]!.category, 'pretax_sec125');

    // CAVPDI must map to withholding_casdi, NOT withholding_ca
    const cavpdi = res.lineItems.filter((li) => li.label === 'CAVPDI');
    assert.equal(cavpdi.length, 1);
    assert.equal(cavpdi[0]!.category, 'withholding_casdi');
    assert.equal(cavpdi[0]!.amountScope, 'ytd');
    assert.equal(cavpdi[0]!.amountCents, 350000);

    // Resident - CA -> withholding_ca, SIT Withheld (NY) -> withholding_ny
    const caWh = res.lineItems.find(
      (li) => li.label === 'Resident - CA' && li.amountScope === 'period',
    );
    assert.equal(caWh?.category, 'withholding_ca');
    assert.equal(caWh?.amountCents, 52000);
    const nyWh = res.lineItems.find(
      (li) => li.label === 'SIT Withheld (NY)' && li.amountScope === 'ytd',
    );
    assert.equal(nyWh?.category, 'withholding_ny');
    assert.equal(nyWh?.amountCents, 50000);

    // ESPP Refund B must be non-taxable informational (not counted as taxable wages)
    const esppRefund = res.lineItems.find((li) => li.label === 'ESPP Refund B');
    assert.equal(esppRefund?.category, 'other_informational');
    assert.equal(esppRefund?.taxableFed, false);
    assert.equal(esppRefund?.taxableCa, false);
    assert.equal(esppRefund?.taxableFica, false);

    // Post Tax Deduction ESPP (Plan to Date) must NOT be double-counted into posttax_deduction
    const esppPostTax = res.lineItems.filter((li) => li.label.includes('ESPP Deduction B'));
    assert.equal(esppPostTax.length, 1);
    assert.equal(esppPostTax[0]!.amountCents, 1500000);

    // State Withholding - Taxable Wages - CA and NY
    const caWages = res.lineItems.find(
      (li) => li.category === 'taxable_wages_ca' && li.amountScope === 'ytd',
    );
    assert.equal(caWages?.amountCents, 23620000);
    const nyWages = res.lineItems.find(
      (li) => li.category === 'taxable_wages_ny' && li.amountScope === 'ytd',
    );
    assert.equal(nyWages?.amountCents, 1500000);

    // Withholding elections skip Tax Withholding Totals footer
    const elections = res.metadata['withholding_elections'] as Array<Record<string, unknown>>;
    assert.equal(elections.length, 3);
    assert.ok(
      elections.every(
        (e) =>
          !String(e['Type'] ?? '')
            .toLowerCase()
            .includes('totals'),
      ),
    );

    // Time Off continuation on page 3 must NOT emit any line items
    assert.equal(
      res.lineItems.some((li) => li.label.includes('Unlimited PTO')),
      false,
    );
  });

  it('parses off-cycle RSU vest USOnlinePayslip with SIT Withheld (CA) and SIT Withheld (NY)', () => {
    const pages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text: 'Payslip Page: 1 of 2\nAcme Corp, Inc.(1000)',
        tables_json: [
          [
            ['Employee Name', 'Employee ID', 'Company Name'],
            ['Alice Example', 'EMP001', 'Acme Corp, Inc.(1000)'],
          ],
          [
            ['Period Type', 'Period Start Date', 'Period End Date', 'Payment Date'],
            ['Semimonthly', '12/16/2026', '12/31/2026', '12/18/2026'],
          ],
          [
            ['Summary', null, null],
            ['Description', 'Current', 'Year to Date'],
            ['Gross Pay', '10,000.00', '300,000.00'],
            ['Imputed Earnings', '0.00', '2,000.00'],
            ['Nonpayroll Payment', '0.00', '2,000.00'],
            ['Pretax Deductions', '0.00', '20,000.00'],
            ['Employee Tax Deductions', '4,400.00', '119,900.00'],
            ['Post-tax deductions', '5,500.00', '80,000.00'],
            ['Net Payment', '0.00', '82,000.00'],
          ],
          [
            ['Earnings', null, null, null, null, null, null, null],
            [
              'Description',
              'Start Date',
              'End Date',
              'Hours',
              'Rate',
              'Multiple',
              'Current',
              'Year to Date',
            ],
            [
              'Restricted Stock Units',
              '12/16/2026',
              '12/31/2026',
              '',
              '',
              '',
              '10,000.00',
              '150,000.00',
            ],
            ['Salary Pay', '', '', '', '', '', '0.00', '150,000.00'],
            ['ESPP Refund A', '', '', '', '', '', '0.00', '2,000.00'],
            ['GTL', '', '', '', '', '', '0.00', '2,000.00'],
            ['Earnings Total', '', '', '', null, null, '10,000.00', '304,000.00'],
          ],
          [
            ['Tax Deductions', null, null],
            ['Description', 'Current', 'Year to Date'],
            ['Federal Withholding', '3,000.00', '80,000.00'],
            ['Medicare', '250.00', '6,000.00'],
            ['OASDI', '0.00', '11,439.00'],
            ['CAVPDI', '100.00', '3,500.00'],
            ['SIT Withheld (CA)', '1,050.00', '18,061.00'],
            ['SIT Withheld (NY)', '100.00', '1,000.00'],
            ['Tax Deduction Total', '4,500.00', '120,000.00'],
          ],
          [
            ['Pretax Deductions', null, null],
            ['Description', 'Current', 'Year to Date'],
            ['Medical Pre-Tax', '', '5,000.00'],
            ['Retirement Plan 401K', '', '15,000.00'],
            ['Pretax Deductions Total', '0.00', '20,000.00'],
          ],
        ],
      },
      {
        page_number: 2,
        raw_text: 'Payslip Page: 2 of 2',
        tables_json: [
          [
            ['Post-Tax Deductions', null, null],
            ['Description', 'Current', 'Year to Date'],
            ['Restricted Stock Unit Offset', '5,500.00', '80,000.00'],
            ['Post-tax Deduction Total', '5,500.00', '80,000.00'],
          ],
          [
            ['Taxable Wages', null, null],
            ['Description', 'Current', 'Year to Date'],
            ['Medicare - Taxable Wages', '10,000.00', '297,000.00'],
            ['OASDI - Taxable Wages', '0.00', '184,500.00'],
            ['Federal Withholding - Taxable Wages', '10,000.00', '282,000.00'],
            ['State Withholding - Taxable Wages - CA', '10,000.00', '282,000.00'],
            ['State Withholding - Taxable Wages - NY', '1,000.00', '16,000.00'],
          ],
        ],
      },
    ];

    const res = parser.parse(pages, '1_2026-12-18_USOnlinePayslip.pdf');
    assert.equal(res.parseStatus, 'parsed');
    assert.deepEqual(res.warnings, []);
    assert.ok(
      res.arithmeticChecks.every((c) => c.passed),
      JSON.stringify(res.arithmeticChecks),
    );

    const rsuCur = res.lineItems.find(
      (li) => li.category === 'rsu_income' && li.amountScope === 'period',
    );
    assert.equal(rsuCur?.amountCents, 1000000);
    const caSit = res.lineItems.find(
      (li) => li.label === 'SIT Withheld (CA)' && li.amountScope === 'period',
    );
    assert.equal(caSit?.category, 'withholding_ca');
    assert.equal(caSit?.amountCents, 105000);
    const nySit = res.lineItems.find(
      (li) => li.label === 'SIT Withheld (NY)' && li.amountScope === 'period',
    );
    assert.equal(nySit?.category, 'withholding_ny');
    assert.equal(nySit?.amountCents, 10000);
    assert.deepEqual(res.detectedStates, ['CA', 'NY']);
  });

  it('parses USOnlinePayslip via text fallback when tables_json is empty', () => {
    const pages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text: [
          'Payslip Page: 1 of 2',
          'Alice Example EMP001 Acme Corp, Inc.(1000)',
          'Period Type Period Start Date Period End Date Payment Date',
          'Semimonthly 09/01/2026 09/15/2026 09/15/2026',
          'Summary',
          'Description Current Year to Date',
          'Gross Pay 8,000.00 258,000.00',
          'Pretax Deductions 1,000.00 16,000.00',
          'Employee Tax Deductions 2,000.00 97,000.00',
          'Post-tax deductions 0.00 50,000.00',
          'Net Payment 5,000.00 97,000.00',
          'Earnings',
          'Description Start Date End Date Hours Rate Multiple Current Year to Date',
          'Salary Pay 09/01/2026 09/15/2026 88.00 8,000.00 137,100.00',
          'Earnings Total 8,000.00 137,100.00',
          'Tax Deductions',
          'Description Current Year to Date',
          'Federal Withholding 1,400.00 61,400.00',
          'Resident - CA 600.00 15,661.00',
          'Tax Deduction Total 2,000.00 77,061.00',
          'Pretax Deductions',
          'Description Current Year to Date',
          'Retirement Plan 401K 750.00 12,000.00',
        ].join('\n'),
        tables_json: [],
      },
      {
        page_number: 2,
        raw_text: [
          'Payslip Page: 2 of 2',
          'Medical Pre-Tax 250.00 4,000.00',
          'Pretax Deductions Total 1,000.00 16,000.00',
          'Taxable Wages',
          'Description Current Year to Date',
          'Medicare - Taxable Wages 7,750.00 133,100.00',
          'Federal Withholding - Taxable Wages 7,000.00 121,100.00',
          'State Withholding - Taxable Wages - CA 7,000.00 121,100.00',
        ].join('\n'),
        tables_json: [],
      },
    ];

    const res = parser.parse(pages, 'text_online.pdf');
    assert.equal(res.parseStatus, 'parsed');
    assert.equal(res.taxYear, 2026);
    assert.equal(res.suggestedFilename, 'Payslip - September 15.pdf');
    assert.deepEqual(res.warnings, []);
    assert.ok(
      res.arithmeticChecks.every((c) => c.passed),
      JSON.stringify(res.arithmeticChecks),
    );
    const med = res.lineItems.find(
      (li) => li.label === 'Medical Pre-Tax' && li.amountScope === 'period',
    );
    assert.equal(med?.category, 'pretax_sec125');
    assert.equal(med?.amountCents, 25000);
    assert.equal(med?.payPeriodStart, '2026-09-01');
  });

  it('inferOwnerFromText ignores "Married filing jointly" on payslips while still matching joint accounts', () => {
    assert.equal(
      inferOwnerFromText('FEDERAL Married filing jointly or Qualifying widow(er)'),
      null,
    );
    assert.equal(inferOwnerFromText('Joint Brokerage Account'), 'joint');
  });
});
