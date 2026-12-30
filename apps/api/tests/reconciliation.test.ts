import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AccountRecord, DocumentRecord, LineItemRecord } from '@w2fu/shared';
import { AccountRegistry, inferOwnerFromText } from '../src/account-registry.js';
import { parseDollarsToCents, parseUsDate } from '../src/parsers/base.js';
import { reconcileTaxYear } from '../src/reconciliation.js';
import { FakeDatabase } from './helpers/fake-db.js';

function makeDoc(partial: Partial<DocumentRecord> & Pick<DocumentRecord, 'id'>): DocumentRecord {
  return {
    sha256: `sha-${partial.id}`,
    nextcloud_path: null,
    nextcloud_etag: null,
    original_filename: `${partial.id}.pdf`,
    cache_filename: `${partial.id}.pdf`,
    size_bytes: 100,
    tax_year: 2026,
    folder_path: '/',
    source: 'nextcloud',
    status: 'active',
    extraction_status: 'extracted',
    page_count: 1,
    text_char_count: 100,
    extraction_error: null,
    account_id: null,
    last_synced_at: null,
    doc_owner: 'user',
    doc_category: 'payslip',
    institution: null,
    parser_name: 'test',
    parser_version: '1.0',
    parse_status: 'parsed',
    parse_metadata_json: {},
    parsed_at: '2026-01-01T00:00:00Z',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

function makeItem(
  partial: Partial<LineItemRecord> &
    Pick<LineItemRecord, 'id' | 'document_id' | 'category' | 'amount_cents'>,
): LineItemRecord {
  return {
    account_id: null,
    tax_year: 2026,
    page_number: 1,
    label: partial.category,
    raw_line: null,
    owner: 'user',
    jurisdiction: 'all',
    state_code: null,
    taxable_fed: true,
    taxable_ca: true,
    taxable_ny: false,
    taxable_fica: false,
    amount_scope: 'period',
    pay_period_start: null,
    pay_period_end: null,
    parser_tier: 'tier1',
    confidence_status: 'confirmed',
    reconciliation_status: 'active',
    reconciliation_note: null,
    explanation: null,
    statement_date: null,
    source_metadata_json: {},
    original_amount_cents: null,
    original_category: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

function makeAccount(
  partial: Partial<AccountRecord> & Pick<AccountRecord, 'id' | 'tax_wrapper'>,
): AccountRecord {
  return {
    institution: 'Test',
    account_label: 'Test',
    account_last4: '',
    owner: 'user',
    plan_number: '',
    is_active: true,
    assumptions_json: {},
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

describe('ParserBaseAndReconciliationTests', () => {
  it('test_parse_dollars_to_cents_supports_trailing_minus_and_parens', () => {
    assert.equal(parseDollarsToCents('$8,575.00'), 857500);
    assert.equal(parseDollarsToCents('-$1,429.60'), -142960);
    assert.equal(parseDollarsToCents('$-1,429.60'), -142960);
    assert.equal(parseDollarsToCents('(123.45)'), -12345);
    assert.equal(parseDollarsToCents('8.10-'), -810);
    assert.equal(parseDollarsToCents('.00'), 0);
    assert.equal(parseDollarsToCents('500,000.'), 50000000);
    assert.equal(parseDollarsToCents('-500.'), -50000);
    assert.equal(parseDollarsToCents('498,200 . 00'), 49820000);
    assert.equal(parseUsDate('02/28/2026'), '2026-02-28');
    assert.equal(parseUsDate('7/16/26'), '2026-07-16');
  });

  it('test_account_registry_creates_and_reuses_accounts', async () => {
    const db = new FakeDatabase();
    const reg = new AccountRegistry(db);
    const a1 = await reg.resolveOrCreate({
      institution: 'Fidelity Brokerage',
      accountLast4: '2233',
      planNumber: '',
      owner: 'user',
      taxWrapper: 'taxable',
      label: 'Fidelity Brokerage (****2233)',
    });
    const a2 = await reg.resolveOrCreate({
      institution: 'fidelity brokerage',
      accountLast4: '2233',
      planNumber: '',
      owner: 'user',
      taxWrapper: 'taxable',
      label: 'Duplicate',
    });
    assert.equal(a1.id, a2.id);
    assert.equal(a1.assumptions_json.qualified_div_pct, 0.0);
    assert.equal(a1.assumptions_json.us_treasury_interest_pct, 0.0);

    // Reuses existing active PDF account when one document has planNumber and another omits it
    const sw1 = await reg.resolveOrCreate({
      institution: 'Shareworks',
      accountLast4: '5610',
      planNumber: '1JU',
      owner: 'user',
      taxWrapper: 'taxable',
    });
    const sw2 = await reg.resolveOrCreate({
      institution: 'Shareworks',
      accountLast4: '5610',
      planNumber: '',
      owner: 'user',
      taxWrapper: 'taxable',
    });
    assert.equal(sw1.id, sw2.id);
    assert.equal(
      (await db.listAccounts({ activeOnly: true })).filter((a) => a.account_last4 === '5610')
        .length,
      1,
    );
  });

  it('inferOwnerFromText matches display_name tokens when keywords are empty while ignoring shared surnames and generic labels', () => {
    const settings = {
      owners: {
        user: { display_name: 'Sahil Anguralla', keywords: [] },
        spouse: { display_name: 'Monali Samaddar', keywords: [] },
        joint: { display_name: 'Joint', keywords: ['joint'] },
      },
    };
    assert.equal(inferOwnerFromText('American Express (Monali)', settings), 'spouse');
    assert.equal(inferOwnerFromText('Chase Bank (Sahil)', settings), 'user');
    assert.equal(inferOwnerFromText("Sahil's Individual Fidelity Go (5162)", settings), 'user');
    assert.equal(inferOwnerFromText('Joint Checking (9999)', settings), 'joint');
    assert.equal(inferOwnerFromText('Fidelity Individual Brokerage', settings), null);

    // Shared surname ("Smith") must NOT trigger a false individual match, while first names do
    const sharedSurname = {
      owners: {
        user: { display_name: 'Alex Smith', keywords: [] },
        spouse: { display_name: 'Taylor Smith', keywords: [] },
        joint: { display_name: 'Joint', keywords: ['joint'] },
      },
    };
    assert.equal(inferOwnerFromText('Smith Brokerage Account', sharedSurname), null);
    assert.equal(inferOwnerFromText('Alex Brokerage Account', sharedSurname), 'user');
    assert.equal(inferOwnerFromText('Taylor Brokerage Account', sharedSurname), 'spouse');

    // Default generic labels ("Primary", "Spouse") must NOT falsely match generic text
    const defaultGeneric = {
      owners: {
        user: { display_name: 'Primary', keywords: [] },
        spouse: { display_name: 'Spouse', keywords: [] },
        joint: { display_name: 'Joint', keywords: ['joint'] },
      },
    };
    assert.equal(inferOwnerFromText('Primary Checking Account', defaultGeneric), null);
  });

  it('test_workday_ytd_supersedes_older_ytd_and_period_rows_without_double_counting', () => {
    const docs: DocumentRecord[] = [
      makeDoc({
        id: 'doc-workday-feb',
        status: 'active',
        tax_year: 2026,
        doc_owner: 'user',
        doc_category: 'payslip',
        institution: 'Acme Corp',
        parse_status: 'parsed',
        parse_metadata_json: { ytd_taxes_available: true },
      }),
    ];
    const items: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: 'doc-workday-feb',
        tax_year: 2026,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 580000,
        amount_scope: 'period',
        pay_period_start: '2026-02-01',
        pay_period_end: '2026-02-15',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 2,
        document_id: 'doc-workday-feb',
        tax_year: 2026,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 2400000,
        amount_scope: 'ytd',
        pay_period_start: '2026-02-01',
        pay_period_end: '2026-02-15',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 3,
        document_id: 'doc-workday-feb',
        tax_year: 2026,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 565500,
        amount_scope: 'period',
        pay_period_start: '2026-02-16',
        pay_period_end: '2026-02-28',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 4,
        document_id: 'doc-workday-feb',
        tax_year: 2026,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 3560000,
        amount_scope: 'ytd',
        pay_period_start: '2026-02-16',
        pay_period_end: '2026-02-28',
        confidence_status: 'confirmed',
      }),
    ];
    const report = reconcileTaxYear(docs, items, {});
    assert.equal(report.statusUpdates.get(1)?.[0], 'superseded_by_newer_ytd');
    assert.equal(report.statusUpdates.get(2)?.[0], 'superseded_by_newer_ytd');
    assert.equal(report.statusUpdates.get(3)?.[0], 'superseded_by_newer_ytd');
    assert.equal(report.statusUpdates.get(4)?.[0], 'active');
  });

  it('test_w2_supersedes_payslip_ytd_and_1099_supersedes_monthly', () => {
    const docs: DocumentRecord[] = [
      makeDoc({
        id: 'doc-workday',
        status: 'active',
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'payslip',
        institution: 'Acme Corp',
        parse_status: 'parsed',
        parse_metadata_json: { ytd_taxes_available: true },
      }),
      makeDoc({
        id: 'doc-w2',
        status: 'active',
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'w2',
        institution: 'Acme Corp',
        parse_status: 'parsed',
        parse_metadata_json: {},
      }),
      makeDoc({
        id: 'doc-monthly',
        status: 'active',
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'brokerage_statement',
        institution: 'Fidelity',
        account_id: 10,
        parse_status: 'parsed',
        parse_metadata_json: {},
      }),
      makeDoc({
        id: 'doc-1099',
        status: 'active',
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'form_1099_consolidated',
        institution: 'Fidelity',
        account_id: 10,
        parse_status: 'parsed',
        parse_metadata_json: {},
      }),
    ];
    const items: LineItemRecord[] = [
      makeItem({
        id: 10,
        document_id: 'doc-workday',
        tax_year: 2025,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 20000000,
        amount_scope: 'ytd',
        pay_period_end: '2025-12-31',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 11,
        document_id: 'doc-w2',
        tax_year: 2025,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 20500000,
        amount_scope: 'annual',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 12,
        document_id: 'doc-monthly',
        tax_year: 2025,
        account_id: 10,
        owner: 'user',
        category: 'dividend_ordinary',
        amount_cents: 500,
        amount_scope: 'period',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 13,
        document_id: 'doc-1099',
        tax_year: 2025,
        account_id: 10,
        owner: 'user',
        category: 'dividend_ordinary',
        amount_cents: 2450,
        amount_scope: 'annual',
        confidence_status: 'confirmed',
      }),
    ];
    const report = reconcileTaxYear(docs, items, {
      10: makeAccount({ id: 10, tax_wrapper: 'taxable' }),
    });
    assert.equal(report.statusUpdates.get(10)?.[0], 'superseded_by_w2');
    assert.equal(report.statusUpdates.get(11)?.[0], 'active');
    assert.equal(report.statusUpdates.get(12)?.[0], 'superseded_by_1099');
    assert.equal(report.statusUpdates.get(13)?.[0], 'active');
  });

  it('test_spouse_monthly_summing_flags_missing_months_and_ytd_gap', () => {
    const fixtures: [string, string, number, number][] = [
      ['01', '01/26', 935000, 1870000],
      ['02', '02/26', 935000, 2805000],
      ['07', '07/26', 935000, 7480000],
      ['09', '09/26', 985000, 9450000],
    ];
    const docs: DocumentRecord[] = fixtures.map(([m, lbl, gross, ytd]) =>
      makeDoc({
        id: `m-${m}`,
        status: 'active',
        tax_year: 2026,
        doc_owner: 'spouse',
        doc_category: 'payslip',
        institution: 'Cal Employee Connect',
        parse_status: 'parsed',
        parse_metadata_json: {
          ytd_taxes_available: false,
          ytd_gross_cents: ytd,
          gross_cents: gross,
          pay_period_label: lbl,
        },
      }),
    );
    const items: LineItemRecord[] = fixtures.map(([m, , gross], i) =>
      makeItem({
        id: 100 + i,
        document_id: `m-${m}`,
        tax_year: 2026,
        owner: 'spouse',
        category: 'wage_regular',
        amount_cents: gross,
        amount_scope: 'period',
        pay_period_start: `2026-${m}-01`,
        pay_period_end: `2026-${m}-28`,
        confidence_status: 'confirmed',
      }),
    );
    const report = reconcileTaxYear(docs, items, {});
    for (let i = 0; i < 4; i++) {
      assert.equal(report.statusUpdates.get(100 + i)?.[0], 'active');
    }
    const warningCodes = new Set(report.warnings.map((w) => w.code));
    assert.ok(warningCodes.has('missing_monthly_payslips'));
    assert.ok(warningCodes.has('monthly_ytd_gross_gap'));
    const gapWarning = report.warnings.find((w) => w.code === 'monthly_ytd_gross_gap');
    assert.equal(gapWarning?.details?.gap_cents, 5660000);
  });

  it('test_wrapper_exclusion_and_shareworks_rsu_date_dedup', () => {
    const docs: DocumentRecord[] = [
      makeDoc({
        id: 'doc-401k',
        status: 'active',
        tax_year: 2026,
        doc_owner: 'user',
        doc_category: 'retirement_401k',
        account_id: 1,
        parse_status: 'parsed',
        parse_metadata_json: {},
      }),
      makeDoc({
        id: 'doc-card',
        status: 'active',
        tax_year: 2026,
        doc_owner: 'joint',
        doc_category: 'credit_card',
        account_id: 2,
        parse_status: 'parsed',
        parse_metadata_json: {},
      }),
      makeDoc({
        id: 'doc-workday',
        status: 'active',
        tax_year: 2026,
        doc_owner: 'user',
        doc_category: 'payslip',
        institution: 'Acme Corp',
        parse_status: 'parsed',
        parse_metadata_json: { ytd_taxes_available: true },
      }),
      makeDoc({
        id: 'doc-sw',
        status: 'active',
        tax_year: 2026,
        doc_owner: 'user',
        doc_category: 'rsu_statement',
        institution: 'Shareworks',
        account_id: 3,
        parse_status: 'parsed',
        parse_metadata_json: {},
      }),
    ];
    const accounts: Record<number, AccountRecord> = {
      1: makeAccount({ id: 1, tax_wrapper: 'tax_deferred_401k_ira' }),
      2: makeAccount({ id: 2, tax_wrapper: 'credit_card' }),
      3: makeAccount({ id: 3, tax_wrapper: 'taxable' }),
    };
    const items: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: 'doc-401k',
        account_id: 1,
        tax_year: 2026,
        owner: 'user',
        category: 'retirement_balance',
        amount_cents: 7850000,
        amount_scope: 'informational',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 2,
        document_id: 'doc-card',
        account_id: 2,
        tax_year: 2026,
        owner: 'joint',
        category: 'credit_card_balance',
        amount_cents: 41525,
        amount_scope: 'informational',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 3,
        document_id: 'doc-workday',
        tax_year: 2026,
        owner: 'user',
        category: 'rsu_income',
        amount_cents: 1200000,
        amount_scope: 'ytd',
        pay_period_end: '2026-02-28',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 4,
        document_id: 'doc-sw',
        account_id: 3,
        tax_year: 2026,
        owner: 'user',
        category: 'rsu_income',
        amount_cents: 1000000,
        amount_scope: 'period',
        statement_date: '2026-02-16',
        confidence_status: 'confirmed',
      }),
      makeItem({
        id: 5,
        document_id: 'doc-sw',
        account_id: 3,
        tax_year: 2026,
        owner: 'user',
        category: 'rsu_income',
        amount_cents: 2500000,
        amount_scope: 'period',
        statement_date: '2026-07-16',
        confidence_status: 'confirmed',
      }),
    ];
    const report = reconcileTaxYear(docs, items, accounts);
    assert.equal(report.statusUpdates.get(1)?.[0], 'excluded_wrapper');
    assert.equal(report.statusUpdates.get(2)?.[0], 'excluded_wrapper');
    assert.equal(report.statusUpdates.get(3)?.[0], 'active');
    assert.equal(report.statusUpdates.get(4)?.[0], 'matched_rsu_dedup');
    assert.equal(report.statusUpdates.get(5)?.[0], 'active');
  });

  it('test_ytd_same_pay_period_end_regular_vs_offcycle_earlier_and_later', () => {
    // Case A: Off-cycle RSU check paid earlier (2026-03-16) + Regular paycheck paid later (2026-03-31),
    // both sharing pay_period_end 2026-03-31 -> Regular paycheck wins.
    const docOffEarlier = makeDoc({
      id: 'doc-z-offcycle-earlier',
      doc_owner: 'user',
      institution: 'Acme Corp',
      parse_metadata_json: { ytd_taxes_available: true },
    });
    const docRegular = makeDoc({
      id: 'doc-a-regular',
      doc_owner: 'user',
      institution: 'Acme Corp',
      parse_metadata_json: { ytd_taxes_available: true },
    });
    const itemsA: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: 'doc-z-offcycle-earlier',
        category: 'taxable_wages_fed',
        amount_cents: 4000000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-16',
      }),
      makeItem({
        id: 2,
        document_id: 'doc-z-offcycle-earlier',
        category: 'withholding_fed',
        amount_cents: 800000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-16',
      }),
      makeItem({
        id: 3,
        document_id: 'doc-a-regular',
        category: 'taxable_wages_fed',
        amount_cents: 5000000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 4,
        document_id: 'doc-a-regular',
        category: 'withholding_fed',
        amount_cents: 1000000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
    ];
    const reportA = reconcileTaxYear([docOffEarlier, docRegular], itemsA, {});
    assert.equal(reportA.statusUpdates.get(1)?.[0], 'superseded_by_newer_ytd');
    assert.equal(reportA.statusUpdates.get(2)?.[0], 'superseded_by_newer_ytd');
    assert.equal(reportA.statusUpdates.get(3)?.[0], 'active');
    assert.equal(reportA.statusUpdates.get(4)?.[0], 'active');
    assert.equal(reportA.metrics.latest_primary_payslip_end, '2026-03-31');

    // Case B: Reverse — off-cycle bonus check paid AFTER regular paycheck (2026-04-03) with same
    // pay_period_end 2026-03-31 and higher YTD -> off-cycle check wins AND updates
    // latest_primary_payslip_end to 2026-04-03 so Shareworks RSU on 2026-04-03 is deduplicated.
    const docOffLater = makeDoc({
      id: 'doc-0-offcycle-later',
      doc_owner: 'user',
      institution: 'Acme Corp',
      parse_metadata_json: { ytd_taxes_available: true },
    });
    const docSw = makeDoc({
      id: 'doc-sw',
      doc_owner: 'user',
      doc_category: 'rsu_statement',
      institution: 'Shareworks',
      account_id: 3,
    });
    const itemsB: LineItemRecord[] = [
      makeItem({
        id: 10,
        document_id: 'doc-a-regular',
        category: 'taxable_wages_fed',
        amount_cents: 5000000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 11,
        document_id: 'doc-0-offcycle-later',
        category: 'taxable_wages_fed',
        amount_cents: 6500000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-04-03',
      }),
      makeItem({
        id: 12,
        document_id: 'doc-sw',
        account_id: 3,
        category: 'rsu_income',
        amount_cents: 1500000,
        amount_scope: 'period',
        statement_date: '2026-04-03',
      }),
    ];
    const reportB = reconcileTaxYear([docRegular, docOffLater, docSw], itemsB, {
      3: makeAccount({ id: 3, tax_wrapper: 'taxable' }),
    });
    assert.equal(reportB.statusUpdates.get(10)?.[0], 'superseded_by_newer_ytd');
    assert.equal(reportB.statusUpdates.get(11)?.[0], 'active');
    assert.equal(reportB.metrics.latest_primary_payslip_end, '2026-04-03');
    assert.equal(reportB.statusUpdates.get(12)?.[0], 'matched_rsu_dedup');
  });

  it('test_ytd_same_period_and_statement_date_tie_breaks_by_higher_ytd_regardless_of_order', () => {
    const docLower = makeDoc({
      id: 'doc-zzz-lower',
      doc_owner: 'user',
      institution: 'Acme Corp',
      parse_metadata_json: { ytd_taxes_available: true },
    });
    const docHigher = makeDoc({
      id: 'doc-aaa-higher',
      doc_owner: 'user',
      institution: 'Acme Corp',
      parse_metadata_json: { ytd_taxes_available: true },
    });
    const items: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: 'doc-zzz-lower',
        category: 'taxable_wages_fed',
        amount_cents: 5000000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 2,
        document_id: 'doc-zzz-lower',
        category: 'withholding_fed',
        amount_cents: 1000000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 3,
        document_id: 'doc-aaa-higher',
        category: 'taxable_wages_fed',
        amount_cents: 6500000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 4,
        document_id: 'doc-aaa-higher',
        category: 'withholding_fed',
        amount_cents: 1330000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
    ];

    const r1 = reconcileTaxYear([docLower, docHigher], items, {});
    const r2 = reconcileTaxYear([docHigher, docLower], [...items].reverse(), {});

    for (const r of [r1, r2]) {
      assert.equal(r.statusUpdates.get(1)?.[0], 'superseded_by_newer_ytd');
      assert.equal(r.statusUpdates.get(2)?.[0], 'superseded_by_newer_ytd');
      assert.equal(r.statusUpdates.get(3)?.[0], 'active');
      assert.equal(r.statusUpdates.get(4)?.[0], 'active');
    }

    // Equal YTD wages tie broken by higher cumulative YTD taxes withheld
    const itemsTaxTie: LineItemRecord[] = [
      makeItem({
        id: 21,
        document_id: 'doc-zzz-lower',
        category: 'taxable_wages_fed',
        amount_cents: 5000000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 22,
        document_id: 'doc-zzz-lower',
        category: 'withholding_fed',
        amount_cents: 900000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 23,
        document_id: 'doc-aaa-higher',
        category: 'taxable_wages_fed',
        amount_cents: 5000000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 24,
        document_id: 'doc-aaa-higher',
        category: 'withholding_fed',
        amount_cents: 1050000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
    ];
    const rTax = reconcileTaxYear([docLower, docHigher], itemsTaxTie, {});
    assert.equal(rTax.statusUpdates.get(21)?.[0], 'superseded_by_newer_ytd');
    assert.equal(rTax.statusUpdates.get(22)?.[0], 'superseded_by_newer_ytd');
    assert.equal(rTax.statusUpdates.get(23)?.[0], 'active');
    assert.equal(rTax.statusUpdates.get(24)?.[0], 'active');
  });

  it('test_multipage_single_payslip_keeps_all_ytd_while_multicheck_pdf_supersedes_loser', () => {
    // 1) Multi-page single USOnlinePayslip: page 1 earnings + page 2 taxes & taxable wages (same dates)
    const singleMultiPageDoc = makeDoc({
      id: 'doc-online-2page',
      doc_owner: 'user',
      institution: 'Acme Corp',
      page_count: 2,
      parse_metadata_json: { ytd_taxes_available: true },
    });
    const singleItems: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: 'doc-online-2page',
        page_number: 1,
        category: 'wage_regular',
        label: 'Salary Pay',
        amount_cents: 850000,
        amount_scope: 'period',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 2,
        document_id: 'doc-online-2page',
        page_number: 1,
        category: 'wage_regular',
        label: 'Salary Pay',
        amount_cents: 5100000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 3,
        document_id: 'doc-online-2page',
        page_number: 2,
        category: 'taxable_wages_fed',
        amount_cents: 4500000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 4,
        document_id: 'doc-online-2page',
        page_number: 2,
        category: 'withholding_fed',
        amount_cents: 950000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
    ];
    const rSingle = reconcileTaxYear([singleMultiPageDoc], singleItems, {});
    assert.equal(rSingle.statusUpdates.get(1)?.[0], 'superseded_by_newer_ytd');
    assert.equal(rSingle.statusUpdates.get(2)?.[0], 'active');
    assert.equal(rSingle.statusUpdates.get(3)?.[0], 'active');
    assert.equal(rSingle.statusUpdates.get(4)?.[0], 'active');

    // 2) Two distinct checks in one PDF sharing pay_period_end (page 1 off-cycle + page 2 regular)
    const multiCheckDoc = makeDoc({
      id: 'doc-multicheck-mar',
      doc_owner: 'user',
      institution: 'Acme Corp',
      page_count: 2,
      parse_metadata_json: { ytd_taxes_available: true },
    });
    const multiItems: LineItemRecord[] = [
      makeItem({
        id: 10,
        document_id: 'doc-multicheck-mar',
        page_number: 1,
        category: 'taxable_wages_fed',
        amount_cents: 3800000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-16',
      }),
      makeItem({
        id: 11,
        document_id: 'doc-multicheck-mar',
        page_number: 1,
        category: 'withholding_fed',
        amount_cents: 760000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-16',
      }),
      makeItem({
        id: 12,
        document_id: 'doc-multicheck-mar',
        page_number: 2,
        category: 'taxable_wages_fed',
        amount_cents: 4500000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 13,
        document_id: 'doc-multicheck-mar',
        page_number: 2,
        category: 'withholding_fed',
        amount_cents: 950000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
    ];
    const rMulti = reconcileTaxYear([multiCheckDoc], multiItems, {});
    assert.equal(rMulti.statusUpdates.get(10)?.[0], 'superseded_by_newer_ytd');
    assert.equal(rMulti.statusUpdates.get(11)?.[0], 'superseded_by_newer_ytd');
    assert.equal(rMulti.statusUpdates.get(12)?.[0], 'active');
    assert.equal(rMulti.statusUpdates.get(13)?.[0], 'active');

    // 3) Two distinct checks in one PDF with IDENTICAL pay_period_end AND IDENTICAL statement_date
    const sameDateMultiItems: LineItemRecord[] = [
      makeItem({
        id: 20,
        document_id: 'doc-multicheck-mar',
        page_number: 1,
        category: 'taxable_wages_fed',
        amount_cents: 3800000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 21,
        document_id: 'doc-multicheck-mar',
        page_number: 2,
        category: 'taxable_wages_fed',
        amount_cents: 4500000,
        amount_scope: 'ytd',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
    ];
    const rSameDateMulti = reconcileTaxYear([multiCheckDoc], sameDateMultiItems, {});
    assert.equal(rSameDateMulti.statusUpdates.get(20)?.[0], 'superseded_by_newer_ytd');
    assert.equal(rSameDateMulti.statusUpdates.get(21)?.[0], 'active');
  });

  it('test_non_ytd_monthly_keeps_regular_bonus_retro_active_and_dedups_exact_copy', () => {
    const docs: DocumentRecord[] = [
      makeDoc({
        id: 'cec-mar-regular',
        doc_owner: 'spouse',
        institution: 'Cal Employee Connect',
        parse_metadata_json: {
          ytd_taxes_available: false,
          pay_period_label: '03/26',
          gross_cents: 970000,
          ytd_gross_cents: 970000,
        },
      }),
      makeDoc({
        id: 'cec-mar-regular-dup',
        doc_owner: 'spouse',
        institution: 'Cal Employee Connect',
        parse_metadata_json: {
          ytd_taxes_available: false,
          pay_period_label: '03/26',
          gross_cents: 970000,
          ytd_gross_cents: 970000,
        },
      }),
      makeDoc({
        id: 'cec-mar-bonus',
        doc_owner: 'spouse',
        institution: 'Cal Employee Connect',
        parse_metadata_json: {
          ytd_taxes_available: false,
          pay_period_label: '03/26',
          gross_cents: 300000,
          ytd_gross_cents: 1270000,
        },
      }),
      makeDoc({
        id: 'cec-mar-retro',
        doc_owner: 'spouse',
        institution: 'Cal Employee Connect',
        parse_metadata_json: {
          ytd_taxes_available: false,
          pay_period_label: '03/26',
          // Omit gross_cents intentionally to verify fallback sum of period wage_regular
          ytd_gross_cents: 1390000,
        },
      }),
    ];

    const items: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: 'cec-mar-regular',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'REGULAR',
        amount_cents: 970000,
        amount_scope: 'period',
        pay_period_start: '2026-03-01',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 2,
        document_id: 'cec-mar-regular',
        owner: 'spouse',
        category: 'withholding_fed',
        label: 'FEDERAL TAX',
        amount_cents: 150000,
        amount_scope: 'period',
        pay_period_start: '2026-03-01',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      // Exact duplicate upload of regular check (even with missing statement_date)
      makeItem({
        id: 3,
        document_id: 'cec-mar-regular-dup',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'REGULAR',
        amount_cents: 970000,
        amount_scope: 'period',
        pay_period_start: '2026-03-01',
        pay_period_end: '2026-03-31',
        statement_date: null,
      }),
      makeItem({
        id: 4,
        document_id: 'cec-mar-regular-dup',
        owner: 'spouse',
        category: 'withholding_fed',
        label: 'FEDERAL TAX',
        amount_cents: 150000,
        amount_scope: 'period',
        pay_period_start: '2026-03-01',
        pay_period_end: '2026-03-31',
        statement_date: null,
      }),
      // Ad-hoc bonus in same March pay period
      makeItem({
        id: 5,
        document_id: 'cec-mar-bonus',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'BONUS',
        amount_cents: 300000,
        amount_scope: 'period',
        pay_period_start: '2026-03-01',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-18',
      }),
      makeItem({
        id: 6,
        document_id: 'cec-mar-bonus',
        owner: 'spouse',
        category: 'withholding_fed',
        label: 'FEDERAL TAX',
        amount_cents: 66000,
        amount_scope: 'period',
        pay_period_start: '2026-03-01',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-18',
      }),
      // Supplemental retro check in same March pay period (even with same statement_date as regular!)
      makeItem({
        id: 7,
        document_id: 'cec-mar-retro',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'RETRO',
        amount_cents: 120000,
        amount_scope: 'period',
        pay_period_start: '2026-03-01',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
      makeItem({
        id: 8,
        document_id: 'cec-mar-retro',
        owner: 'spouse',
        category: 'withholding_fed',
        label: 'FEDERAL TAX',
        amount_cents: 26400,
        amount_scope: 'period',
        pay_period_start: '2026-03-01',
        pay_period_end: '2026-03-31',
        statement_date: '2026-03-31',
      }),
    ];

    const report = reconcileTaxYear(docs, items, {});
    // Regular, Bonus, and Retro all stay active
    assert.equal(report.statusUpdates.get(1)?.[0], 'active');
    assert.equal(report.statusUpdates.get(2)?.[0], 'active');
    assert.equal(report.statusUpdates.get(5)?.[0], 'active');
    assert.equal(report.statusUpdates.get(6)?.[0], 'active');
    assert.equal(report.statusUpdates.get(7)?.[0], 'active');
    assert.equal(report.statusUpdates.get(8)?.[0], 'active');

    // Exact duplicate of regular is superseded with the expected duplicate note
    assert.equal(report.statusUpdates.get(3)?.[0], 'superseded_by_newer_ytd');
    assert.equal(
      report.statusUpdates.get(3)?.[1],
      'Duplicate statement for same monthly pay period',
    );
    assert.equal(report.statusUpdates.get(4)?.[0], 'superseded_by_newer_ytd');

    // Summed gross across all 3 winning docs (970000 + 300000 + 120000 = 1390000) matches maxYtdGross (1390000) -> no gap warning
    assert.equal(
      report.warnings.some((w) => w.code === 'monthly_ytd_gross_gap'),
      false,
    );
  });

  it('test_monthly_brokerage_statements_keep_latest_ytd_only_and_exclude_non_taxable_wrappers', () => {
    const months: [string, string, number, number][] = [
      ['04', '2025-04-30', 20000, 80000],
      ['07', '2025-07-31', 25000, 155000],
      ['11', '2025-11-30', 30000, 240000],
    ];
    const docs: DocumentRecord[] = months.map(([m, endDt]) =>
      makeDoc({
        id: `fid-2025-${m}`,
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'brokerage_statement',
        institution: 'Fidelity',
        account_id: 20,
        parse_metadata_json: {
          is_consolidated: true,
          statement_date: endDt,
          accounts: [
            { account_last4: '2233', tax_wrapper: 'taxable' },
            { account_last4: '5566', tax_wrapper: 'roth' },
          ],
        },
      }),
    );

    const items: LineItemRecord[] = [];
    let nextId = 1;
    for (const [m, endDt, periodAmt, ytdAmt] of months) {
      items.push(
        makeItem({
          id: nextId++,
          document_id: `fid-2025-${m}`,
          tax_year: 2025,
          account_id: 20,
          category: 'dividend_ordinary',
          amount_cents: periodAmt,
          amount_scope: 'period',
          statement_date: endDt,
          pay_period_end: endDt,
          source_metadata_json: { account_last4: '2233', tax_wrapper: 'taxable' },
        }),
        makeItem({
          id: nextId++,
          document_id: `fid-2025-${m}`,
          tax_year: 2025,
          account_id: 20,
          category: 'dividend_ordinary',
          amount_cents: ytdAmt,
          amount_scope: 'ytd',
          statement_date: endDt,
          pay_period_end: endDt,
          source_metadata_json: { account_last4: '2233', tax_wrapper: 'taxable' },
        }),
        makeItem({
          id: nextId++,
          document_id: `fid-2025-${m}`,
          tax_year: 2025,
          account_id: 20,
          category: 'dividend_ordinary',
          amount_cents: 50000,
          amount_scope: 'informational',
          statement_date: endDt,
          pay_period_end: endDt,
          source_metadata_json: { account_last4: '5566', tax_wrapper: 'roth' },
        }),
      );
    }

    const accounts: Record<number, AccountRecord> = {
      20: makeAccount({
        id: 20,
        institution: 'Fidelity',
        account_last4: '',
        tax_wrapper: 'taxable',
      }),
    };
    const report = reconcileTaxYear(docs, items, accounts);

    // Apr (ids 1,2,3) & Jul (ids 4,5,6): taxable period+ytd superseded, roth excluded_wrapper
    assert.equal(report.statusUpdates.get(1)?.[0], 'superseded_by_newer_ytd');
    assert.equal(report.statusUpdates.get(2)?.[0], 'superseded_by_newer_ytd');
    assert.equal(report.statusUpdates.get(3)?.[0], 'excluded_wrapper');
    assert.equal(report.statusUpdates.get(4)?.[0], 'superseded_by_newer_ytd');
    assert.equal(report.statusUpdates.get(5)?.[0], 'superseded_by_newer_ytd');
    assert.equal(report.statusUpdates.get(6)?.[0], 'excluded_wrapper');

    // Nov (ids 7,8,9): period superseded, YTD active, roth excluded_wrapper
    assert.equal(report.statusUpdates.get(7)?.[0], 'superseded_by_newer_ytd');
    assert.equal(report.statusUpdates.get(8)?.[0], 'active');
    assert.equal(report.statusUpdates.get(9)?.[0], 'excluded_wrapper');
  });

  it('test_year_end_1099_supersedes_consolidated_multi_month_brokerage_statements_without_affecting_other_single_account', () => {
    const docs: DocumentRecord[] = [
      makeDoc({
        id: 'fid-stmt-oct',
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'brokerage_statement',
        institution: 'Fidelity',
        account_id: 20,
        parse_metadata_json: { is_consolidated: true, statement_date: '2025-10-31' },
      }),
      makeDoc({
        id: 'fid-stmt-nov',
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'brokerage_statement',
        institution: 'Fidelity',
        account_id: 20,
        parse_metadata_json: { is_consolidated: true, statement_date: '2025-11-30' },
      }),
      makeDoc({
        id: 'fid-1099',
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'form_1099_consolidated',
        institution: 'Fidelity',
        account_id: 21,
        parse_metadata_json: { account_last4: '2233' },
      }),
      makeDoc({
        id: 'other-broker-stmt',
        tax_year: 2025,
        doc_owner: 'user',
        doc_category: 'brokerage_statement',
        institution: 'Vanguard',
        account_id: 30,
        parse_metadata_json: { statement_date: '2025-11-30', account_last4: '7788' },
      }),
    ];

    const items: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: 'fid-stmt-oct',
        tax_year: 2025,
        account_id: 20,
        category: 'dividend_ordinary',
        amount_cents: 210000,
        amount_scope: 'ytd',
        statement_date: '2025-10-31',
      }),
      makeItem({
        id: 2,
        document_id: 'fid-stmt-nov',
        tax_year: 2025,
        account_id: 20,
        category: 'dividend_ordinary',
        amount_cents: 240000,
        amount_scope: 'ytd',
        statement_date: '2025-11-30',
      }),
      makeItem({
        id: 3,
        document_id: 'fid-stmt-nov',
        tax_year: 2025,
        account_id: 20,
        category: 'dividend_ordinary',
        amount_cents: 50000,
        amount_scope: 'informational',
        statement_date: '2025-11-30',
        source_metadata_json: { tax_wrapper: 'roth' },
      }),
      makeItem({
        id: 4,
        document_id: 'fid-1099',
        tax_year: 2025,
        account_id: 21,
        category: 'dividend_ordinary',
        amount_cents: 265000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 5,
        document_id: 'other-broker-stmt',
        tax_year: 2025,
        account_id: 30,
        category: 'dividend_ordinary',
        amount_cents: 90000,
        amount_scope: 'ytd',
        statement_date: '2025-11-30',
      }),
    ];

    const accounts: Record<number, AccountRecord> = {
      20: makeAccount({
        id: 20,
        institution: 'Fidelity',
        account_last4: '',
        tax_wrapper: 'taxable',
      }),
      21: makeAccount({
        id: 21,
        institution: 'Fidelity',
        account_last4: '2233',
        tax_wrapper: 'taxable',
      }),
      30: makeAccount({
        id: 30,
        institution: 'Vanguard',
        account_last4: '7788',
        tax_wrapper: 'taxable',
      }),
    };

    const report = reconcileTaxYear(docs, items, accounts);
    assert.equal(report.statusUpdates.get(1)?.[0], 'superseded_by_1099');
    assert.equal(report.statusUpdates.get(2)?.[0], 'superseded_by_1099');
    assert.equal(report.statusUpdates.get(3)?.[0], 'excluded_wrapper');
    assert.equal(report.statusUpdates.get(4)?.[0], 'active');
    assert.equal(report.statusUpdates.get(5)?.[0], 'active');
  });

  it('test_blocked_wash_sale_adjusted_statement_emits_error_warning', () => {
    const blockedDoc = makeDoc({
      id: 'sw-blocked-1',
      tax_year: 2026,
      doc_owner: 'user',
      doc_category: 'rsu_statement',
      institution: 'Shareworks',
      original_filename: 'Shareworks_2026_Wash_Sale_Adjusted.pdf',
      parse_status: 'error',
      parse_metadata_json: {
        blocked_wash_sale_adjusted: true,
        blocked_reason:
          'Wash-sale-adjusted Shareworks statements are blocked. Upload the original statement instead.',
      },
    });

    const report = reconcileTaxYear([blockedDoc], [], {});
    const blockedWarn = report.warnings.find(
      (w) => w.code === 'shareworks_wash_sale_adjusted_blocked',
    );
    assert.ok(blockedWarn, 'expected shareworks_wash_sale_adjusted_blocked warning');
    assert.equal(blockedWarn.severity, 'error');
    assert.ok(blockedWarn.message.includes('original statement'));
    assert.equal(
      report.warnings.some((w) => w.code === 'unmatched_document'),
      false,
    );
  });

  it('test_missing_monthly_payslips_respects_ignored_missing_periods', () => {
    const jan = makeDoc({
      id: 'cec-ig-jan',
      tax_year: 2026,
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: {
        ytd_taxes_available: false,
        pay_period_label: '01/26',
        gross_cents: 600_000,
        ytd_gross_cents: 600_000,
      },
    });
    const apr = makeDoc({
      id: 'cec-ig-apr',
      tax_year: 2026,
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: {
        ytd_taxes_available: false,
        pay_period_label: '04/26',
        gross_cents: 600_000,
        ytd_gross_cents: 1_200_000,
      },
    });
    const items: LineItemRecord[] = [
      makeItem({
        id: 501,
        document_id: jan.id,
        owner: 'spouse',
        category: 'wage_regular',
        amount_cents: 600_000,
      }),
      makeItem({
        id: 502,
        document_id: apr.id,
        owner: 'spouse',
        category: 'wage_regular',
        amount_cents: 600_000,
      }),
    ];

    // Without ignores, 02/26 and 03/26 are both missing
    const reportAll = reconcileTaxYear([jan, apr], items, {});
    const warnAll = reportAll.warnings.find((w) => w.code === 'missing_monthly_payslips');
    assert.ok(warnAll);
    assert.deepEqual(warnAll.details?.missing_periods, ['02/26', '03/26']);

    // Ignoring 2026-02 leaves only 03/26
    const reportPartial = reconcileTaxYear(
      [jan, apr],
      items,
      {},
      {
        ignoredMissingPeriods: [
          {
            id: 1,
            series_key: 'payslip|spouse|cal employee connect',
            tax_year: 2026,
            period_key: '2026-02',
            reason: 'Leave',
            created_by: 1,
            created_at: '2026-04-01T00:00:00Z',
          },
        ],
      },
    );
    const warnPartial = reportPartial.warnings.find((w) => w.code === 'missing_monthly_payslips');
    assert.ok(warnPartial);
    assert.deepEqual(warnPartial.details?.missing_periods, ['03/26']);

    // Ignoring both 2026-02 and 2026-03 suppresses the warning completely
    const reportNone = reconcileTaxYear(
      [jan, apr],
      items,
      {},
      {
        ignoredMissingPeriods: [
          {
            id: 1,
            series_key: 'payslip|spouse|cal employee connect',
            tax_year: 2026,
            period_key: '2026-02',
            reason: 'Leave',
            created_by: 1,
            created_at: '2026-04-01T00:00:00Z',
          },
          {
            id: 2,
            series_key: 'payslip|spouse|cal employee connect',
            tax_year: 2026,
            period_key: '2026-03',
            reason: 'Leave',
            created_by: 1,
            created_at: '2026-04-01T00:00:00Z',
          },
        ],
      },
    );
    assert.equal(
      reportNone.warnings.some((w) => w.code === 'missing_monthly_payslips'),
      false,
    );
  });

  it('excludes real_estate, loan_mortgage, other_asset, and other_liability wrappers from taxable income', () => {
    const wrappers = ['real_estate', 'loan_mortgage', 'other_asset', 'other_liability'] as const;
    const docs: DocumentRecord[] = wrappers.map((w, idx) =>
      makeDoc({
        id: `doc-${w}`,
        status: 'active',
        tax_year: 2026,
        doc_owner: 'joint',
        doc_category: 'bank_statement',
        account_id: 100 + idx,
        parse_status: 'parsed',
      }),
    );
    const accounts: Record<number, AccountRecord> = Object.fromEntries(
      wrappers.map((w, idx) => [100 + idx, makeAccount({ id: 100 + idx, tax_wrapper: w })]),
    );
    const items: LineItemRecord[] = wrappers.map((w, idx) =>
      makeItem({
        id: 900 + idx,
        document_id: `doc-${w}`,
        account_id: 100 + idx,
        tax_year: 2026,
        owner: 'joint',
        category: 'interest_income',
        amount_cents: 50000,
        amount_scope: 'period',
        confidence_status: 'confirmed',
      }),
    );

    const report = reconcileTaxYear(docs, items, accounts);
    for (const [idx, w] of wrappers.entries()) {
      const update = report.statusUpdates.get(900 + idx);
      assert.equal(update?.[0], 'excluded_wrapper', `Expected ${w} to be excluded_wrapper`);
    }
  });
});
