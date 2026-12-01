import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AccountRecord, DocumentRecord, LineItemRecord } from '../shared/types.js';
import { AccountRegistry } from '../src/account-registry.js';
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
    assert.equal(parseDollarsToCents('(123.45)'), -12345);
    assert.equal(parseDollarsToCents('8.10-'), -810);
    assert.equal(parseDollarsToCents('.00'), 0);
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
    const fixtures: Array<[string, string, number, number]> = [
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
});
