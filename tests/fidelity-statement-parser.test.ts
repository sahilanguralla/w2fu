import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DocumentPageRecord } from '../shared/types.js';
import { FidelityInvestmentReportParser } from '../src/parsers/fidelity-statement.js';
import { FidelityConsolidated1099Parser } from '../src/parsers/forms-1099.js';
import { ParserRegistry } from '../src/parsers/registry.js';
import { FidelityNetBenefits401kParser } from '../src/parsers/statements-other.js';
import { ParseService } from '../src/parse-service.js';
import { FakeDatabase } from './helpers/fake-db.js';

function makePages(...texts: string[]): DocumentPageRecord[] {
  return texts.map((txt, idx) => ({
    page_number: idx + 1,
    raw_text: txt,
    tables_json: [],
  }));
}

describe('FidelityInvestmentReportParserTests', () => {
  const parser = new FidelityInvestmentReportParser();
  const registry = new ParserRegistry();

  const consolidatedPages = makePages(
    [
      'INVESTMENT REPORT',
      'November 1, 2025 - November 30, 2025',
      'Fidelity Brokerage Services LLC, Member NYSE, SIPC',
      'Fidelity.com/Statements',
      'Alice Example',
      'Portfolio Summary',
      'Account Summary',
      'GENERAL INVESTMENTS Account # Z00-112233 $125,000.00',
      'ROTH IRA Account # X00-445566 $62,000.00',
      'ROLLOVER IRA Account # X00-778899 $88,000.00',
      'HEALTH SAVINGS ACCOUNT Account # H00-223344 $14,000.00',
      'Income Summary',
      'This Period Year-to-Date',
      'Taxable',
      'Dividends $250.00 $2,400.00',
      'Interest $45.50 $510.25',
      'Short-term Capital Gains - $120.00',
      'Long-term Capital Gains $80.00 $380.00',
      'Tax-exempt',
      'Dividends $15.00 $180.00',
      'Interest -- $60.00',
      'Total $390.50 $3,650.25',
      'Estimated Cash Flow',
      'Rolling 12-Month IAD $4,900.00',
    ].join('\n'),
    [
      'INVESTMENT REPORT',
      'November 1, 2025 - November 30, 2025',
      'GENERAL INVESTMENTS',
      'Account # Z00-112233',
      'Income Summary',
      'This Period Year-to-Date',
      'Taxable',
      'Dividends $250.00 $2,400.00',
      'Interest $45.50 $510.25',
      'Short-term Capital Gains - $120.00',
      'Long-term Capital Gains $80.00 $380.00',
      'Tax-exempt',
      'Dividends $15.00 $180.00',
      'Interest - $60.00',
      'Total $390.50 $3,650.25',
      'Realized Gains and Losses from Sales',
      'This Period Year-to-Date',
      'Short-term Gain $100.00 $900.00',
      'Short-term Loss -$450.00 -$1,750.00',
      'Net Short-term Gain/Loss -$350.00 -$850.00',
      'Short-term Disallowed Loss $125.00 $300.00',
      'Long-term Gain $600.00 $4,200.00',
      'Long-term Loss - -$200.00',
      'Net Long-term Gain/Loss $600.00 $4,000.00',
      'Long-term Disallowed Loss - $75.00',
      'Holdings',
      'Total Mutual Funds $90,000.00',
      'Total Stocks $35,000.00',
      'Total Holdings $125,000.00',
      'Estimated Cash Flow',
      'Estimated Annual Income (IAD) $4,100.00',
    ].join('\n'),
    [
      'INVESTMENT REPORT',
      'November 1, 2025 - November 30, 2025',
      'ROTH IRA',
      'Account # X00-445566',
      'Income Summary',
      'This Period Year-to-Date',
      'Tax-free',
      'Dividends $90.00 $1,100.00',
      'Interest $5.00 $55.00',
      'Holdings',
      'Total Holdings $62,000.00',
    ].join('\n'),
    [
      'INVESTMENT REPORT',
      'November 1, 2025 - November 30, 2025',
      'ROLLOVER IRA',
      'Account # X00-778899',
      'Income Summary',
      'This Period Year-to-Date',
      'Tax-deferred',
      'Dividends $120.00 $1,450.00',
      'Holdings',
      'Total Holdings $88,000.00',
    ].join('\n'),
    [
      'INVESTMENT REPORT',
      'November 1, 2025 - November 30, 2025',
      'HEALTH SAVINGS ACCOUNT',
      'Account # H00-223344',
      'Income Summary',
      'This Period Year-to-Date',
      'Taxable',
      'Dividends $18.00 $210.00',
      'Interest $2.00 $24.00',
      'Holdings',
      'Total Holdings $14,000.00',
    ].join('\n'),
    [
      'Important Information',
      'National Financial Services LLC, Member NYSE, SIPC.',
      'Dividends and Interest disclosure text: Dividends $99,999.00 Interest $88,888.00',
      'Net Short-term Gain/Loss $77,777.00',
    ].join('\n'),
  );

  it('matches Fidelity Investment Report with >= 0.96 confidence and does not collide with 1099 or 401(k)', () => {
    assert.ok(parser.canParse(consolidatedPages, 'Statement11302025.pdf') >= 0.96);

    const fidelity1099 = makePages(
      'FIDELITY BROKERAGE SERVICES LLC\n2025 TAX REPORTING STATEMENT\nForm 1099-DIV\nAccount No. Z00-112233',
    );
    const fidelity401k = makePages(
      'Fidelity NetBenefits\nAcme Corp 401(k) Plan\nStatement Period: 07/01/2025 to 09/30/2025',
    );

    assert.equal(parser.canParse(fidelity1099, 'fid_1099.pdf'), 0.0);
    assert.equal(parser.canParse(fidelity401k, '401k.pdf'), 0.0);
    assert.equal(
      new FidelityConsolidated1099Parser().canParse(consolidatedPages, 'Statement11302025.pdf'),
      0.0,
    );
    assert.equal(
      new FidelityNetBenefits401kParser().canParse(consolidatedPages, 'Statement11302025.pdf'),
      0.0,
    );

    const routed = registry.parseDocument(consolidatedPages, 'Statement11302025.pdf');
    assert.equal(routed.parserName, 'fidelity_investment_report');
  });

  it('extracts per-account income, realized losses, wash sales without double counting, and ignores holdings/IAD/disclosures', () => {
    const res = parser.parse(consolidatedPages, 'Statement11302025.pdf');

    assert.equal(res.docCategory, 'brokerage_statement');
    assert.equal(res.institution, 'Fidelity');
    assert.equal(res.taxYear, 2025);
    assert.equal(res.suggestedFolderCategory, 'Brokerage');
    assert.equal(res.suggestedFilename, 'Fidelity Statement - 2025-11.pdf');
    assert.equal(res.metadata['is_consolidated'], true);
    assert.equal(res.metadata['statement_date'], '2025-11-30');

    // Taxable account Z00-112233 YTD items (Portfolio Summary MUST NOT double-count!)
    const z2233Ytd = res.lineItems.filter(
      (i) => i.sourceMetadata['account_last4'] === '2233' && i.amountScope === 'ytd',
    );
    const z2233Period = res.lineItems.filter(
      (i) => i.sourceMetadata['account_last4'] === '2233' && i.amountScope === 'period',
    );

    const byCatYtd = new Map(
      z2233Ytd.map((i) => [`${i.category}:${String(i.sourceMetadata['section'] ?? '')}`, i]),
    );
    assert.equal(byCatYtd.get('dividend_ordinary:income_summary')?.amountCents, 240000);
    assert.equal(byCatYtd.get('interest_income:income_summary')?.amountCents, 51025);
    assert.equal(byCatYtd.get('cap_gain_short_term:income_summary')?.amountCents, 12000);
    assert.equal(byCatYtd.get('cap_gain_distrib:income_summary')?.amountCents, 38000);
    assert.equal(byCatYtd.get('exempt_interest_dividend:income_summary')?.amountCents, 18000);
    assert.equal(byCatYtd.get('exempt_interest_dividend:income_summary')?.taxableFed, false);
    assert.equal(byCatYtd.get('exempt_interest_dividend:income_summary')?.taxableCa, true);
    assert.equal(byCatYtd.get('interest_tax_exempt:income_summary')?.amountCents, 6000);

    // Negative Net ST Gain/Loss preserved; wash sale NOT added to Net Gain/Loss
    const stSaleYtd = byCatYtd.get('cap_gain_short_term:realized_gains');
    const ltSaleYtd = byCatYtd.get('cap_gain_long_term:realized_gains');
    assert.equal(stSaleYtd?.amountCents, -85000);
    assert.equal(stSaleYtd?.sourceMetadata['wash_sale_disallowed_cents'], 30000);
    assert.equal(ltSaleYtd?.amountCents, 400000);
    assert.equal(ltSaleYtd?.sourceMetadata['wash_sale_disallowed_cents'], 7500);

    // Wash sale informational items present and non-taxable
    const washItems = res.lineItems.filter((i) => i.category === 'wash_sale_disallowed');
    assert.ok(washItems.length >= 2);
    assert.ok(
      washItems.every((i) => i.amountScope === 'informational' && !i.taxableFed && !i.taxableCa),
    );

    // Period items present for non-zero period rows; '-' rows skipped
    assert.equal(z2233Period.find((i) => i.category === 'dividend_ordinary')?.amountCents, 25000);
    assert.equal(
      z2233Period.find(
        (i) =>
          i.category === 'cap_gain_short_term' && i.sourceMetadata['section'] === 'realized_gains',
      )?.amountCents,
      -35000,
    );
    assert.equal(
      z2233Period.find(
        (i) =>
          i.category === 'cap_gain_short_term' && i.sourceMetadata['section'] === 'income_summary',
      ),
      undefined,
    );

    // Roth & Rollover IRA are informational and non-taxable
    const rothItems = res.lineItems.filter((i) => i.sourceMetadata['account_last4'] === '5566');
    assert.ok(rothItems.length > 0);
    assert.ok(
      rothItems.every(
        (i) =>
          i.sourceMetadata['tax_wrapper'] === 'roth' &&
          i.amountScope === 'informational' &&
          !i.taxableFed &&
          !i.taxableCa &&
          !i.taxableNy,
      ),
    );
    const iraItems = res.lineItems.filter((i) => i.sourceMetadata['account_last4'] === '8899');
    assert.ok(iraItems.length > 0);
    assert.ok(
      iraItems.every(
        (i) =>
          i.sourceMetadata['tax_wrapper'] === 'tax_deferred_401k_ira' &&
          i.amountScope === 'informational' &&
          !i.taxableFed &&
          !i.taxableCa,
      ),
    );

    // HSA items marked Fed-exempt, CA-taxable
    const hsaYtd = res.lineItems.filter(
      (i) => i.sourceMetadata['account_last4'] === '3344' && i.amountScope === 'ytd',
    );
    assert.equal(hsaYtd.find((i) => i.category === 'dividend_ordinary')?.amountCents, 21000);
    assert.equal(hsaYtd.find((i) => i.category === 'interest_income')?.amountCents, 2400);
    assert.ok(
      hsaYtd.every(
        (i) =>
          i.sourceMetadata['tax_wrapper'] === 'hsa' &&
          i.taxableFed === false &&
          i.taxableCa === true,
      ),
    );

    // Holdings, IAD, and disclosure figures never leak into line items
    for (const badAmount of [
      9000000, 3500000, 12500000, 490000, 410000, 9999900, 8888800, 7777700,
    ]) {
      assert.equal(
        res.lineItems.some((i) => i.amountCents === badAmount),
        false,
        `Leaked ignored amount ${badAmount}`,
      );
    }

    // Portfolio vs per-account taxable Income Summary check passed
    const sumCheck = res.arithmeticChecks.find(
      (c) => c.check === 'fidelity_portfolio_vs_accounts_income_ytd',
    );
    assert.ok(sumCheck);
    assert.equal(sumCheck.passed, true);
    assert.deepEqual(res.warnings, []);
  });

  it('emits warning when Portfolio Summary Income YTD disagrees with sum of per-account sections', () => {
    const mismatchPages = makePages(
      [
        'INVESTMENT REPORT',
        'October 1, 2025 - October 31, 2025',
        'Fidelity Brokerage Services LLC',
        'Portfolio Summary',
        'Income Summary',
        'This Period Year-to-Date',
        'Taxable',
        'Dividends $100.00 $2,000.00',
        'Total $100.00 $2,000.00',
      ].join('\n'),
      [
        'INVESTMENT REPORT',
        'GENERAL INVESTMENTS',
        'Account # Z00-112233',
        'Income Summary',
        'This Period Year-to-Date',
        'Taxable',
        'Dividends $100.00 $1,500.00',
        'Total $100.00 $1,500.00',
      ].join('\n'),
    );

    const res = parser.parse(mismatchPages, 'Statement10312025.pdf');
    const sumCheck = res.arithmeticChecks.find(
      (c) => c.check === 'fidelity_portfolio_vs_accounts_income_ytd',
    );
    assert.equal(sumCheck?.passed, false);
    assert.ok(res.warnings.some((w) => w.code === 'fidelity_income_summary_mismatch'));
  });

  it('falls back to Portfolio Summary Income Summary on single-account statement without per-account breakdown', () => {
    const singleAccountPages = makePages(
      [
        'INVESTMENT REPORT',
        'August 1, 2025 - August 31, 2025',
        'Fidelity Brokerage Services LLC',
        'Individual - TOD',
        'Account # Z00-998877',
        'Portfolio Summary',
        'Income Summary',
        'This Period Year-to-Date',
        'Taxable',
        'Dividends $75.00 $625.00',
        'Interest $10.00 $95.00',
      ].join('\n'),
    );

    const res = parser.parse(singleAccountPages, 'Statement08312025.pdf');
    assert.equal(res.accountLast4, '8877');
    assert.equal(res.suggestedFilename, 'Fidelity Statement - 2025-08.pdf');
    assert.equal(
      res.lineItems.find((i) => i.category === 'dividend_ordinary' && i.amountScope === 'ytd')
        ?.amountCents,
      62500,
    );
    assert.equal(
      res.lineItems.find((i) => i.category === 'interest_income' && i.amountScope === 'ytd')
        ?.amountCents,
      9500,
    );
  });

  it('resolves per-account wrappers and account_ids end-to-end in ParseService and reconciles multi-month statements', async () => {
    const db = new FakeDatabase();
    const service = new ParseService(db, new ParserRegistry());

    const docOct = await db.upsertDocument({
      sha256: 'sha-fid-oct-2025',
      original_filename: 'Statement10312025.pdf',
      cache_filename: 'Statement10312025.pdf',
      size_bytes: 1000,
      tax_year: 2025,
      folder_path: '/2025/Brokerage',
      source: 'ui_upload',
      extraction_status: 'extracted',
      page_count: 3,
      text_char_count: 500,
    });
    db.documentPages.set(
      docOct.id,
      makePages(
        [
          'INVESTMENT REPORT',
          'October 1, 2025 - October 31, 2025',
          'Fidelity Brokerage Services LLC',
          'Portfolio Summary',
          'Income Summary',
          'This Period Year-to-Date',
          'Taxable',
          'Dividends $200.00 $2,150.00',
          'Total $200.00 $2,150.00',
        ].join('\n'),
        [
          'INVESTMENT REPORT',
          'October 1, 2025 - October 31, 2025',
          'GENERAL INVESTMENTS',
          'Account # Z00-112233',
          'Income Summary',
          'This Period Year-to-Date',
          'Taxable',
          'Dividends $200.00 $2,150.00',
          'Total $200.00 $2,150.00',
        ].join('\n'),
        [
          'INVESTMENT REPORT',
          'October 1, 2025 - October 31, 2025',
          'HEALTH SAVINGS ACCOUNT',
          'Account # H00-223344',
          'Income Summary',
          'This Period Year-to-Date',
          'Taxable',
          'Dividends $10.00 $192.00',
        ].join('\n'),
      ),
    );

    const docNov = await db.upsertDocument({
      sha256: 'sha-fid-nov-2025',
      original_filename: 'Statement11302025.pdf',
      cache_filename: 'Statement11302025.pdf',
      size_bytes: 1200,
      tax_year: 2025,
      folder_path: '/2025/Brokerage',
      source: 'ui_upload',
      extraction_status: 'extracted',
      page_count: consolidatedPages.length,
      text_char_count: 1000,
    });
    db.documentPages.set(docNov.id, consolidatedPages);

    await service.parseDocument(docOct.id);
    await service.parseDocument(docNov.id);

    const allAccounts = await db.listAccounts({ activeOnly: false });
    const hsaAcct = allAccounts.find((a) => a.account_last4 === '3344');
    const rothAcct = allAccounts.find((a) => a.account_last4 === '5566');
    const taxableAcct = allAccounts.find((a) => a.account_last4 === '2233');
    assert.equal(hsaAcct?.tax_wrapper, 'hsa');
    assert.equal(rothAcct?.tax_wrapper, 'roth');
    assert.equal(taxableAcct?.tax_wrapper, 'taxable');

    const allItems = await db.listLineItems({ taxYear: 2025, activeDocsOnly: true });
    const octItems = allItems.filter((i) => i.document_id === docOct.id);
    assert.ok(octItems.every((i) => i.reconciliation_status === 'superseded_by_newer_ytd'));

    const novActive = allItems.filter(
      (i) => i.document_id === docNov.id && i.reconciliation_status === 'active',
    );
    const novHsaDiv = novActive.find(
      (i) => i.account_id === hsaAcct?.id && i.category === 'dividend_ordinary',
    );
    assert.equal(novHsaDiv?.amount_cents, 21000);
    assert.equal(novHsaDiv?.amount_scope, 'ytd');

    const novRothItems = allItems.filter(
      (i) => i.document_id === docNov.id && i.account_id === rothAcct?.id,
    );
    assert.ok(novRothItems.length > 0);
    assert.ok(novRothItems.every((i) => i.reconciliation_status === 'excluded_wrapper'));
  });

  it('matches real-layout Fidelity Investment Report when back-page disclosures mention Form 1099/1099-B and account type follows Account #', () => {
    const realLayoutPages = makePages(
      [
        'INVESTMENT REPORT',
        'November 1, 2026 - November 30, 2026',
        'Fidelity Brokerage Services LLC, Member NYSE, SIPC',
        'Fidelity.com/Statements',
        'Your Portfolio Value: $150,000.00',
      ].join('\n'),
      [
        'INVESTMENT REPORT',
        'November 1, 2026 - November 30, 2026',
        'Portfolio Summary (continued)',
        'Income Summary Asset Allocation',
        'This Period Year-to-Date 5% Short Term',
        'Taxable $85.00 $1,420.00 10% Bonds',
        'Dividends 85.00 1,100.00',
        'Short-term Capital Gains - 120.00',
        'Long-term Capital Gains - 200.00',
        'Tax-exempt 15.00 80.00',
        'Dividends 15.00 80.00',
        'Total $100.00 $1,500.00 85% Domestic Stock',
        'Total $150,000 100%',
      ].join('\n'),
      [
        'INVESTMENT REPORT',
        'November 1, 2026 - November 30, 2026',
        'Account # Z00-112233',
        'Account Summary ALICE EXAMPLE - INDIVIDUAL - TOD',
        'Income Summary',
        'This Period Year-to-Date',
        'Taxable $85.00 $1,420.00',
        'Dividends 85.00 1,100.00',
        'Short-term Capital Gains - 120.00',
        'Long-term Capital Gains - 200.00',
        'Tax-exempt 15.00 80.00',
        'Dividends 15.00 80.00',
        'Total $100.00 $1,500.00',
      ].join('\n'),
      [
        'INVESTMENT REPORT',
        'November 1, 2026 - November 30, 2026',
        'Account # Z00-112233',
        'ALICE EXAMPLE - INDIVIDUAL - TOD',
        'Realized Gains and Losses from Sales',
        '(May not reflect all gains and losses due to incomplete cost basis)',
        'This Period Year-to-Date',
        'Net Short-term Gain/Loss -250.00 -600.00',
        'Short-term Loss -250.00 -600.00',
        'Short-term Disallowed Loss 20.00 45.00',
        'Total Stock Funds 80.00% $120,000.00 $125,000.00 $110,000.00 $15,000.00 $900.00',
      ].join('\n'),
      [
        'INVESTMENT REPORT',
        'November 1, 2026 - November 30, 2026',
        'Account # X00-445566',
        'Account Summary ALICE EXAMPLE - ROTH IRA',
        'Income Summary',
        'This Period Year-to-Date',
        'Tax-exempt 40.00 500.00',
        'Dividends 40.00 500.00',
        'Total $40.00 $500.00',
      ].join('\n'),
      [
        'Information About Your Fidelity Statement',
        'National Financial Services LLC, Member NYSE, SIPC.',
        'Cost basis information is reported to the IRS on Form 1099 and Form 1099-B.',
        'Income Summary Shows income by tax status for the statement and year-to-date periods.',
        'Dividends 99,999.00 99,999.00',
      ].join('\n'),
    );

    assert.ok(parser.canParse(realLayoutPages, 'Statement11302026.pdf') >= 0.96);
    const res = parser.parse(realLayoutPages, 'Statement11302026.pdf');
    assert.equal(res.parseStatus, 'parsed');
    assert.equal(res.taxYear, 2026);
    assert.equal(res.suggestedFilename, 'Fidelity Statement - 2026-11.pdf');

    // Account Z00-112233 classified taxable, X00-445566 classified roth (type appears AFTER Account #)
    const accts = res.metadata['accounts'] as Array<{ account_last4: string; tax_wrapper: string }>;
    assert.equal(accts.find((a) => a.account_last4 === '2233')?.tax_wrapper, 'taxable');
    assert.equal(accts.find((a) => a.account_last4 === '5566')?.tax_wrapper, 'roth');

    // Taxable YTD items accurate, Roth informational only, back-page disclosure prose ignored
    const zYtd = res.lineItems.filter(
      (i) => i.sourceMetadata['account_last4'] === '2233' && i.amountScope === 'ytd',
    );
    assert.equal(zYtd.find((i) => i.category === 'dividend_ordinary')?.amountCents, 110000);
    assert.equal(zYtd.find((i) => i.category === 'exempt_interest_dividend')?.amountCents, 8000);
    assert.equal(
      zYtd.find(
        (i) =>
          i.category === 'cap_gain_short_term' && i.sourceMetadata['section'] === 'realized_gains',
      )?.amountCents,
      -60000,
    );
    assert.equal(
      res.lineItems.some((i) => i.amountCents === 9999900),
      false,
    );

    // Portfolio vs taxable per-account sum check passes cleanly
    const sumCheck = res.arithmeticChecks.find(
      (c) => c.check === 'fidelity_portfolio_vs_accounts_income_ytd',
    );
    assert.equal(sumCheck?.passed, true);
    assert.deepEqual(res.warnings, []);
  });
});
