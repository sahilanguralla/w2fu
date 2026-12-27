import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  AccountRecord,
  DocumentRecord,
  IgnoredMissingPeriodRecord,
  LineItemRecord,
} from '@w2fu/shared';
import { buildDocumentGroups, buildDocumentSeriesKey } from '../src/document-groups.js';

function makeDoc(partial: Partial<DocumentRecord> & Pick<DocumentRecord, 'id'>): DocumentRecord {
  return {
    sha256: `sha-${partial.id}`,
    nextcloud_path: `/Taxes/${partial.tax_year ?? 2026}/${partial.id}.pdf`,
    nextcloud_etag: '"e"',
    original_filename: `${partial.id}.pdf`,
    cache_filename: `${partial.id}.pdf`,
    size_bytes: 1000,
    tax_year: 2026,
    folder_path: `/${partial.tax_year ?? 2026}`,
    source: 'nextcloud',
    status: 'active',
    extraction_status: 'extracted',
    page_count: 1,
    text_char_count: 200,
    extraction_error: null,
    account_id: null,
    last_synced_at: null,
    doc_owner: 'user',
    doc_category: 'payslip',
    institution: 'Workday Employer',
    parser_name: 'test',
    parser_version: '1.0',
    parse_status: 'parsed',
    parse_metadata_json: {},
    parsed_at: '2026-01-15T00:00:00Z',
    duplicate_of_document_id: null,
    created_at: '2026-01-15T00:00:00Z',
    updated_at: '2026-01-15T00:00:00Z',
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
    created_at: '2026-01-15T00:00:00Z',
    updated_at: '2026-01-15T00:00:00Z',
    ...partial,
  };
}

function makeAccount(
  partial: Partial<AccountRecord> & Pick<AccountRecord, 'id' | 'tax_wrapper'>,
): AccountRecord {
  return {
    institution: 'Test',
    account_label: 'Test',
    account_last4: '1234',
    owner: 'user',
    plan_number: '',
    is_active: true,
    assumptions_json: {},
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

describe('Document Series Grouping & Missing-Period Detection', () => {
  it('builds canonical normalized series keys and enforces strict individual owner filtering', () => {
    assert.equal(
      buildDocumentSeriesKey('Payslip', 'user', '  Workday   Employer '),
      'payslip|user|workday employer',
    );
    assert.equal(buildDocumentSeriesKey(null, null, null), 'unclassified|unassigned|unknown');

    const docs = [
      makeDoc({ id: 'd1', doc_owner: 'user', doc_category: 'payslip', institution: 'Acme Corp' }),
      makeDoc({
        id: 'd2',
        doc_owner: 'spouse',
        doc_category: 'payslip',
        institution: 'Cal Employee Connect',
      }),
      makeDoc({
        id: 'd3',
        doc_owner: 'joint',
        doc_category: 'brokerage_statement',
        institution: 'Fidelity',
      }),
      makeDoc({ id: 'd4', doc_owner: null, doc_category: null, institution: null }),
    ];

    const allRes = buildDocumentGroups({
      documents: docs,
      lineItems: [],
      accountsById: new Map(),
      ignoredPeriods: [],
      asOfDate: '2026-04-20',
    });
    assert.equal(allRes.groups.length, 4);
    assert.deepEqual(allRes.available_owners, ['user', 'spouse', 'joint', 'unassigned']);

    const userOnly = buildDocumentGroups({
      documents: docs,
      lineItems: [],
      accountsById: new Map(),
      ignoredPeriods: [],
      ownerFilter: 'user',
      asOfDate: '2026-04-20',
    });
    assert.equal(userOnly.groups.length, 1);
    assert.equal(userOnly.groups[0]?.doc_owner, 'user');
    assert.equal(userOnly.total_documents, 1);

    const unassignedOnly = buildDocumentGroups({
      documents: docs,
      lineItems: [],
      accountsById: new Map(),
      ignoredPeriods: [],
      ownerFilter: 'unassigned',
      asOfDate: '2026-04-20',
    });
    assert.equal(unassignedOnly.groups.length, 1);
    assert.equal(unassignedOnly.groups[0]?.doc_owner, null);
  });

  it('detects semi-monthly Workday payslip gaps, respects ignored periods, and does not double-count YTD totals', () => {
    const p1 = makeDoc({
      id: 'wd-jan1',
      tax_year: 2026,
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday Employer',
      parse_metadata_json: { pay_frequency: 'semi_monthly', ytd_taxes_available: true },
    });
    const p2 = makeDoc({
      id: 'wd-feb1',
      tax_year: 2026,
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday Employer',
      parse_metadata_json: { pay_frequency: 'semi_monthly', ytd_taxes_available: true },
    });
    const items: LineItemRecord[] = [
      // Jan 1-15 YTD superseded by Feb 1-15 YTD
      makeItem({
        id: 1,
        document_id: p1.id,
        category: 'wage_regular',
        amount_cents: 1_000_000,
        amount_scope: 'ytd',
        pay_period_start: '2026-01-01',
        pay_period_end: '2026-01-15',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 2,
        document_id: p1.id,
        category: 'withholding_fed',
        amount_cents: 250_000,
        amount_scope: 'ytd',
        pay_period_start: '2026-01-01',
        pay_period_end: '2026-01-15',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      // Feb 1-15 active YTD
      makeItem({
        id: 3,
        document_id: p2.id,
        category: 'wage_regular',
        amount_cents: 3_000_000,
        amount_scope: 'ytd',
        pay_period_start: '2026-02-01',
        pay_period_end: '2026-02-15',
        reconciliation_status: 'active',
      }),
      makeItem({
        id: 4,
        document_id: p2.id,
        category: 'withholding_fed',
        amount_cents: 750_000,
        amount_scope: 'ytd',
        pay_period_start: '2026-02-01',
        pay_period_end: '2026-02-15',
        reconciliation_status: 'active',
      }),
    ];

    const seriesKey = buildDocumentSeriesKey('payslip', 'user', 'Workday Employer');
    const ignored: IgnoredMissingPeriodRecord[] = [
      {
        id: 1,
        series_key: seriesKey,
        tax_year: 2026,
        period_key: '2026-01-H2',
        reason: 'Leave of absence',
        created_by: 1,
        created_at: '2026-03-01T00:00:00Z',
      },
    ];

    // As of 2026-03-05, completed semi-monthly halves are Jan H1, Jan H2, Feb H1, Feb H2 (4 slots)
    const res = buildDocumentGroups({
      documents: [p1, p2],
      lineItems: items,
      accountsById: new Map(),
      ignoredPeriods: ignored,
      asOfDate: '2026-03-05',
    });

    assert.equal(res.groups.length, 1);
    const group = res.groups[0]!;
    assert.equal(group.cadence, 'semi_monthly');
    assert.equal(group.missing_count, 1); // Feb H2 missing; Jan H2 ignored
    assert.equal(group.ignored_missing_count, 1);

    const cov = group.year_coverages[0]!;
    assert.equal(cov.tax_year, 2026);
    assert.deepEqual(
      cov.slots.map((s) => [s.period_key, s.status]),
      [
        ['2026-01-H1', 'present'],
        ['2026-01-H2', 'ignored'],
        ['2026-02-H1', 'present'],
        ['2026-02-H2', 'missing'],
      ],
    );
    assert.equal(cov.slots[1]?.ignore_reason, 'Leave of absence');

    // Rollups must not double-count Jan YTD + Feb YTD
    assert.equal(group.totals.gross_income_cents, 3_000_000);
    assert.equal(group.totals.federal_withheld_cents, 750_000);
    assert.equal(group.totals.superseded_by, null);
  });

  it('detects monthly CEC payslip gaps including prior-year Dec when Jan YTD > Jan gross', () => {
    const jan = makeDoc({
      id: 'cec-jan',
      tax_year: 2026,
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: {
        ytd_taxes_available: false,
        pay_period_label: '01/26',
        gross_cents: 600_000,
        ytd_gross_cents: 1_200_000,
      },
    });
    const mar = makeDoc({
      id: 'cec-mar',
      tax_year: 2026,
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: {
        ytd_taxes_available: false,
        pay_period_label: '03/26',
        gross_cents: 600_000,
        ytd_gross_cents: 2_400_000,
      },
    });

    const res = buildDocumentGroups({
      documents: [jan, mar],
      lineItems: [],
      accountsById: new Map(),
      ignoredPeriods: [],
      asOfDate: '2026-04-05',
    });

    const cov = res.groups[0]!.year_coverages[0]!;
    assert.equal(cov.cadence, 'monthly');
    assert.deepEqual(
      cov.slots.map((s) => [s.period_key, s.status]),
      [
        ['2025-12', 'missing'],
        ['2026-01', 'present'],
        ['2026-02', 'missing'],
        ['2026-03', 'present'],
      ],
    );
    assert.equal(res.groups[0]!.missing_count, 2);
  });

  it('infers biweekly payslip cadence and flags skipped 14-day periods', () => {
    const bw1 = makeDoc({
      id: 'bw-1',
      tax_year: 2026,
      doc_category: 'payslip',
      institution: 'Gusto',
    });
    const bw3 = makeDoc({
      id: 'bw-3',
      tax_year: 2026,
      doc_category: 'payslip',
      institution: 'Gusto',
    });
    const items: LineItemRecord[] = [
      makeItem({
        id: 10,
        document_id: bw1.id,
        category: 'wage_regular',
        amount_cents: 400_000,
        pay_period_start: '2026-01-01',
        pay_period_end: '2026-01-14',
      }),
      makeItem({
        id: 11,
        document_id: bw3.id,
        category: 'wage_regular',
        amount_cents: 400_000,
        pay_period_start: '2026-01-29',
        pay_period_end: '2026-02-11',
      }),
    ];

    const res = buildDocumentGroups({
      documents: [bw1, bw3],
      lineItems: items,
      accountsById: new Map(),
      ignoredPeriods: [],
      asOfDate: '2026-02-20',
    });

    const cov = res.groups[0]!.year_coverages[0]!;
    assert.equal(cov.cadence, 'biweekly');
    assert.deepEqual(
      cov.slots.map((s) => [s.period_key, s.status]),
      [
        ['2026-01-14', 'present'],
        ['2026-01-28', 'missing'],
        ['2026-02-11', 'present'],
      ],
    );
  });

  it('checks full year for past years on monthly brokerage and quarterly 401k, and skips cadence for non-periodic forms', () => {
    const brok = makeDoc({
      id: 'fid-jan',
      tax_year: 2025,
      doc_owner: 'joint',
      doc_category: 'brokerage_statement',
      institution: 'Fidelity',
      parse_metadata_json: { statement_period_end: '2025-01-31', statement_date: '2025-01-31' },
    });
    const k401 = makeDoc({
      id: 'k401-q1',
      tax_year: 2025,
      doc_owner: 'user',
      doc_category: 'retirement_401k',
      institution: 'Fidelity NetBenefits',
      parse_metadata_json: { quarter: 1 },
    });
    const w2 = makeDoc({
      id: 'w2-2025',
      tax_year: 2025,
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Workday Employer',
    });

    const res = buildDocumentGroups({
      documents: [brok, k401, w2],
      lineItems: [],
      accountsById: new Map(),
      ignoredPeriods: [],
      asOfDate: '2026-05-01',
    });

    const brokGroup = res.groups.find((g) => g.doc_category === 'brokerage_statement')!;
    assert.equal(brokGroup.cadence, 'monthly');
    assert.equal(brokGroup.year_coverages[0]!.slots.length, 12);
    assert.equal(brokGroup.missing_count, 11);

    const k401Group = res.groups.find((g) => g.doc_category === 'retirement_401k')!;
    assert.equal(k401Group.cadence, 'quarterly');
    assert.equal(k401Group.year_coverages[0]!.slots.length, 4);
    assert.equal(k401Group.missing_count, 3);

    const w2Group = res.groups.find((g) => g.doc_category === 'w2')!;
    assert.equal(w2Group.cadence, 'none');
    assert.equal(w2Group.missing_count, 0);
  });

  it('computes series-local deduplicated totals with superseded_by badge when superseded by W-2', () => {
    const pJan = makeDoc({
      id: 'p-2025-jan',
      tax_year: 2025,
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday Employer',
      parse_metadata_json: { pay_frequency: 'semi_monthly', ytd_taxes_available: true },
    });
    const pDec = makeDoc({
      id: 'p-2025-dec',
      tax_year: 2025,
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday Employer',
      parse_metadata_json: { pay_frequency: 'semi_monthly', ytd_taxes_available: true },
    });
    const w2 = makeDoc({
      id: 'w2-2025-u',
      tax_year: 2025,
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Workday Employer',
    });

    const items: LineItemRecord[] = [
      // Jan YTD: also superseded_by_w2 in reconciliation — must NOT be summed with Dec YTD!
      makeItem({
        id: 20,
        document_id: pJan.id,
        tax_year: 2025,
        category: 'wage_regular',
        amount_cents: 1_000_000,
        amount_scope: 'ytd',
        pay_period_start: '2025-01-01',
        pay_period_end: '2025-01-15',
        reconciliation_status: 'superseded_by_w2',
      }),
      makeItem({
        id: 21,
        document_id: pDec.id,
        tax_year: 2025,
        category: 'wage_regular',
        amount_cents: 24_000_000,
        amount_scope: 'ytd',
        pay_period_start: '2025-12-16',
        pay_period_end: '2025-12-31',
        reconciliation_status: 'superseded_by_w2',
      }),
      makeItem({
        id: 22,
        document_id: pDec.id,
        tax_year: 2025,
        category: 'withholding_fed',
        amount_cents: 6_000_000,
        amount_scope: 'ytd',
        pay_period_start: '2025-12-16',
        pay_period_end: '2025-12-31',
        reconciliation_status: 'superseded_by_w2',
      }),
      makeItem({
        id: 23,
        document_id: pDec.id,
        tax_year: 2025,
        category: 'withholding_casdi',
        amount_cents: 180_000,
        amount_scope: 'ytd',
        pay_period_start: '2025-12-16',
        pay_period_end: '2025-12-31',
        reconciliation_status: 'active',
      }),
      makeItem({
        id: 24,
        document_id: w2.id,
        tax_year: 2025,
        category: 'w2_box1_wages',
        amount_cents: 24_000_000,
        amount_scope: 'annual',
        reconciliation_status: 'active',
      }),
    ];

    const res = buildDocumentGroups({
      documents: [pJan, pDec, w2],
      lineItems: items,
      accountsById: new Map(),
      ignoredPeriods: [],
      asOfDate: '2026-04-01',
    });

    const payslipGroup = res.groups.find((g) => g.doc_category === 'payslip')!;
    assert.equal(payslipGroup.year_coverages[0]!.superseded_by_w2, true);
    assert.equal(payslipGroup.totals.superseded_by, 'w2');
    assert.equal(payslipGroup.totals.gross_income_cents, 24_000_000);
    assert.equal(payslipGroup.totals.federal_withheld_cents, 6_000_000);
    assert.equal(payslipGroup.totals.payroll_tax_withheld_cents, 180_000);
  });

  it('splits non-taxable wrapper series into latest_balance_cents and period_activity_cents without mixing balances and flows', () => {
    const q1 = makeDoc({
      id: 'k401-q1',
      tax_year: 2026,
      doc_owner: 'user',
      doc_category: 'retirement_401k',
      institution: 'Fidelity NetBenefits',
      account_id: 10,
      parse_metadata_json: { quarter: 1 },
    });
    const q2 = makeDoc({
      id: 'k401-q2',
      tax_year: 2026,
      doc_owner: 'user',
      doc_category: 'retirement_401k',
      institution: 'Fidelity NetBenefits',
      account_id: 10,
      parse_metadata_json: { quarter: 2 },
    });
    const cc1 = makeDoc({
      id: 'cc-jan',
      tax_year: 2026,
      doc_owner: 'joint',
      doc_category: 'credit_card',
      institution: 'Apple Card',
      account_id: 11,
      parse_metadata_json: { statement_month: '2026-01' },
    });
    const cc2 = makeDoc({
      id: 'cc-feb',
      tax_year: 2026,
      doc_owner: 'joint',
      doc_category: 'credit_card',
      institution: 'Apple Card',
      account_id: 11,
      parse_metadata_json: { statement_month: '2026-02' },
    });

    const items: LineItemRecord[] = [
      makeItem({
        id: 30,
        document_id: q1.id,
        category: 'retirement_balance',
        amount_cents: 10_000_000,
        statement_date: '2026-03-31',
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 31,
        document_id: q1.id,
        category: 'retirement_contribution',
        amount_cents: 500_000,
        statement_date: '2026-03-31',
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 32,
        document_id: q2.id,
        category: 'retirement_balance',
        amount_cents: 12_500_000,
        statement_date: '2026-06-30',
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 33,
        document_id: q2.id,
        category: 'retirement_contribution',
        amount_cents: 600_000,
        statement_date: '2026-06-30',
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 34,
        document_id: cc1.id,
        category: 'credit_card_balance',
        amount_cents: 250_000,
        statement_date: '2026-01-31',
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 35,
        document_id: cc1.id,
        category: 'credit_card_charges',
        amount_cents: 210_000,
        statement_date: '2026-01-31',
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 36,
        document_id: cc1.id,
        category: 'credit_card_payment',
        amount_cents: 200_000,
        statement_date: '2026-01-31',
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 37,
        document_id: cc2.id,
        category: 'credit_card_balance',
        amount_cents: 320_000,
        statement_date: '2026-02-28',
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 38,
        document_id: cc2.id,
        category: 'credit_card_charges',
        amount_cents: 300_000,
        statement_date: '2026-02-28',
        reconciliation_status: 'excluded_wrapper',
      }),
    ];

    const accounts = new Map<number, AccountRecord>([
      [10, makeAccount({ id: 10, tax_wrapper: 'tax_deferred_401k_ira' })],
      [11, makeAccount({ id: 11, tax_wrapper: 'credit_card' })],
    ]);

    const res = buildDocumentGroups({
      documents: [q1, q2, cc1, cc2],
      lineItems: items,
      accountsById: accounts,
      ignoredPeriods: [],
      asOfDate: '2026-07-05',
    });

    const k401Group = res.groups.find((g) => g.doc_category === 'retirement_401k')!;
    assert.equal(k401Group.totals.is_non_taxable_wrapper, true);
    assert.equal(k401Group.totals.latest_balance_cents, 12_500_000);
    assert.equal(k401Group.totals.period_activity_cents, 1_100_000);
    assert.equal(k401Group.totals.period_activity_label, 'Total Contributions');

    const ccGroup = res.groups.find((g) => g.doc_category === 'credit_card')!;
    assert.equal(ccGroup.totals.is_non_taxable_wrapper, true);
    assert.equal(ccGroup.totals.latest_balance_cents, 320_000);
    assert.equal(ccGroup.totals.period_activity_cents, 510_000);
    assert.equal(ccGroup.totals.period_activity_label, 'Total Charges');
  });

  it('excludes archived documents from period coverage and totals, showing them only when includeArchived is true', () => {
    const activeJan = makeDoc({
      id: 'fid-a',
      tax_year: 2026,
      doc_owner: 'joint',
      doc_category: 'brokerage_statement',
      institution: 'Fidelity',
      status: 'active',
      parse_metadata_json: { statement_date: '2026-01-31' },
    });
    const archivedFeb = makeDoc({
      id: 'fid-b',
      tax_year: 2026,
      doc_owner: 'joint',
      doc_category: 'brokerage_statement',
      institution: 'Fidelity',
      status: 'archived_user',
      parse_metadata_json: { statement_date: '2026-02-28' },
    });

    const items: LineItemRecord[] = [
      makeItem({
        id: 40,
        document_id: activeJan.id,
        category: 'dividend_ordinary',
        amount_cents: 50_000,
        statement_date: '2026-01-31',
      }),
      makeItem({
        id: 41,
        document_id: archivedFeb.id,
        category: 'dividend_ordinary',
        amount_cents: 99_000,
        statement_date: '2026-02-28',
      }),
    ];

    const resExcluded = buildDocumentGroups({
      documents: [activeJan, archivedFeb],
      lineItems: items,
      accountsById: new Map(),
      ignoredPeriods: [],
      includeArchived: false,
      asOfDate: '2026-03-05',
    });
    assert.equal(resExcluded.groups[0]!.documents.length, 1);
    assert.equal(resExcluded.groups[0]!.archived_count, 0);
    assert.equal(resExcluded.groups[0]!.missing_count, 1); // Feb is missing because archivedFeb is archived
    assert.equal(resExcluded.groups[0]!.totals.investment_income_cents, 50_000);

    const resIncluded = buildDocumentGroups({
      documents: [activeJan, archivedFeb],
      lineItems: items,
      accountsById: new Map(),
      ignoredPeriods: [],
      includeArchived: true,
      asOfDate: '2026-03-05',
    });
    assert.equal(resIncluded.groups[0]!.documents.length, 2);
    assert.equal(resIncluded.groups[0]!.active_count, 1);
    assert.equal(resIncluded.groups[0]!.archived_count, 1);
    assert.equal(resIncluded.groups[0]!.missing_count, 1); // still missing from active coverage!
    assert.equal(resIncluded.groups[0]!.totals.investment_income_cents, 50_000);
  });

  it('uses real parser investment categories (interest_income, cap_gain_distrib) and does not double-count dividend_qualified', () => {
    const f1099 = makeDoc({
      id: 'f1099-cons-2026',
      tax_year: 2026,
      doc_owner: 'joint',
      doc_category: 'form_1099_consolidated',
      institution: 'Fidelity',
    });
    const items: LineItemRecord[] = [
      makeItem({
        id: 100,
        document_id: f1099.id,
        category: 'interest_income',
        label: '1099-INT Interest Income (Box 1)',
        amount_cents: 150_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 101,
        document_id: f1099.id,
        category: 'dividend_ordinary',
        label: '1099-DIV Ordinary Dividends (Box 1a)',
        amount_cents: 1_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 102,
        document_id: f1099.id,
        category: 'dividend_qualified',
        label: '1099-DIV Qualified Dividends (Box 1b)',
        amount_cents: 800_000,
        amount_scope: 'informational',
      }),
      makeItem({
        id: 103,
        document_id: f1099.id,
        category: 'cap_gain_distrib',
        label: '1099-DIV Capital Gain Distributions (Box 2a)',
        amount_cents: 250_000,
        amount_scope: 'annual',
      }),
    ];

    const res = buildDocumentGroups({
      documents: [f1099],
      lineItems: items,
      accountsById: new Map(),
      ignoredPeriods: [],
      asOfDate: '2026-04-01',
    });
    // 150k + 1000k + 250k = 1,400,000 (NOT 2,200,000 from double-counting qualified dividends)
    assert.equal(res.groups[0]!.totals.investment_income_cents, 1_400_000);
  });

  it('excludes 401(k) Change in Market Value from Total Contributions', () => {
    const q1 = makeDoc({
      id: 'k401-mv-q1',
      tax_year: 2026,
      doc_owner: 'user',
      doc_category: 'retirement_401k',
      institution: 'Fidelity NetBenefits',
      account_id: 10,
      parse_metadata_json: { quarter: 1 },
    });
    const items: LineItemRecord[] = [
      makeItem({
        id: 110,
        document_id: q1.id,
        category: 'retirement_contribution',
        label: '401(k) Your Contributions',
        amount_cents: 400_000,
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 111,
        document_id: q1.id,
        category: 'retirement_contribution',
        label: '401(k) Employer Contributions',
        amount_cents: 200_000,
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 112,
        document_id: q1.id,
        category: 'retirement_contribution',
        label: '401(k) Change in Market Value',
        amount_cents: -1_000_000,
        reconciliation_status: 'excluded_wrapper',
      }),
      makeItem({
        id: 113,
        document_id: q1.id,
        category: 'retirement_balance',
        label: '401(k) Ending Balance',
        amount_cents: 15_000_000,
        reconciliation_status: 'excluded_wrapper',
      }),
    ];

    const res = buildDocumentGroups({
      documents: [q1],
      lineItems: items,
      accountsById: new Map([[10, makeAccount({ id: 10, tax_wrapper: 'tax_deferred_401k_ira' })]]),
      ignoredPeriods: [],
      asOfDate: '2026-04-15',
    });
    assert.equal(res.groups[0]!.totals.latest_balance_cents, 15_000_000);
    assert.equal(res.groups[0]!.totals.period_activity_cents, 600_000);
    assert.equal(res.groups[0]!.totals.period_activity_label, 'Total Contributions');
  });

  it('handles superseded multi-account brokerage YTD totals and deterministic same-date tie-breaks', () => {
    const acct1Dec = makeDoc({
      id: 'fid-acct1-dec',
      tax_year: 2025,
      doc_owner: 'joint',
      doc_category: 'brokerage_statement',
      institution: 'Fidelity',
      account_id: 21,
      parse_metadata_json: { statement_date: '2025-12-31' },
    });
    const acct2Dec = makeDoc({
      id: 'fid-acct2-dec',
      tax_year: 2025,
      doc_owner: 'joint',
      doc_category: 'brokerage_statement',
      institution: 'Fidelity',
      account_id: 22,
      parse_metadata_json: { statement_date: '2025-12-31' },
    });
    const acct1Nov = makeDoc({
      id: 'fid-acct1-nov',
      tax_year: 2025,
      doc_owner: 'joint',
      doc_category: 'brokerage_statement',
      institution: 'Fidelity',
      account_id: 21,
      parse_metadata_json: { statement_date: '2025-11-30' },
    });
    const items: LineItemRecord[] = [
      makeItem({
        id: 120,
        document_id: acct1Nov.id,
        account_id: 21,
        tax_year: 2025,
        category: 'dividend_ordinary',
        amount_cents: 100_000,
        amount_scope: 'ytd',
        statement_date: '2025-11-30',
        reconciliation_status: 'superseded_by_1099',
      }),
      makeItem({
        id: 121,
        document_id: acct1Dec.id,
        account_id: 21,
        tax_year: 2025,
        category: 'dividend_ordinary',
        amount_cents: 150_000,
        amount_scope: 'ytd',
        statement_date: '2025-12-31',
        reconciliation_status: 'superseded_by_1099',
      }),
      makeItem({
        id: 122,
        document_id: acct2Dec.id,
        account_id: 22,
        tax_year: 2025,
        category: 'dividend_ordinary',
        amount_cents: 200_000,
        amount_scope: 'ytd',
        statement_date: '2025-12-31',
        reconciliation_status: 'superseded_by_1099',
      }),
    ];

    const res = buildDocumentGroups({
      documents: [acct1Nov, acct1Dec, acct2Dec],
      lineItems: items,
      accountsById: new Map([
        [21, makeAccount({ id: 21, account_last4: '1111', tax_wrapper: 'taxable' })],
        [22, makeAccount({ id: 22, account_last4: '2222', tax_wrapper: 'taxable' })],
      ]),
      ignoredPeriods: [],
      asOfDate: '2026-04-01',
    });

    // Both accounts' Dec YTD must be kept (150k + 200k = 350k), while acct1 Nov YTD is deduplicated
    assert.equal(res.groups[0]!.totals.superseded_by, '1099');
    assert.equal(res.groups[0]!.totals.investment_income_cents, 350_000);
  });

  it('scopes prior-year Dec ignore keys strictly by tax_year and avoids misleading superseded_by across mixed active/superseded years', () => {
    const cec2025Nov = makeDoc({
      id: 'cec-2025-nov',
      tax_year: 2025,
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: {
        ytd_taxes_available: false,
        pay_period_label: '11/25',
        gross_cents: 500_000,
        ytd_gross_cents: 5_500_000,
      },
    });
    const cec2026Jan = makeDoc({
      id: 'cec-2026-jan',
      tax_year: 2026,
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: {
        ytd_taxes_available: false,
        pay_period_label: '01/26',
        gross_cents: 500_000,
        ytd_gross_cents: 1_000_000,
      },
    });
    const w2Spouse2025 = makeDoc({
      id: 'w2-2025-sp',
      tax_year: 2025,
      doc_owner: 'spouse',
      doc_category: 'w2',
      institution: 'Cal Employee Connect',
    });

    const items: LineItemRecord[] = [
      makeItem({
        id: 130,
        document_id: cec2025Nov.id,
        owner: 'spouse',
        tax_year: 2025,
        category: 'wage_regular',
        amount_cents: 500_000,
        reconciliation_status: 'superseded_by_w2',
      }),
      makeItem({
        id: 131,
        document_id: cec2026Jan.id,
        owner: 'spouse',
        tax_year: 2026,
        category: 'wage_regular',
        amount_cents: 500_000,
        reconciliation_status: 'active',
      }),
    ];

    const seriesKey = buildDocumentSeriesKey('payslip', 'spouse', 'Cal Employee Connect');
    // Ignored under tax_year 2025 ONLY — must NOT silently mark 2026's prior-Dec slot as ignored
    const res = buildDocumentGroups({
      documents: [cec2025Nov, cec2026Jan, w2Spouse2025],
      lineItems: items,
      accountsById: new Map(),
      ignoredPeriods: [
        {
          id: 9,
          series_key: seriesKey,
          tax_year: 2025,
          period_key: '2025-12',
          reason: '2025 only',
          created_by: 1,
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      asOfDate: '2026-02-05',
    });

    const payslipGroup = res.groups.find((g) => g.doc_category === 'payslip')!;
    const cov2026 = payslipGroup.year_coverages.find((c) => c.tax_year === 2026)!;
    const cov2025 = payslipGroup.year_coverages.find((c) => c.tax_year === 2025)!;

    assert.equal(cov2025.slots.find((s) => s.period_key === '2025-12')?.status, 'ignored');
    assert.equal(cov2026.slots.find((s) => s.period_key === '2025-12')?.status, 'missing');

    // Mixed years (2025 superseded by W-2, 2026 active): merged group.totals must NOT claim superseded_by: 'w2'
    assert.equal(cov2025.superseded_by_w2, true);
    assert.equal(cov2026.superseded_by_w2, false);
    assert.equal(payslipGroup.totals.superseded_by, null);
  });
});
