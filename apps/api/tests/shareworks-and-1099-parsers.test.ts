import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DocumentPageRecord, LabelMappingRecord } from '@w2fu/shared';
import { Decimal } from '../src/decimal.js';
import {
  AppleSavings1099IntParser,
  Chase1099IntParser,
  FidelityConsolidated1099Parser,
  WealthfrontConsolidated1099Parser,
} from '../src/parsers/forms-1099.js';
import { Shareworks1099BParser, ShareworksQuarterlyParser } from '../src/parsers/shareworks.js';
import {
  AppleCardStatementParser,
  FidelityNetBenefits401kParser,
} from '../src/parsers/statements-other.js';
import { PriorYearReturnParser, W2Parser } from '../src/parsers/w2-and-returns.js';

function makePages(...texts: string[]): DocumentPageRecord[] {
  return texts.map((txt, idx) => ({
    page_number: idx + 1,
    raw_text: txt,
    tables_json: [],
  }));
}

describe('ShareworksQuarterlyParserTests', () => {
  const parser = new ShareworksQuarterlyParser();
  const samplePages = makePages(
    [
      'Morgan Stanley',
      'www.shareworks.com',
      'elpmaxE / ecilA',
      '100 Example Way, Springfield, CA',
      'Plan Number: PLAN01',
      'Account Number: CS****1001',
      'Acme Corp, Inc.',
      'For the Period July 1 (cid:151) September 30, 2026',
      'Opening Value 1,000.000 $50,000.00',
      'Closing Value 1,300.000 $67,600.00',
      'Share Price $52.0000',
    ].join('\n'),
    'Plan Summary and Account Information\nAcme Corp, Inc.',
    [
      'SHARE PURCHASE AND HOLDINGS SUMMARY',
      '7/16/26 RSU Vest 200.000 $50.0000 $10,000.00',
      '8/16/26 RSU Vest 200.000 $55.0000 $11,000.00',
      '9/16/26 RSU Vest 200.000 $52.0000 $10,400.00',
    ].join('\n'),
    [
      'STOCK OPTION AND AWARD ACTIVITY',
      '7/16/26 Release G1001 120.000 $6,000.00 -$3,000.00 $3,000.00',
      '7/17/26 RST $50.0000 60.000',
      '60.000',
      '7/16/26 Release G1002 80.000 $4,000.00 -$2,000.00 $2,000.00',
      '7/17/26 RST $50.0000 40.000',
      '40.000',
      '8/16/26 Release G1001 200.000 $11,000.00 -$5,500.00 $5,500.00',
      '8/17/26 RST $55.0000 100.000',
      '100.000',
    ].join('\n'),
    [
      'STOCK OPTION AND AWARD ACTIVITY (Continued)',
      '9/16/26 Release G1002 200.000 $10,400.00 -$5,200.00 $5,200.00',
      '9/17/26 RST $52.0000 100.000',
      '100.000',
    ].join('\n'),
  );

  it('detects and parses shareworks quarterly with reversed name and cid', () => {
    assert.ok(parser.canParse(samplePages, 'stmt.pdf') >= 0.9);
    const res = parser.parse(samplePages, 'stmt.pdf');

    assert.equal(res.parserName, 'shareworks_quarterly');
    assert.equal(res.docCategory, 'rsu_statement');
    assert.equal(res.docOwner, 'user');
    assert.equal(res.planNumber, 'PLAN01');
    assert.equal(res.accountLast4, '1001');
    assert.equal(res.taxYear, 2026);
    assert.equal(res.metadata.quarter, 3);
    assert.equal(res.suggestedFolderCategory, 'RSU - Shareworks');
    assert.equal(res.suggestedFilename, 'Shareworks - 2026 Q3 Statement.pdf');

    assert.equal(res.rsuReleases.length, 4);
    assert.equal(res.rsuReleases[0]!.grantLabel, 'G1001');
    assert.equal(res.rsuReleases[0]!.vestDate, '2026-07-16');
    assert.equal(res.rsuReleases[0]!.settlementDate, '2026-07-17');
    assert.ok(new Decimal(res.rsuReleases[0]!.grossShares).eq(new Decimal('120.000')));
    assert.ok(new Decimal(res.rsuReleases[0]!.taxSharesSold).eq(new Decimal('60.000')));
    assert.ok(new Decimal(res.rsuReleases[0]!.netShares).eq(new Decimal('60.000')));
    assert.equal(res.rsuReleases[0]!.vestFmvCents, 5000);
    assert.equal(res.rsuReleases[0]!.salePriceCents, 5000);

    assert.ok(res.arithmeticChecks.every((c) => c.passed));
    assert.deepEqual(res.warnings, []);

    const rsuIncomes = res.lineItems.filter((i) => i.category === 'rsu_income');
    const rsuWhs = res.lineItems.filter((i) => i.category === 'rsu_withholding_total');
    assert.equal(rsuIncomes.length, 3);
    assert.equal(rsuIncomes[0]!.statementDate, '2026-07-16');
    assert.equal(rsuIncomes[0]!.amountCents, 1000000);
    assert.equal(rsuIncomes[0]!.taxableFed, true);
    assert.equal(rsuIncomes[0]!.taxableCa, true);
    assert.equal(rsuIncomes[0]!.taxableNy, false);
    assert.equal(
      rsuWhs.reduce((acc, i) => acc + i.amountCents, 0),
      300000 + 200000 + 550000 + 520000,
    );
  });

  it('does not match shareworks 1099b', () => {
    const pages1099b = makePages(
      'STOCK PLAN ACCOUNT\nFORM 1099\nMorgan Stanley Capital Management\nPlan Number: PLAN01',
    );
    assert.equal(parser.canParse(pages1099b, '1099b.pdf'), 0.0);
  });

  it('opening dollar before shares fallback fmv mismatch warning and label mapping', () => {
    const pages = makePages(
      [
        'Morgan Stanley www.shareworks.com',
        'Plan Number: PLAN01 Account Number: CS****1001',
        'For the Period April 1 — June 30, 2026',
        'Opening Value $100,000.00 1,000.000',
        'Closing Value $110,000.00 1,100.000',
      ].join('\n'),
      [
        'STOCK OPTION AND AWARD ACTIVITY',
        '5/16/26 Release G99 100.000 $7,000.00 -$3,000.00 $4,000.00',
        '5/17/26 RST $70.0000 40.000',
        '60.000',
      ].join('\n'),
    );
    const mappings: LabelMappingRecord[] = [
      {
        id: 42,
        institution: 'Shareworks',
        raw_label: 'RSU Vest Income (2026-05-16)',
        mapped_category: 'rsu_income',
        taxable_fed: true,
        taxable_ca: true,
        taxable_ny: true,
        taxable_fica: false,
        explanation: 'Custom NY-allocated override',
        created_at: '',
        updated_at: '',
      },
    ];
    const res = parser.parse(pages, 'q2.pdf', { labelMappings: mappings });
    assert.equal(res.taxYear, 2026);
    assert.equal(res.suggestedFilename, 'Shareworks - 2026 Q2 Statement.pdf');
    const rollCheck = res.arithmeticChecks.find(
      (c) => c.name === 'shareworks_quarterly_share_rollforward',
    )!;
    assert.equal(rollCheck.passed, false);
    assert.ok(res.warnings.some((w) => w.code === 'shareworks_rollforward_mismatch'));
    const inc = res.lineItems.find((i) => i.category === 'rsu_income')!;
    assert.equal(inc.amountCents, 700000);
    assert.equal(inc.taxableNy, true);
    assert.equal(inc.sourceMetadata.custom_label_mapping_id, 42);
  });

  it('detects and parses Shareworks Account Summary YTD statement with split release blocks and same-date grant disambiguation', () => {
    const ytdPages = makePages(
      [
        'Alice Example Account Summary',
        '100 Main St Summary Period: 01-Jan-2026 to 20-Dec-2026',
        'Account Number: 12-3456-10',
        'Company: Acme Corp, Inc.',
        'Account Summary',
        'RSU',
        'Grant Reason Grant Date Grant No. Granted Released Vested Unvested Cancelled Unvested Value',
        'Equity Refresh 19-Mar-2022 G10001 775 775 0 0 0 $0.00',
        'Grant 2 03-Mar-2025 G20001 500 90 0 410 0 $24,600.00',
        'Equity Refresh 03-Mar-2025 G20002 1,200 500 0 700 0 $42,000.00',
        'RSU - Activity',
        '01-Jan-2026 Starting balance 1,500 1,500 0 0 1,500',
      ].join('\n'),
      [
        'Share Units - Release (REF001)',
        'Grant Name: RSU Grant - 03/19/2022 Settlement Date: 21-Jan-2026',
        'Grant Date: 19-Mar-2022 Release Method: Sell enough shares to cover taxes, receive',
        'balance as shares',
        'Market Price at Time of Grant: $33.00 USD Delivery Method: Share Purchase and Holdings',
        'Release Price: $80.00 USD Number of Restricted Awards Released: 16',
        'Sale Price: $79.5000 USD Number of Restricted Awards Sold: 10',
        'Quantity Released: 16 Number of Restricted Awards Disbursed: 6',
        'Release Date: 16-Jan-2026 Gross Release Value: $1,280.00 USD',
        'Value of Shares Sold',
        'Description Value',
        'United States Withholding $500.00 USD',
        'Page 2',
      ].join('\n'),
      [
        'Description Value',
        'California Withholding $295.00 USD',
        'Total Value: $795.00 USD',
        // Jan 16: only the larger 03-Mar-2025 grant (G20002) vests before G20001 cliff
        'Share Units - Release (REF002)',
        'Grant Name: RSU Grant - 03/03/2025 Settlement Date: 21-Jan-2026',
        'Grant Date: 03-Mar-2025 Release Method: Sell enough shares to cover taxes, receive',
        'balance as shares',
        'Market Price at Time of Grant: $74.00 USD Delivery Method: Share Purchase and Holdings',
        'Release Price: $80.00 USD Number of Restricted Awards Released: 24',
        'Sale Price: $79.5000 USD Number of Restricted Awards Sold: 15',
        'Quantity Released: 24 Number of Restricted Awards Disbursed: 9',
        'Release Date: 16-Jan-2026 Gross Release Value: $1,920.00 USD',
        'Value of Shares Sold',
        'Description Value',
        'United States Withholding $1,192.50 USD',
        'Total Value: $1,192.50 USD',
        // Apr 16: both 03-Mar-2025 grants vest (G20001 = 10 shares, G20002 = 24 shares)
        'Share Units - Release (REF003)',
        'Grant Name: RSU Grant - 03/03/2025 Settlement Date: 20-Apr-2026',
        'Grant Date: 03-Mar-2025 Release Method: Sell enough shares to cover taxes, receive',
        'balance as shares',
        'Market Price at Time of Grant: $74.00 USD Delivery Method: Share Purchase and Holdings',
        'Release Price: $75.00 USD Number of Restricted Awards Released: 10',
        'Sale Price: $74.5000 USD Number of Restricted Awards Sold: 6',
        'Quantity Released: 10 Number of Restricted Awards Disbursed: 4',
        'Release Date: 16-Apr-2026 Gross Release Value: $750.00 USD',
        'Value of Shares Sold',
        'Description Value',
        'United States Withholding $447.00 USD',
        'Total Value: $447.00 USD',
        'Share Units - Release (REF004)',
        'Grant Name: RSU Grant - 03/03/2025 Settlement Date: 20-Apr-2026',
        'Grant Date: 03-Mar-2025 Release Method: Sell enough shares to cover taxes, receive',
        'balance as shares',
        'Market Price at Time of Grant: $74.00 USD Delivery Method: Share Purchase and Holdings',
        'Release Price: $75.00 USD Number of Restricted Awards Released: 24',
        'Sale Price: $74.5000 USD Number of Restricted Awards Sold: 14',
        'Quantity Released: 24 Number of Restricted Awards Disbursed: 10',
        'Release Date: 16-Apr-2026 Gross Release Value: $1,800.00 USD',
        'Value of Shares Sold',
        'Description Value',
        'United States Withholding $1,043.00 USD',
        'Total Value: $1,043.00 USD',
        'Summary of Share Holdings',
      ].join('\n'),
    );

    assert.ok(parser.canParse(ytdPages, 'statement_2.pdf') >= 0.9);
    const res = parser.parse(ytdPages, 'statement_2.pdf');

    assert.equal(res.parseStatus, 'parsed');
    assert.equal(res.parserName, 'shareworks_quarterly');
    assert.equal(res.docCategory, 'rsu_statement');
    assert.equal(res.institution, 'Shareworks');
    assert.equal(res.accountLast4, '5610');
    assert.equal(res.taxYear, 2026);
    assert.equal(res.metadata.period_end, '2026-12-20');
    assert.equal(res.suggestedFilename, 'Shareworks - 2026-12-20 Statement.pdf');
    assert.deepEqual(res.warnings, []);
    assert.ok(res.arithmeticChecks.length >= 8);
    assert.ok(
      res.arithmeticChecks.every((c) => c.passed),
      JSON.stringify(res.arithmeticChecks),
    );

    assert.equal(res.rsuReleases.length, 4);
    const jan16 = res.rsuReleases.filter((r) => r.vestDate === '2026-01-16');
    assert.equal(jan16.length, 2);
    assert.equal(jan16.find((r) => r.grossShares === '16')?.grantLabel, 'G10001');
    assert.equal(jan16.find((r) => r.grossShares === '16')?.totalTaxesCents, 79500);
    assert.equal(jan16.find((r) => r.grossShares === '16')?.pageNumber, 2);
    // Pre-cliff single-grant vest on 03-Mar-2025 must map to G20002 (24 shares), NOT G20001
    assert.equal(jan16.find((r) => r.grossShares === '24')?.grantLabel, 'G20002');

    const apr16 = res.rsuReleases.filter((r) => r.vestDate === '2026-04-16');
    assert.equal(apr16.length, 2);
    assert.equal(apr16.find((r) => r.grossShares === '10')?.grantLabel, 'G20001');
    assert.equal(apr16.find((r) => r.grossShares === '24')?.grantLabel, 'G20002');

    const rsuIncomes = res.lineItems.filter((i) => i.category === 'rsu_income');
    assert.equal(rsuIncomes.length, 2);
    assert.equal(rsuIncomes.find((i) => i.statementDate === '2026-01-16')?.amountCents, 320000);
    assert.equal(rsuIncomes.find((i) => i.statementDate === '2026-04-16')?.amountCents, 255000);

    const rsuWhs = res.lineItems.filter((i) => i.category === 'rsu_withholding_total');
    assert.equal(
      rsuWhs.reduce((acc, i) => acc + i.amountCents, 0),
      79500 + 119250 + 44700 + 104300,
    );
  });

  it('blocks wash-sale-adjusted Shareworks quarterly statement with error status and zero items', () => {
    const adjustedPages = makePages(
      [
        'Morgan Stanley',
        'www.shareworks.com',
        'Plan Number: PLAN01',
        'Account Number: CS****1001',
        'Wash Sale Adjusted Statement',
        'For the Period July 1 — September 30, 2026',
      ].join('\n'),
      [
        'STOCK OPTION AND AWARD ACTIVITY',
        '7/16/26 Release G1001 120.000 $6,000.00 -$3,000.00 $3,000.00',
        '7/17/26 RST $50.0000 60.000',
        '60.000',
      ].join('\n'),
    );

    assert.ok(parser.canParse(adjustedPages, 'stmt.pdf') >= 0.9);
    const res = parser.parse(adjustedPages, 'stmt.pdf');
    assert.equal(res.parseStatus, 'error');
    assert.equal(res.docCategory, 'rsu_statement');
    assert.equal(res.institution, 'Shareworks');
    assert.equal(res.taxYear, 2026);
    assert.deepEqual(res.lineItems, []);
    assert.deepEqual(res.rsuReleases, []);
    assert.equal(res.metadata.blocked_wash_sale_adjusted, true);
    assert.equal(res.suggestedFolderCategory, 'Needs Review');
    const warn = res.warnings.find((w) => w.code === 'shareworks_wash_sale_adjusted_blocked');
    assert.ok(warn, 'expected shareworks_wash_sale_adjusted_blocked warning');
    assert.equal(warn.severity, 'error');
  });

  it('blocks wash-sale-adjusted Shareworks YTD Account Summary by text or filename', () => {
    const ytdPages = makePages(
      [
        'Alice Example Account Summary',
        'Summary Period: 01-Jan-2026 to 20-Dec-2026',
        'Account Number: 12-3456-10',
        'RSU - Activity',
        'Share Units - Release (REF001)',
      ].join('\n'),
    );

    assert.ok(parser.canParse(ytdPages, 'Shareworks_2026_Wash_Sale_Adjusted.pdf') >= 0.9);
    const res = parser.parse(ytdPages, 'Shareworks_2026_Wash_Sale_Adjusted.pdf');
    assert.equal(res.parseStatus, 'error');
    assert.equal(res.docCategory, 'rsu_statement');
    assert.equal(res.taxYear, 2026);
    assert.deepEqual(res.lineItems, []);
    assert.deepEqual(res.rsuReleases, []);
    assert.equal(res.metadata.blocked_wash_sale_adjusted, true);
    assert.equal(res.suggestedFolderCategory, 'Needs Review');
    assert.ok(
      res.warnings.some(
        (w) => w.code === 'shareworks_wash_sale_adjusted_blocked' && w.severity === 'error',
      ),
    );
  });

  it('blocks real Shareworks Account Summary with adjusted cost basis holdings columns or IRS wash-sale footnote while allowing original', () => {
    const basePage1 = [
      'Alice Example Account Summary',
      'Summary Period: 01-Jan-2026 to 20-Dec-2026',
      'Account Number: 12-3456-10',
      'RSU - Activity',
    ].join('\n');
    const baseReleasePage = [
      'Share Units - Release (REF001)',
      'Grant Name: RSU Grant - 03/19/2022 Settlement Date: 21-Jan-2026',
      'Grant Date: 19-Mar-2022 Release Method: Sell enough shares to cover taxes, receive',
      'Release Price: $80.00 USD Number of Restricted Awards Released: 16',
      'Sale Price: $79.5000 USD Number of Restricted Awards Sold: 10',
      'Quantity Released: 16 Number of Restricted Awards Disbursed: 6',
      'Release Date: 16-Jan-2026 Gross Release Value: $1,280.00 USD',
      'Total Value: $795.00 USD',
    ].join('\n');

    // 1. Wash-sale-adjusted Account Summary (with adjusted columns + H: wash-sale legend)
    const adjustedWithLegend = makePages(
      basePage1,
      baseReleasePage,
      [
        'Summary of Stock/Shares Holdings',
        'Fund Original Adjusted Lot Capital Gain Adjusted Cost Adjusted Total Current Current Value',
        'Acquisition Date Acquisition Impact Basis * Cost Basis Shares Price per',
        'Date Per Share * You Share',
        'H: This lot of shares was acquired within 30 days of a wash sale. Its cost basis and holding period have been adjusted as required by IRS rules.',
        '* The cost basis displayed here may not be equal to the original purchase price and may have been adjusted after this transaction has settled.',
      ].join('\n'),
    );
    const resAdjLegend = parser.parse(adjustedWithLegend, 'Shareworks - 2026-12-20 Statement.pdf');
    assert.equal(resAdjLegend.parseStatus, 'error');
    assert.equal(resAdjLegend.metadata.blocked_wash_sale_adjusted, true);
    assert.deepEqual(resAdjLegend.lineItems, []);
    assert.deepEqual(resAdjLegend.rsuReleases, []);

    // 2. Wash-sale-adjusted Account Summary (with adjusted columns only, 0 wash-sale lots)
    const adjustedColsOnly = makePages(
      basePage1,
      baseReleasePage,
      [
        'Summary of Stock/Shares Holdings',
        'Fund Original Adjusted Lot Capital Gain Adjusted Cost Adjusted Total Current Current Value',
        'Acquisition Date Acquisition Impact Basis * Cost Basis Shares Price per',
        'Date Per Share * You Share',
      ].join('\n'),
    );
    const resAdjCols = parser.parse(adjustedColsOnly, 'statement_1.pdf');
    assert.equal(resAdjCols.parseStatus, 'error');
    assert.equal(resAdjCols.metadata.blocked_wash_sale_adjusted, true);
    assert.deepEqual(resAdjCols.lineItems, []);

    // 3. Original Account Summary (standard columns + generic * cost basis footnote -> MUST parse)
    const originalPages = makePages(
      basePage1,
      baseReleasePage,
      [
        'Summary of Stock/Shares Holdings',
        'Fund Acquisition Date Lot Capital Gain Cost Basis * Cost Basis Per Total Current Price Current Value',
        '* The cost basis displayed here may not be equal to the original purchase price and may have been adjusted after this transaction has settled.',
      ].join('\n'),
    );
    const resOrig = parser.parse(originalPages, 'statement_2.pdf');
    assert.equal(resOrig.parseStatus, 'parsed');
    assert.equal(resOrig.metadata.blocked_wash_sale_adjusted, undefined);
    assert.equal(resOrig.rsuReleases.length, 1);
    assert.ok(resOrig.lineItems.length > 0);
  });
});

describe('Shareworks1099BParserTests', () => {
  const parser = new Shareworks1099BParser();
  const samplePages = makePages(
    'STOCK PLAN ACCOUNT\n2025 FORM 1099\nwww.shareworks.com\nPlan Number: PLAN01\nAccount Number: ****2002',
    'Important Tax Information\nMorgan Stanley Capital Management\nAlice Example',
    [
      'CONSOLIDATED TAX SUMMARY',
      'FORM 1099-DIV',
      '1a Total ordinary dividends $120.50',
      '1b Qualified dividends $85.00',
      '2a Total capital gain distr. $0.00',
      '4 Federal income tax withheld $0.00',
      '7 Foreign tax paid $12.30',
      'FORM 1099-B',
      '1d PROCEEDS $62,000.00',
      'COVERED SECURITIES $0.00',
      'NONCOVERED SECURITIES $62,000.00',
      '1e COST OR OTHER BASIS OF COVERED SECURITIES $0.00',
      '1g WASH SALE LOSS DISALLOWED $450.00',
      '4 FEDERAL INCOME TAX WITHHELD $0.00',
    ].join('\n'),
    [
      'DETAIL FOR FORM 1099-B',
      'Total Short Term – Noncovered Securities $40,000.00 $39,500.00 $300.00',
      'Total Long Term - Noncovered Securities $22,000.00 $14,000.00 $150.00',
    ].join('\n'),
  );

  it('parses 1099b and flags noncovered basis trap', () => {
    assert.ok(parser.canParse(samplePages, 'sw_1099.pdf') >= 0.9);
    const res = parser.parse(samplePages, 'sw_1099.pdf');

    assert.equal(res.parserName, 'shareworks_1099b');
    assert.equal(res.docCategory, 'form_1099_b');
    assert.equal(res.docOwner, 'user');
    assert.equal(res.taxYear, 2025);
    assert.equal(res.accountLast4, '2002');
    assert.equal(res.planNumber, 'PLAN01');
    assert.equal(res.suggestedFolderCategory, '1099s');
    assert.equal(res.suggestedFilename, 'Form 1099-B - Shareworks (2002).pdf');

    assert.equal(res.metadata.noncovered_basis_trap, true);
    assert.ok(String(res.metadata.noncovered_basis_message).includes('$0.00'));
    assert.ok(String(res.metadata.noncovered_basis_message).includes('8949'));
    assert.ok(res.arithmeticChecks.every((c) => c.passed));

    const st = res.lineItems.find((i) => i.category === 'cap_gain_short_term')!;
    const lt = res.lineItems.find((i) => i.category === 'cap_gain_long_term')!;
    assert.equal(st.amountCents, 80000);
    assert.equal(st.sourceMetadata.proceeds_cents, 4000000);
    assert.equal(st.sourceMetadata.informational_basis_cents, 3950000);
    assert.equal(st.sourceMetadata.wash_sale_cents, 30000);
    assert.equal(st.sourceMetadata.irs_reported_basis_cents, 0);
    assert.equal(lt.amountCents, 815000);

    const divOrd = res.lineItems.find((i) => i.category === 'dividend_ordinary')!;
    assert.equal(divOrd.amountCents, 12050);
    const divQual = res.lineItems.find((i) => i.category === 'dividend_qualified')!;
    assert.equal(divQual.amountCents, 8500);
    assert.equal(divQual.amountScope, 'informational');
    const ftax = res.lineItems.find((i) => i.category === 'foreign_tax_paid')!;
    assert.equal(ftax.amountCents, 1230);
  });

  it('1099b proceeds mismatch triggers warning', () => {
    const pages = makePages(
      'STOCK PLAN ACCOUNT\n2025 FORM 1099\nwww.shareworks.com\nPlan Number: PLAN01\nAccount: ****2002',
      'CONSOLIDATED TAX SUMMARY\nFORM 1099-B\n1d PROCEEDS $99,999.00\n1g WASH SALE LOSS DISALLOWED $0.00',
      'Total Short Term - Noncovered Securities $10,000.00 $9,000.00 $0.00',
    );
    const res = parser.parse(pages, 'mismatch.pdf');
    assert.ok(res.warnings.some((w) => w.code === 'shareworks_1099b_proceeds_mismatch'));
  });

  it('blocks wash-sale-adjusted Shareworks 1099-B statement', () => {
    const pages = makePages(
      'STOCK PLAN ACCOUNT\n2025 FORM 1099 (Wash Sale Adjusted)\nwww.shareworks.com\nPlan Number: PLAN01\nAccount Number: ****2002',
      'CONSOLIDATED TAX SUMMARY\nFORM 1099-B\n1d PROCEEDS $62,000.00\n1g WASH SALE LOSS DISALLOWED $450.00',
      'Total Short Term - Noncovered Securities $40,000.00 $39,500.00 $300.00',
    );
    assert.ok(parser.canParse(pages, 'sw_1099_adjusted.pdf') >= 0.9);
    const res = parser.parse(pages, 'sw_1099_adjusted.pdf');
    assert.equal(res.parseStatus, 'error');
    assert.equal(res.docCategory, 'form_1099_b');
    assert.equal(res.taxYear, 2025);
    assert.deepEqual(res.lineItems, []);
    assert.equal(res.metadata.blocked_wash_sale_adjusted, true);
    assert.equal(res.suggestedFolderCategory, 'Needs Review');
    assert.ok(
      res.warnings.some(
        (w) => w.code === 'shareworks_wash_sale_adjusted_blocked' && w.severity === 'error',
      ),
    );
  });

  it('blocks standalone Shareworks Stock Plan Transactions Supplement', () => {
    const pages = makePages(
      'Morgan Stanley\nwww.shareworks.com\nPlan Number: PLAN01\nAccount Number: ****2002\n2025 Stock Plan Transactions Supplement\nAdjusted Cost Basis and Wash Sale Summary',
    );
    assert.equal(new ShareworksQuarterlyParser().canParse(pages, 'supplement.pdf'), 0.0);
    assert.ok(parser.canParse(pages, 'supplement.pdf') >= 0.9);
    const res = parser.parse(pages, 'supplement.pdf');
    assert.equal(res.parseStatus, 'error');
    assert.equal(res.docCategory, 'form_1099_b');
    assert.equal(res.taxYear, 2025);
    assert.deepEqual(res.lineItems, []);
    assert.equal(res.metadata.blocked_wash_sale_adjusted, true);
    assert.equal(res.suggestedFolderCategory, 'Needs Review');
    assert.ok(
      res.warnings.some(
        (w) => w.code === 'shareworks_wash_sale_adjusted_blocked' && w.severity === 'error',
      ),
    );
  });
});

describe('Forms1099ParsersTests', () => {
  it('apple savings 1099 int', () => {
    const parser = new AppleSavings1099IntParser();
    const pages = makePages(
      [
        'Goldman Sachs Bank USA',
        'Apple Card Savings',
        '2025 Form 1099-INT',
        'Recipient: Alice Example',
        'Account Number: ****9012',
        '1 Interest income $1,250.00',
        '2 Early withdrawal penalty $0.00',
        '3 Interest on U.S. Savings Bonds and Treasury obligations $0.00',
        '4 Federal income tax withheld $25.00',
        '6 Foreign tax paid $0.00',
        '8 Tax-exempt interest $0.00',
        '17 State tax withheld $0.00',
      ].join('\n'),
    );
    assert.ok(parser.canParse(pages, 'apple_1099.pdf') >= 0.9);
    const res = parser.parse(pages, 'apple_1099.pdf');
    assert.equal(res.docCategory, 'form_1099_int');
    assert.equal(res.docOwner, 'user');
    assert.equal(res.accountLast4, '9012');
    assert.equal(res.taxYear, 2025);
    assert.equal(res.suggestedFolderCategory, '1099s');
    assert.equal(res.suggestedFilename, 'Form 1099-INT - Apple Savings (9012).pdf');
    const interest = res.lineItems.find((i) => i.category === 'interest_income')!;
    assert.equal(interest.amountCents, 125000);
    const fedWh = res.lineItems.find((i) => i.category === 'withholding_fed')!;
    assert.equal(fedWh.amountCents, 2500);
  });

  it('chase 1099 int summary details crosscheck and bonus note', () => {
    const parser = new Chase1099IntParser();
    const pages = makePages(
      [
        'JPMORGAN CHASE BANK, N.A.',
        '2025 Form 1099-INT',
        'BOB EXAMPLE',
        'Summary Information',
        'Account Number: ****6677   Box 1 Interest Income: $640.00',
        'INCLUDES CASH BONUS(ES)',
        'Details',
        '1 Interest income $640.00   4 Federal income tax withheld $0.00',
      ].join('\n'),
    );
    assert.ok(parser.canParse(pages, 'chase_1099.pdf') >= 0.9);
    const res = parser.parse(pages, 'chase_1099.pdf');
    assert.equal(res.docCategory, 'form_1099_int');
    assert.equal(res.docOwner, 'spouse');
    assert.equal(res.accountLast4, '6677');
    assert.equal(res.suggestedFolderCategory, '1099s');
    assert.equal(res.suggestedFilename, 'Form 1099-INT - Chase Bank (6677).pdf');
    assert.equal(res.metadata.includes_cash_bonus, true);
    assert.ok(res.arithmeticChecks.every((c) => c.passed));
    const interest = res.lineItems.find((i) => i.category === 'interest_income')!;
    assert.equal(interest.amountCents, 64000);
  });

  it('fidelity consolidated 1099 tolerates pdfplumber quirks', () => {
    const parser = new FidelityConsolidated1099Parser();
    const pages = makePages(
      [
        'FIDELITY BROKERAGE SERVICES LLC',
        '2025 TAX REPORTING STATEMENT',
        'Account No. Z00-112233',
        'ALICE EXAMPLE',
        'F orm 1099-DIV',
        '1a Total Ordinary Dividends.................... $1,234.56   1b Qualified Dividends.................... $1,000.00',
        '2a Total Capital Gain Distributions............ $45.00   4 Federal Income Tax Withheld............ $0.00',
        '5 Section 199A Dividends....................... $12.00   7 Foreign Tax Paid......................... $18.25',
        '12 Exempt-Interest Dividends................... $30.00   16 State Tax Withheld...................... $0.00',
        'F orm 1099-INT',
        '1 Interest Income.............................. $55.10   3 Interest on U.S. Savings Bonds and Treas. $210.40',
        '8 Tax-Exempt Interest.......................... $15.00',
        'F orm 1099-MISC',
        '3 Other Income................................. $25.00',
        'Note: de minimis rules may apply to original issue discount.',
      ].join('\n'),
      [
        'Summary of 1099-B Proceeds from Broker Transactions',
        'Short-termtransactionsforwhichbasisisreportedtotheIRS $10,500.00 $9,800.00 $100.00 $800.00',
        'Long-termtransactionsforwhichbasisisreportedtotheIRS $25,000.00 $20,000.00 $0.00 $5,000.00',
      ].join('\n'),
    );
    assert.ok(parser.canParse(pages, 'fid_1099.pdf') >= 0.9);
    const res = parser.parse(pages, 'fid_1099.pdf');
    assert.equal(res.docCategory, 'form_1099_consolidated');
    assert.equal(res.docOwner, 'user');
    assert.equal(res.accountLast4, '2233');
    assert.equal(res.taxYear, 2025);
    assert.equal(res.suggestedFolderCategory, '1099s');
    assert.equal(res.suggestedFilename, 'Form 1099 - Fidelity (2233).pdf');
    assert.equal(res.metadata.de_minimis_note_present, true);

    const byCat = new Map(res.lineItems.map((i) => [i.category, i]));
    assert.equal(byCat.get('dividend_ordinary')!.amountCents, 123456);
    assert.equal(byCat.get('dividend_qualified')!.amountCents, 100000);
    assert.equal(byCat.get('dividend_qualified')!.amountScope, 'informational');
    assert.equal(byCat.get('cap_gain_distrib')!.amountCents, 4500);
    assert.equal(byCat.get('foreign_tax_paid')!.amountCents, 1825);
    assert.equal(byCat.get('interest_income')!.amountCents, 5510);
    assert.equal(byCat.get('interest_us_treasury')!.amountCents, 21040);
    assert.equal(byCat.get('interest_us_treasury')!.taxableCa, false);
    assert.equal(byCat.get('other_income_misc')!.amountCents, 2500);
    assert.equal(byCat.get('cap_gain_short_term')!.amountCents, 80000);
    assert.equal(byCat.get('cap_gain_long_term')!.amountCents, 500000);
  });

  it('wealthfront consolidated 1099 and page3 interest crosscheck', () => {
    const parser = new WealthfrontConsolidated1099Parser();
    const pages = makePages(
      [
        'Wealthfront Brokerage LLC',
        '2025 Tax Information Statement',
        'Account Number: ACCT0001',
        'Alice Example',
        'Summary of 1099-DIV',
        '1a- Total ordinary dividends $400.00',
        '1b- Qualified dividends $310.00',
        '2a- Total capital gain distributions $15.00',
        '7- Foreign tax paid $9.50',
        'Summary of 1099-B',
        'Total Short-Term Gain/(Loss) $1,200.00 $1,000.00 $0.00 $200.00',
        'Total Long-Term Gain/(Loss) $3,500.00 $2,500.00 $0.00 $1,000.00',
      ].join('\n'),
      [
        'Form 1099-INT',
        '1- Interest income $1,500.00',
        '3- Interest on US Savings Bonds & Treasury obligations $650.25',
        '4- Federal income tax withheld $0.00',
        '6- Foreign tax paid $0.00',
        '8- Tax-exempt interest $0.00',
      ].join('\n'),
      ['Interest Detail', 'Total Interest $2,150.25'].join('\n'),
    );
    assert.ok(parser.canParse(pages, 'wf_1099.pdf') >= 0.9);
    const res = parser.parse(pages, 'wf_1099.pdf');
    assert.equal(res.docCategory, 'form_1099_consolidated');
    assert.equal(res.docOwner, 'user');
    assert.equal(res.accountLast4, '0001');
    assert.equal(res.taxYear, 2025);
    assert.equal(res.suggestedFolderCategory, '1099s');
    assert.equal(res.suggestedFilename, 'Form 1099 - Wealthfront (0001).pdf');
    assert.ok(res.arithmeticChecks.every((c) => c.passed));
    const byCat = new Map(res.lineItems.map((i) => [i.category, i]));
    assert.equal(byCat.get('interest_income')!.amountCents, 150000);
    assert.equal(byCat.get('interest_us_treasury')!.amountCents, 65025);
    assert.equal(byCat.get('dividend_ordinary')!.amountCents, 40000);
    assert.equal(byCat.get('cap_gain_short_term')!.amountCents, 20000);
    assert.equal(byCat.get('cap_gain_long_term')!.amountCents, 100000);
  });

  it('unrelated text returns zero can_parse', () => {
    const unrelated = makePages('Random Utility Bill\nAmount Due $50.00');
    for (const parser of [
      new ShareworksQuarterlyParser(),
      new Shareworks1099BParser(),
      new AppleSavings1099IntParser(),
      new Chase1099IntParser(),
      new FidelityConsolidated1099Parser(),
      new WealthfrontConsolidated1099Parser(),
      new FidelityNetBenefits401kParser(),
      new AppleCardStatementParser(),
      new W2Parser(),
      new PriorYearReturnParser(),
    ]) {
      assert.equal(parser.canParse(unrelated, 'other.pdf'), 0.0);
    }
  });

  it('chase and wealthfront crosscheck warnings', () => {
    const chase = new Chase1099IntParser();
    const chaseRes = chase.parse(
      makePages(
        'JPMORGAN CHASE BANK\n2025 Form 1099-INT\nBOB EXAMPLE\n' +
          'Account Number: ****6677   Box 1 Interest Income: $500.00\n' +
          'Details\n1 Interest income $400.00',
      ),
      'chase_bad.pdf',
    );
    assert.ok(chaseRes.warnings.some((w) => w.code === 'chase_1099int_mismatch'));

    const wf = new WealthfrontConsolidated1099Parser();
    const wfRes = wf.parse(
      makePages(
        'Wealthfront Brokerage LLC\n2025 Tax Information Statement\nAccount Number: ACCT0001',
        'Form 1099-INT\n1- Interest income $100.00\n3- Interest on US Savings Bonds & Treasury obligations $50.00',
        'Total Interest $999.00',
      ),
      'wf_bad.pdf',
    );
    assert.ok(wfRes.warnings.some((w) => w.code === 'wealthfront_interest_mismatch'));
  });
});

describe('StatementsOtherParsersTests', () => {
  it('fidelity netbenefits 401k excluded wrapper', () => {
    const parser = new FidelityNetBenefits401kParser();
    const pages = makePages(
      [
        'Fidelity NetBenefits',
        'Acme Corp 401(k) Plan',
        'Alice Example',
        'Statement Period: 07/01/2026 to 09/30/2026',
        'Account Number: ****4411',
        'Your Contributions $5,750.00',
        'Employer Contributions $2,875.00',
        'Change in Market Value $4,200.00',
        'Ending Balance $78,500.00',
      ].join('\n'),
    );
    assert.ok(parser.canParse(pages, '401k.pdf') >= 0.9);
    const res = parser.parse(pages, '401k.pdf');
    assert.equal(res.docCategory, 'retirement_401k');
    assert.equal(res.taxWrapper, 'tax_deferred_401k_ira');
    assert.equal(res.docOwner, 'user');
    assert.equal(res.taxYear, 2026);
    assert.equal(res.suggestedFolderCategory, 'Brokerage');
    assert.equal(res.suggestedFilename, 'Fidelity 401k - 2026 Q3 Statement.pdf');
    assert.equal(res.lineItems.length, 4);
    for (const item of res.lineItems) {
      assert.equal(item.amountScope, 'informational');
      assert.equal(item.taxableFed, false);
      assert.equal(item.taxableCa, false);
      assert.equal(item.taxableNy, false);
      assert.equal(item.taxableFica, false);
    }
    const bal = res.lineItems.find((i) => i.category === 'retirement_balance')!;
    assert.equal(bal.amountCents, 7850000);
  });

  it('apple card co-owners joint and non-taxable daily cash', () => {
    const parser = new AppleCardStatementParser();
    const pages = makePages(
      [
        'Apple Card',
        'Goldman Sachs Bank USA',
        'Apple Card Co-Owners',
        'Alice Example and Bob Example',
        'Statement Period: 08/01/2026 - 08/31/2026',
        'Total Balance $415.25',
        'Total payments for this period -$1,200.00',
        'Total charges, credits, and returns for this period $415.25',
        'Total Daily Cash to account $12.50',
      ].join('\n'),
    );
    assert.ok(parser.canParse(pages, 'apple_card.pdf') >= 0.9);
    const res = parser.parse(pages, 'apple_card.pdf');
    assert.equal(res.docCategory, 'credit_card');
    assert.equal(res.taxWrapper, 'credit_card');
    assert.equal(res.docOwner, 'joint');
    assert.equal(res.taxYear, 2026);
    assert.equal(res.suggestedFolderCategory, 'Credit Cards');
    assert.equal(res.suggestedFilename, 'Apple Card - 2026-08 Statement.pdf');
    const daily = res.lineItems.find((i) => i.category === 'credit_card_daily_cash')!;
    assert.equal(daily.amountCents, 1250);
    assert.ok(daily.explanation.includes('76-96'));
    for (const item of res.lineItems) {
      assert.equal(item.amountScope, 'informational');
      assert.equal(item.taxableFed, false);
      assert.equal(item.taxableCa, false);
      assert.equal(item.taxableNy, false);
    }
  });
});

describe('W2AndPriorReturnParsersTests', () => {
  it('w2 parser extracts boxes 1 to 17', () => {
    const parser = new W2Parser();
    const pages = makePages(
      [
        'Form W-2 Wage and Tax Statement 2025',
        'Employer: Acme Corp, Inc.',
        'Employee: Alice Example',
        '1 Wages, tips, other comp. $210,000.00   2 Federal income tax withheld $42,000.00',
        '3 Social security wages $160,000.00   4 Social security tax withheld $9,920.00',
        '5 Medicare wages and tips $233,500.00   6 Medicare tax withheld $3,685.75',
        '12a D $23,500.00   12b W $4,150.00   12c DD $18,200.00',
        '15 State CA   16 State wages, tips, etc. $214,150.00   17 State income tax $18,500.00',
        '15 State NY   16 State wages, tips, etc. $42,000.00   17 State income tax $2,800.00',
      ].join('\n'),
    );
    assert.ok(parser.canParse(pages, 'w2.pdf') >= 0.9);
    const res = parser.parse(pages, 'w2.pdf');
    assert.equal(res.docCategory, 'w2');
    assert.equal(res.docOwner, 'user');
    assert.equal(res.taxYear, 2025);
    assert.equal(res.suggestedFolderCategory, 'W-2');

    const byCat = new Map(res.lineItems.map((i) => [i.category, i]));
    assert.equal(byCat.get('w2_box1_wages')!.amountCents, 21000000);
    assert.equal(byCat.get('withholding_fed')!.amountCents, 4200000);
    assert.equal(byCat.get('w2_box3_ss_wages')!.amountCents, 16000000);
    assert.equal(byCat.get('withholding_oasdi')!.amountCents, 992000);
    assert.equal(byCat.get('w2_box5_medicare_wages')!.amountCents, 23350000);
    assert.equal(byCat.get('withholding_medicare')!.amountCents, 368575);
    assert.equal(byCat.get('w2_box12_d')!.amountCents, 2350000);
    assert.equal(byCat.get('w2_box12_w')!.amountCents, 415000);
    assert.equal(byCat.get('w2_box12_w')!.taxableCa, true);
    assert.equal(byCat.get('w2_box12_dd')!.amountCents, 1820000);
    assert.equal(byCat.get('w2_box16_ca_wages')!.amountCents, 21415000);
    assert.equal(byCat.get('withholding_ca')!.amountCents, 1850000);
    assert.equal(byCat.get('w2_box16_ny_wages')!.amountCents, 4200000);
    assert.equal(byCat.get('withholding_ny')!.amountCents, 280000);
  });

  it('prior year return parser requires confirmation', () => {
    const parser = new PriorYearReturnParser();
    const pages = makePages(
      [
        'Form 1040 U.S. Individual Income Tax Return 2025',
        'Married filing jointly',
        '11 Adjusted gross income $425,000.00',
        '24 Total tax $82,450.00',
      ].join('\n'),
      [
        'California Form 540 California Resident Income Tax Return 2025',
        '17 CA AGI $429,150.00',
        '64 Total tax $33,120.00',
      ].join('\n'),
      [
        'New York Form IT-203 Nonresident and Part-Year Resident Income Tax Return 2025',
        '19 Federal AGI $425,000.00',
        '50 NY tax $3,400.00',
      ].join('\n'),
    );
    assert.ok(parser.canParse(pages, '2025_return.pdf') >= 0.9);
    const res = parser.parse(pages, '2025_return.pdf');
    assert.equal(res.docCategory, 'tax_return');
    assert.equal(res.docOwner, 'joint');
    assert.equal(res.taxYear, 2025);
    assert.equal(res.suggestedFolderCategory, 'Tax Returns');
    assert.equal(res.parseStatus, 'needs_confirmation');
    assert.ok(res.lineItems.length >= 6);
    for (const item of res.lineItems) {
      assert.equal(item.confidenceStatus, 'needs_confirmation');
    }
    const byCat = new Map(res.lineItems.map((i) => [i.category, i]));
    assert.equal(byCat.get('prior_year_fed_agi')!.amountCents, 42500000);
    assert.equal(byCat.get('prior_year_fed_total_tax')!.amountCents, 8245000);
    assert.equal(byCat.get('prior_year_ca_agi')!.amountCents, 42915000);
    assert.equal(byCat.get('prior_year_ca_total_tax')!.amountCents, 3312000);
    assert.equal(byCat.get('prior_year_ny_total_tax')!.amountCents, 340000);
  });

  it('real pdf quirks regression suite', () => {
    const appleRes = new AppleSavings1099IntParser().parse(
      makePages(
        'Goldman Sachs Bank USA\nForm 1099-INT\n' +
          'Your Savings account updates are sent to email\n' +
          'Tax Year: 2024 Account Number: 9999993344\nAlice Example\n' +
          '1. INTEREST INCOME 85.20\n',
      ),
      'apple.pdf',
    );
    assert.equal(appleRes.accountLast4, '3344');
    assert.equal(appleRes.suggestedFilename, 'Form 1099-INT - Apple Savings (3344).pdf');

    const chaseRes = new Chase1099IntParser().parse(
      makePages(
        'JPMORGAN CHASE BANK, N.A.\nTax Year 2024 Form 1099-INT\nBOB EXAMPLE\n' +
          'Summary of Form 1099-INT: Interest Income\n' +
          '1. Interest income $250.40 10. Market discount $0.00\n' +
          'Details of Form 1099-INT - Interest Income\n' +
          'Account Number Box #1 Box #2\n' +
          '99996677 $250.40 $0.00 $0.00\n' +
          'INCLUDES CASH BONUS(ES) OF $200.00\n',
      ),
      'chase.pdf',
    );
    assert.equal(chaseRes.accountLast4, '6677');
    assert.equal(chaseRes.lineItems[0]!.amountCents, 25040);
    assert.ok(chaseRes.arithmeticChecks.every((c) => c.passed));

    const wfRes = new WealthfrontConsolidated1099Parser().parse(
      makePages(
        'Wealthfront Brokerage LLC Tax Information Statement Date: 01/21/2025 2024\n' +
          'Account ACCT0001\nAlice Example\n',
        'INTEREST INCOME 2024 1099-INT\n' +
          '1- Interest income (not included in line 3) 315.40\n' +
          '3- Interest on US Savings Bonds & Treasury obligations 0.00\n',
        '315.40 Total Interest\n',
      ),
      'wf.pdf',
    );
    assert.equal(wfRes.taxYear, 2024);
    assert.equal(wfRes.accountLast4, '0001');
    assert.equal(wfRes.lineItems[0]!.amountCents, 31540);

    const sw1099Res = new Shareworks1099BParser().parse(
      makePages(
        'STOCK PLAN ACCOUNT\nFORM 1099 FOR 2025\nPlan Number: PLAN01\n' +
          'Account Number: 1122334455\nVisit www.shareworks.com/login\n' +
          '1d. PROCEEDS $500.00\n1e. COST OR OTHER BASIS OF COVERED SECURITIES $0.00\n' +
          '1g. WASH SALE LOSS DISALLOWED $0.00\n' +
          'Total Short Term – Noncovered Securities $500.00 $400.00 $0.00\n',
      ),
      'sw_1099.pdf',
    );
    assert.equal(sw1099Res.accountLast4, '4455');
    assert.ok(sw1099Res.warnings.some((w) => w.code === 'noncovered_1099b_trap'));

    const swQ = new ShareworksQuarterlyParser().parse(
      makePages(
        'STATEMENT For the Period July 1 — September 30, 2026\nMorgan Stanley\nwww.shareworks.com\n' +
          'Plan Number: PLAN01\nAccount Number: CS****1001\nOpening Value 10.000\nClosing Value 15.000\nShare Price $52.0000\n',
        'SHARE PURCHASE AND HOLDINGS\n8/16/26 Release 5.000 55.0000\n',
        'STOCK OPTION AND AWARD ACTIVITY\n8/16/26 Release GRNT001 10.000 $275.00 $275.00 $0.00\n8/18/26 RST 54.8000 5.000\n5.000\n',
      ),
      'sw_q.pdf',
    );
    const rsuInc = swQ.lineItems.find((i) => i.category === 'rsu_income')!;
    assert.equal(rsuInc.amountCents, 55000);
  });
});
