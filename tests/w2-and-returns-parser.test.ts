import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DocumentPageRecord } from '../shared/types.js';
import { PriorYearReturnParser, W2Parser } from '../src/parsers/w2-and-returns.js';

function makePages(
  ...entries: Array<string | { text: string; tables?: DocumentPageRecord['tables_json'] }>
): DocumentPageRecord[] {
  return entries.map((entry, idx) => {
    if (typeof entry === 'string') {
      return { page_number: idx + 1, raw_text: entry, tables_json: [] };
    }
    return {
      page_number: idx + 1,
      raw_text: entry.text,
      tables_json: entry.tables ?? [],
    };
  });
}

describe('PriorYearReturnParserHardeningTests', () => {
  const parser = new PriorYearReturnParser();

  it('parses Form 1040 whole-dollar trailing dots and glued line numbers 11a and 24', () => {
    const pages = makePages(
      [
        'Form 1040 U.S. Individual Income Tax Return 2024',
        'Filing Status   [ ] Single   [X] Married filing jointly   [ ] Head of household',
        '11 Subtract line 10 from line 9. This is your adjusted gross income . . . . . . 11a500,000.',
      ].join('\n'),
      [
        'Form 1040 (2024) Page 2',
        '23 Other taxes, including self-employment tax, from Schedule 2, line 21 . . . . 23 1,200.',
        '24 Add lines 22 and 23. This is your total tax . . . . . . . . 2495,000.',
      ].join('\n'),
    );

    assert.ok(parser.canParse(pages, '2024_1040.pdf') >= 0.9);
    const res = parser.parse(pages, '2024_1040.pdf');
    assert.equal(res.parseStatus, 'needs_confirmation');
    assert.ok(res.lineItems.every((i) => i.confidenceStatus === 'needs_confirmation'));
    assert.equal(res.taxYear, 2024);

    const summary = res.metadata['prior_year_summary'] as Record<string, unknown>;
    assert.equal(summary['filing_status'], 'mfj');
    assert.equal(summary['fed_agi_cents'], 50000000);
    assert.equal(summary['fed_total_tax_cents'], 9500000);
    assert.deepEqual(res.warnings, []);
  });

  it('does not strip valid leading digits matching line numbers when not glued', () => {
    const pages = makePages(
      [
        'Form 1040 U.S. Individual Income Tax Return 2024',
        'X Married filing jointly',
        '11 Adjusted gross income 110,000.00',
        '24 Total tax $24,500.00',
      ].join('\n'),
      [
        'California Form 540 California Resident Income Tax Return 2024',
        '17 California adjusted gross income 17 110,000.00',
        '64 Total tax 640.00',
      ].join('\n'),
    );

    const res = parser.parse(pages, '2024_non_glued.pdf');
    const summary = res.metadata['prior_year_summary'] as Record<string, unknown>;
    assert.equal(summary['fed_agi_cents'], 11000000);
    assert.equal(summary['fed_total_tax_cents'], 2450000);
    assert.equal(summary['ca_agi_cents'], 11000000);
    assert.equal(summary['ca_total_tax_cents'], 64000);
  });

  it('parses CA Form 540 spaced decimal on Line 17, glued 64 on Line 64, and excludes Schedule CA', () => {
    const pages = makePages(
      [
        '2024 California Resident Income Tax Return Form 540 Side 1',
        '14 California adjustments - subtractions from Schedule CA (540), Part I, line 27 14 1,800 . 00',
        '17 California adjusted gross income. Combine line 15 and line 16 17 498,200 . 00',
      ].join('\n'),
      [
        'Form 540 2024 Side 2',
        '64 Add line 61, line 62, and line 63. This is your total tax. . . . .6432,500.00',
      ].join('\n'),
      [
        '2024 California Adjustments — Residents',
        'Schedule CA (540)',
        'Attach to Form 540',
        '17 California adjusted gross income 17 999,999.00',
        '64 Total tax 64 999,999.00',
      ].join('\n'),
    );

    const res = parser.parse(pages, '2024_ca540.pdf');
    const summary = res.metadata['prior_year_summary'] as Record<string, unknown>;
    assert.equal(summary['ca_agi_cents'], 49820000);
    assert.equal(summary['ca_total_tax_cents'], 3250000);
    assert.deepEqual(res.detectedStates, ['CA']);
    assert.equal(res.lineItems.filter((i) => i.category === 'prior_year_ca_agi').length, 1);
    assert.equal(res.lineItems.filter((i) => i.category === 'prior_year_ca_total_tax').length, 1);
    assert.deepEqual(res.warnings, []);
  });

  it('parses NY IT-203 two-column Line 19 Federal AGI, prefers Line 50 over Line 62 withheld, and excludes IT-203-B', () => {
    const pages = makePages(
      [
        'IT-203 2024 Nonresident and Part-Year Resident Income Tax Return',
        '19 Federal adjusted gross income 19 500000.00 1940000.00',
      ].join('\n'),
      [
        'IT-203 (2024) Page 3',
        '46 Allocated New York State tax 46 2,850.00',
        '50 Total New York State taxes (add lines 48 and 49) 50 2,900.00',
        '62 Total New York State tax withheld 62 1,800.00',
      ].join('\n'),
      [
        'IT-203 (2024) Page 4',
        '46 Allocated New York State tax 46 1,100.00',
        '62 Total New York State tax withheld 62 1,800.00',
      ].join('\n'),
      [
        'Form IT-203-B Nonresident and Part-Year Resident Income Allocation',
        'Attach to Form IT-203',
        '50 Total New York State taxes 50 88,888.00',
      ].join('\n'),
    );

    const res = parser.parse(pages, '2024_ny_it203.pdf');
    const summary = res.metadata['prior_year_summary'] as Record<string, unknown>;
    assert.equal(summary['ny_agi_cents'], 50000000);
    assert.equal(summary['ny_total_tax_cents'], 290000);
    assert.equal(res.lineItems.filter((i) => i.category === 'prior_year_ny_fed_agi').length, 1);
    assert.equal(res.lineItems.filter((i) => i.category === 'prior_year_ny_total_tax').length, 1);
    assert.deepEqual(res.warnings, []);
  });

  it('falls back to NY IT-203 Line 46 when Line 50 is absent while ignoring Line 62 withheld', () => {
    const pages = makePages(
      [
        'IT-203 2024 Nonresident and Part-Year Resident Income Tax Return',
        '19 Federal adjusted gross income 19 300,000.00 35,000.00',
        '46 Allocated New York State tax 46 2,400.00',
        '62 Total New York State tax withheld 62 1,900.00',
      ].join('\n'),
    );

    const res = parser.parse(pages, '2024_ny_fallback.pdf');
    const summary = res.metadata['prior_year_summary'] as Record<string, unknown>;
    assert.equal(summary['ny_agi_cents'], 30000000);
    assert.equal(summary['ny_total_tax_cents'], 240000);
  });

  it('prefers Form 1040-X Column C corrected amounts over original Form 1040 and excludes Schedules', () => {
    const pages = makePages(
      [
        'Form 1040 U.S. Individual Income Tax Return 2024',
        'X Married filing jointly',
        '11 Subtract line 10 from line 9. This is your adjusted gross income . . . . 11a500,000.',
        '24 Add lines 22 and 23. This is your total tax . . . . 2480,000.',
      ].join('\n'),
      [
        'SCHEDULE 2 (Form 1040) 2024',
        'Additional Taxes',
        'Attach to Form 1040.',
        '21 Add lines 4 through 20. Enter here and on Form 1040, line 23 ... 21 5,000.',
        '24 Total tax 9,999.00',
      ].join('\n'),
      [
        'SCHEDULE A (Form 1040) 2024',
        'Itemized Deductions',
        'Attach to Form 1040.',
        '17 Enter here and on Form 1040, line 12 ... 17 31,000.',
      ].join('\n'),
      [
        'Form 1040-X Amended U.S. Individual Income Tax Return 2024',
        'X Married filing jointly',
        '1 Adjusted gross income. If a net operating loss carryback is included ... 1 500,000. -5,000. 495,000.',
        '11 Total tax. Add lines 8 and 101180,000. -500. 79,500.',
      ].join('\n'),
    );

    const res = parser.parse(pages, '2024_1040x.pdf');
    const summary = res.metadata['prior_year_summary'] as Record<string, unknown>;
    assert.equal(summary['fed_agi_cents'], 49500000);
    assert.equal(summary['fed_total_tax_cents'], 7950000);
    assert.ok((res.metadata['forms_detected'] as string[]).includes('1040-X'));
    assert.equal(res.lineItems.filter((i) => i.category === 'prior_year_fed_agi').length, 1);
    assert.equal(res.lineItems.filter((i) => i.category === 'prior_year_fed_total_tax').length, 1);
    assert.equal(res.parseStatus, 'needs_confirmation');
  });

  it('detects filing statuses accurately and falls back safely to mfj', () => {
    const cases: Array<[string, string]> = [
      ['[X] Single   [ ] Married filing jointly   [ ] Head of household', 'single'],
      ['[ ] Single   [ ] Married filing jointly   [X] Head of household', 'hoh'],
      ['[ ] Single   ☒ Married filing separately   [ ] Married filing jointly', 'mfs'],
      ['[ ] Single   X Married filing jointly   [ ] Head of household', 'mfj'],
      ['[ ] Single   [ ] Married filing jointly   [ ] Head of household', 'mfj'],
    ];

    for (const [statusLine, expected] of cases) {
      const pages = makePages(
        [
          'Form 1040 U.S. Individual Income Tax Return 2024',
          statusLine,
          '11 Adjusted gross income $200,000.00',
          '24 Total tax $32,000.00',
        ].join('\n'),
      );
      const res = parser.parse(pages, 'status.pdf');
      const summary = res.metadata['prior_year_summary'] as Record<string, unknown>;
      assert.equal(summary['filing_status'], expected, `Failed for: ${statusLine}`);
    }
  });

  it('emits non-blocking DomainWarnings when total_tax > agi or detected form has zero AGI/tax', () => {
    const pages = makePages(
      [
        'Form 1040 U.S. Individual Income Tax Return 2024',
        'X Single',
        '11 Adjusted gross income $50,000.00',
        '24 Total tax $75,000.00',
      ].join('\n'),
      [
        'California Form 540 California Resident Income Tax Return 2024',
        '17 California adjusted gross income 17 50,000.00',
      ].join('\n'),
    );

    const res = parser.parse(pages, 'warnings.pdf');
    assert.equal(res.parseStatus, 'needs_confirmation');
    assert.ok(res.warnings.some((w) => w.code === 'prior_year_tax_exceeds_agi'));
    assert.ok(res.warnings.some((w) => w.code === 'prior_year_missing_field'));
  });
});

describe('W2ParserHardeningTests', () => {
  const parser = new W2Parser();

  it('deduplicates 4-up multi-page and single-page multi-copy W-2 PDFs without repeating Box 12 or 15-17', () => {
    const copyText = (copyLabel: string) =>
      [
        `Form W-2 Wage and Tax Statement 2025 (${copyLabel})`,
        "c Employer's name, address, and ZIP code",
        'ACME CLOUD SYSTEMS INC',
        '500 MARKET ST',
        'Alice Example',
        '1 Wages, tips, other comp. $210,000.00   2 Federal income tax withheld $42,000.00',
        '3 Social security wages $176,100.00   4 Social security tax withheld $10,918.20',
        '5 Medicare wages and tips $233,500.00   6 Medicare tax withheld $3,687.25',
        '12a D $23,500.00   12b W $4,150.00   12c DD $18,200.00',
        '14 Other',
        'CASDI $2,568.50',
        '15 State CA   16 State wages, tips, etc. $214,150.00   17 State income tax $18,500.00',
        '15 State NY   16 State wages, tips, etc. $42,000.00   17 State income tax $2,800.00',
      ].join('\n');

    // Multi-page (Copy B, Copy C, Copy 2, Copy 2, Instructions)
    const multiPage = makePages(
      copyText('Copy B — To Be Filed With Employee Federal Tax Return'),
      copyText('Copy C — For Employee Records'),
      copyText('Copy 2 — To Be Filed With Employee State Tax Return'),
      copyText('Copy 2 — To Be Filed With Employee Local Tax Return'),
      'Instructions for Employee\nBox 12. The following list explains the codes shown in box 12.\nCode D — Elective deferrals to a section 401(k) plan.',
    );

    const resMulti = parser.parse(multiPage, 'w2_4copy.pdf');
    assert.equal(resMulti.institution, 'ACME CLOUD SYSTEMS INC');
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'w2_box1_wages').length, 1);
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'w2_box12_d').length, 1);
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'w2_box12_w').length, 1);
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'w2_box12_dd').length, 1);
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'withholding_casdi').length, 1);
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'w2_box16_ca_wages').length, 1);
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'withholding_ca').length, 1);
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'w2_box16_ny_wages').length, 1);
    assert.equal(resMulti.lineItems.filter((i) => i.category === 'withholding_ny').length, 1);

    // Single-page 4-up stacked
    const singlePage4Up = makePages(
      [copyText('Copy B'), copyText('Copy C'), copyText('Copy 2'), copyText('Copy 2')].join('\n\n'),
    );
    const res4Up = parser.parse(singlePage4Up, 'w2_4up.pdf');
    assert.equal(res4Up.lineItems.filter((i) => i.category === 'w2_box12_d').length, 1);
    assert.equal(res4Up.lineItems.filter((i) => i.category === 'w2_box16_ca_wages').length, 1);
    assert.equal(res4Up.lineItems.filter((i) => i.category === 'withholding_casdi').length, 1);
  });

  it('parses Workday/ADP/Gusto paired stacked rows, tabular multi-state Box 15-17, expanded Box 12, and Box 14', () => {
    const pages = makePages(
      [
        'Form W-2 Wage and Tax Statement 2025',
        'Copy B — To Be Filed With Employee FEDERAL Tax Return',
        "c Employer's name, address, and ZIP code",
        'SYNTHETIC TECH CORP',
        '100 INNOVATION BLVD',
        'Alice Example',
        '1 Wages, tips, other compensation     2 Federal income tax withheld',
        '220,000.00                            44,000.00',
        '3 Social security wages               4 Social security tax withheld',
        '176,100.00                            10,918.20',
        '5 Medicare wages and tips             6 Medicare tax withheld',
        '243,500.00                            3,922.25',
        '12a See instructions for box 12',
        'D 23,500.00',
        '12b',
        'W 4,300.00',
        '12c',
        'C 350.00',
        '12d',
        'V 12,500.00',
        '14 Other',
        'VPDI 2,678.50',
        'RSU 85,000.00',
        'ESPP 4,200.00',
        '414H 6,500.00',
        "15 State   Employer's state ID number   16 State wages, tips, etc.   17 State income tax",
        'CA         123-4567-8                   224,300.00                   19,800.00',
        'NY         98-7654321                   40,000.00                    2,600.00',
        'WA         555-0001                     15,000.00                    0.00',
      ].join('\n'),
    );

    const res = parser.parse(pages, 'w2_stacked.pdf');
    assert.equal(res.institution, 'SYNTHETIC TECH CORP');
    assert.equal(res.taxYear, 2025);
    assert.deepEqual([...res.detectedStates].sort(), ['CA', 'NY', 'WA']);

    const byCat = new Map(res.lineItems.map((i) => [i.category, i]));
    assert.equal(byCat.get('w2_box1_wages')?.amountCents, 22000000);
    assert.equal(byCat.get('withholding_fed')?.amountCents, 4400000);
    assert.equal(byCat.get('w2_box3_ss_wages')?.amountCents, 17610000);
    assert.equal(byCat.get('withholding_oasdi')?.amountCents, 1091820);
    assert.equal(byCat.get('w2_box5_medicare_wages')?.amountCents, 24350000);
    assert.equal(byCat.get('withholding_medicare')?.amountCents, 392225);

    assert.equal(byCat.get('w2_box12_d')?.amountCents, 2350000);
    assert.equal(byCat.get('w2_box12_w')?.amountCents, 430000);
    assert.equal(byCat.get('w2_box12_w')?.taxableCa, true);
    assert.equal(byCat.get('w2_box12_c')?.amountCents, 35000);
    assert.equal(byCat.get('w2_box12_v')?.amountCents, 1250000);

    const casdi = byCat.get('withholding_casdi');
    assert.ok(casdi);
    assert.equal(casdi.amountCents, 267850);
    assert.equal(casdi.amountScope, 'annual');
    assert.equal(casdi.stateCode, 'CA');

    const box14Info = res.lineItems.filter((i) => i.category === 'w2_box14_informational');
    assert.equal(box14Info.length, 3);
    assert.ok(
      box14Info.every((i) => i.amountScope === 'informational' && !i.taxableFed && !i.taxableCa),
    );

    assert.equal(byCat.get('w2_box16_ca_wages')?.amountCents, 22430000);
    assert.equal(byCat.get('withholding_ca')?.amountCents, 1980000);
    assert.equal(byCat.get('w2_box16_ny_wages')?.amountCents, 4000000);
    assert.equal(byCat.get('withholding_ny')?.amountCents, 260000);

    const waWages = res.lineItems.find(
      (i) => i.category === 'w2_box16_state_wages' && i.stateCode === 'WA',
    );
    assert.equal(waWages?.amountCents, 1500000);

    assert.ok(res.arithmeticChecks.length >= 3);
    assert.ok(
      res.arithmeticChecks.every((c) => c.passed),
      JSON.stringify(res.arithmeticChecks),
    );
  });

  it('extracts W-2 from tables_json cells and supports Box 12 codes E, G, AA, BB', () => {
    const pages = makePages({
      text: 'Form W-2 Wage and Tax Statement 2025\nCal Employee Connect\nBob Example',
      tables: [
        [
          [
            "c Employer's name, address, and ZIP code\nSTATE OF CALIFORNIA CONTROLLER",
            '1 Wages, tips, other comp.\n110,000',
            '2 Federal income tax withheld\n16,500.00',
          ],
          [
            '3 Social security wages\n125,000.00',
            '4 Social security tax withheld\n7,750.00',
            '5 Medicare wages and tips\n125,000.00',
          ],
          ['6 Medicare tax withheld\n1,812.50', '12a\nE 10,000.00', '12b\nG 5,000.00'],
          ['12c\nAA 2,500.00', '12d\nBB 1,500.00', '14 Other\nCA-SDI 1,375.00'],
          ['15 State', "Employer's state ID", '16 State wages, tips, etc.', '17 State income tax'],
          ['CA', '999-0000-1', '110,000.00', '6,200.00'],
        ],
      ],
    });

    const res = parser.parse(pages, 'cec_w2.pdf');
    assert.equal(res.institution, 'STATE OF CALIFORNIA CONTROLLER');
    const byCat = new Map(res.lineItems.map((i) => [i.category, i]));
    assert.equal(byCat.get('w2_box1_wages')?.amountCents, 11000000);
    assert.equal(byCat.get('withholding_fed')?.amountCents, 1650000);
    assert.equal(byCat.get('w2_box3_ss_wages')?.amountCents, 12500000);
    assert.equal(byCat.get('withholding_oasdi')?.amountCents, 775000);
    assert.equal(byCat.get('w2_box5_medicare_wages')?.amountCents, 12500000);
    assert.equal(byCat.get('withholding_medicare')?.amountCents, 181250);
    assert.equal(byCat.get('w2_box12_e')?.amountCents, 1000000);
    assert.equal(byCat.get('w2_box12_g')?.amountCents, 500000);
    assert.equal(byCat.get('w2_box12_aa')?.amountCents, 250000);
    assert.equal(byCat.get('w2_box12_bb')?.amountCents, 150000);
    assert.equal(byCat.get('withholding_casdi')?.amountCents, 137500);
    assert.equal(byCat.get('withholding_casdi')?.amountScope, 'annual');
    assert.equal(byCat.get('w2_box16_ca_wages')?.amountCents, 11000000);
    assert.equal(byCat.get('withholding_ca')?.amountCents, 620000);
  });

  it('emits non-blocking arithmetic check failures for inconsistent Box 5/Box 1, OASDI, and Medicare', () => {
    const pages = makePages(
      [
        'Form W-2 Wage and Tax Statement 2025',
        'Employer: Acme Corp',
        '1 Wages, tips, other comp. $210,000.00   2 Federal income tax withheld $40,000.00',
        '3 Social security wages $160,000.00   4 Social security tax withheld $5,000.00',
        '5 Medicare wages and tips $190,000.00   6 Medicare tax withheld $9,000.00',
        '12a D $23,500.00',
      ].join('\n'),
    );

    const res = parser.parse(pages, 'w2_bad_math.pdf');
    assert.equal(res.parseStatus, 'parsed');
    const cBox5 = res.arithmeticChecks.find((c) => c.check === 'w2_box5_ge_box1_with_401k');
    const cOasdi = res.arithmeticChecks.find((c) => c.check === 'w2_box4_oasdi_rate');
    const cMed = res.arithmeticChecks.find((c) => c.check === 'w2_box6_medicare_rate');
    assert.equal(cBox5?.passed, false);
    assert.equal(cOasdi?.passed, false);
    assert.equal(cMed?.passed, false);
  });
});
