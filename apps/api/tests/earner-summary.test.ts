import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  AccountRecord,
  DocumentRecord,
  EarnerJurisdictionMetrics,
  EstimatedPaymentRecord,
  HouseholdSettings,
  LineItemRecord,
} from '@w2fu/shared';
import { computeEarnerBreakdown, countRemainingPaychecks } from '../src/earner-summary.js';
import { projectRsuYear } from '../src/rsu-schedule.js';
import { DEFAULT_HOUSEHOLD_SETTINGS } from '../src/state-registry.js';
import { TaxSummaryService } from '../src/tax-summary-service.js';
import { getDefaultTaxConfig } from '../src/tax-tables.js';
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
    parsed_at: '2026-07-01T00:00:00Z',
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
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
    amount_scope: 'ytd',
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
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
    ...partial,
  };
}

function assertTotalEqualsSumOfJurisdictions(
  total: EarnerJurisdictionMetrics,
  federal: EarnerJurisdictionMetrics,
  states: Record<string, EarnerJurisdictionMetrics>,
  activeStates: string[],
): void {
  const rows = [federal, ...activeStates.map((st) => states[st]!)];
  const fields: (keyof EarnerJurisdictionMetrics)[] = [
    'withheld_ytd_cents',
    'direct_payments_cents',
    'taxes_paid_ytd_cents',
    'projected_remaining_withholding_cents',
    'projected_tax_payments_cents',
    'projected_tax_liability_cents',
    'projected_balance_due_cents',
  ];

  for (const field of fields) {
    const sum = rows.reduce((acc, r) => acc + Number(r[field]), 0);
    assert.equal(total[field], sum, `total.${field} should equal sum across federal + states`);
  }

  for (const row of [total, ...rows]) {
    assert.equal(
      row.projected_tax_payments_cents,
      row.taxes_paid_ytd_cents + row.projected_remaining_withholding_cents,
      `${row.jurisdiction}: projected_tax_payments_cents invariant`,
    );
    assert.equal(
      row.projected_balance_due_cents,
      row.projected_tax_liability_cents - row.projected_tax_payments_cents,
      `${row.jurisdiction}: projected_balance_due_cents invariant`,
    );
  }
}

describe('countRemainingPaychecks', () => {
  it('calculates remaining semi-monthly (24/yr) paychecks accurately across mid-year and year-end dates', () => {
    assert.equal(countRemainingPaychecks('2026-01-15', 24, 2026, '2026-01-20'), 23);
    assert.equal(countRemainingPaychecks('2026-01-31', 24, 2026, '2026-02-01'), 22);
    assert.equal(countRemainingPaychecks('2026-02-14', 24, 2026, '2026-02-15'), 21);
    assert.equal(countRemainingPaychecks('2026-06-15', 24, 2026, '2026-06-20'), 13);
    assert.equal(countRemainingPaychecks('2026-06-30', 24, 2026, '2026-07-05'), 12);
    assert.equal(countRemainingPaychecks('2026-12-15', 24, 2026, '2026-12-16'), 1);
    assert.equal(countRemainingPaychecks('2026-12-31', 24, 2026, '2026-12-31'), 0);
  });

  it('calculates remaining monthly (12/yr) paychecks accurately', () => {
    assert.equal(countRemainingPaychecks('2026-01-31', 12, 2026, '2026-02-01'), 11);
    assert.equal(countRemainingPaychecks('2026-06-30', 12, 2026, '2026-07-05'), 6);
    assert.equal(countRemainingPaychecks('2026-12-31', 12, 2026, '2026-12-31'), 0);
  });

  it('calculates remaining biweekly (26/yr) paychecks', () => {
    assert.equal(countRemainingPaychecks('2026-06-30', 26, 2026, '2026-07-05'), 13);
    assert.equal(countRemainingPaychecks('2026-12-31', 26, 2026, '2026-12-31'), 0);
  });

  it('returns 0 when W-2 finalized, tax year already ended, or latest pay period is missing/wrong year', () => {
    assert.equal(countRemainingPaychecks('2026-06-30', 24, 2026, '2026-07-05', true), 0);
    assert.equal(countRemainingPaychecks('2026-06-30', 12, 2026, '2026-07-05', true), 0);
    assert.equal(countRemainingPaychecks('2026-06-30', 24, 2026, '2027-01-01'), 0);
    assert.equal(countRemainingPaychecks(null, 24, 2026, '2026-07-05'), 0);
    assert.equal(countRemainingPaychecks('2025-12-31', 24, 2026, '2026-07-05'), 0);
  });
});

describe('computeEarnerBreakdown', () => {
  it('computes dual-earner mid-year breakdown across Total, Federal, CA, and NY with RSUs, joint 1099, and direct payments', () => {
    const cfg = getDefaultTaxConfig(2026);
    const householdSettings: HouseholdSettings = {
      ...structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      owners: {
        user: { display_name: 'Alice', keywords: ['Alice'] },
        spouse: { display_name: 'Bob', keywords: ['Bob'] },
        joint: { display_name: 'Joint', keywords: ['Joint'] },
      },
    };

    const userDoc = makeDoc({
      id: 'doc-user-jun',
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday',
    });
    const spouseDoc = makeDoc({
      id: 'doc-spouse-jun',
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: { pay_period_label: '06/26', casdi_present: false },
    });
    const joint1099Doc = makeDoc({
      id: 'doc-joint-int',
      doc_owner: 'joint',
      doc_category: 'form_1099_int',
      institution: 'Ally Bank',
    });
    const userDivDoc = makeDoc({
      id: 'doc-user-div',
      doc_owner: 'user',
      doc_category: 'form_1099_div',
      institution: 'Vanguard',
    });
    const hsaDoc = makeDoc({
      id: 'doc-hsa',
      doc_owner: 'user',
      doc_category: 'brokerage_statement',
      institution: 'Fidelity HSA',
      account_id: 99,
    });

    const accountsById = new Map<number, AccountRecord>([
      [
        99,
        {
          id: 99,
          institution: 'Fidelity HSA',
          account_label: 'HSA',
          account_last4: '9999',
          owner: 'user',
          tax_wrapper: 'hsa',
          plan_number: '',
          is_active: true,
          assumptions_json: {},
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
    ]);

    const items: LineItemRecord[] = [
      // User period items (Workday Jun 30, semi-monthly -> 12 checks remaining)
      // Regular salary: $10,000, pretax 401k $1,000, sec125 $300, HSA $200, commuter $100 -> per-check taxable fed = $8,400
      makeItem({
        id: 1,
        document_id: userDoc.id,
        owner: 'user',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_000_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 2,
        document_id: userDoc.id,
        owner: 'user',
        category: 'pretax_401k',
        amount_cents: 100_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 3,
        document_id: userDoc.id,
        owner: 'user',
        category: 'pretax_sec125',
        amount_cents: 30_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 4,
        document_id: userDoc.id,
        owner: 'user',
        category: 'pretax_hsa',
        amount_cents: 20_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 5,
        document_id: userDoc.id,
        owner: 'user',
        category: 'pretax_commuter',
        amount_cents: 10_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 6,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 220_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 7,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_fed_extra',
        amount_cents: 10_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 8,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 80_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 9,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ny',
        amount_cents: 5_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),

      // User YTD active items (includes $20,000 vested RSU already in payroll YTD -> $120,800)
      makeItem({
        id: 10,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 12_080_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 11,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_ca',
        amount_cents: 12_440_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 12,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_ny',
        amount_cents: 500_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 13,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 3_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 14,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 1_100_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 15,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ny',
        amount_cents: 60_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),

      // Spouse period items (CEC Jun 2026, monthly -> 6 checks remaining)
      // Regular salary: $10,000, pretax 401k $1,000 -> per-check taxable fed = $9,000
      makeItem({
        id: 20,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_000_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 21,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'pretax_401k',
        amount_cents: 100_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 22,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'withholding_fed',
        amount_cents: 150_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 23,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'withholding_ca',
        amount_cents: 50_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),

      // Spouse YTD active items
      makeItem({
        id: 24,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'taxable_wages_fed',
        amount_cents: 5_400_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 25,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'withholding_fed',
        amount_cents: 900_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 26,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'withholding_ca',
        amount_cents: 300_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),

      // Joint 1099-INT ($4,000)
      makeItem({
        id: 30,
        document_id: joint1099Doc.id,
        owner: 'joint',
        category: 'interest_taxable',
        amount_cents: 400_000,
        amount_scope: 'annual',
      }),
      // User 1099-DIV ($2,000 ordinary, $1,500 qualified -> should count $2,000, NOT $3,500!)
      makeItem({
        id: 31,
        document_id: userDivDoc.id,
        owner: 'user',
        category: 'dividend_ordinary',
        amount_cents: 200_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 32,
        document_id: userDivDoc.id,
        owner: 'user',
        category: 'dividend_qualified',
        amount_cents: 150_000,
        amount_scope: 'annual',
      }),
      // HSA earnings ($500) -> must be excluded from investment_income_ytd_cents!
      makeItem({
        id: 33,
        document_id: hsaDoc.id,
        account_id: 99,
        owner: 'user',
        category: 'interest_income',
        amount_cents: 50_000,
        amount_scope: 'annual',
      }),
    ];

    // RSU schedule: 1 vested ($20,000 already in user YTD wages) + 1 projected ($40,000, 25% NY / 75% CA)
    const rsuProj = projectRsuYear(
      [
        {
          id: 1,
          grant_label: '2024-NH-RSU',
          ticker: 'ACME',
          owner: 'user',
          assumed_share_price_cents: 10_000, // $100/sh
          ny_workdays: 60,
          total_workdays: 240, // 25% NY, 75% CA
        },
      ],
      [
        {
          id: 101,
          grant_id: 1,
          vest_date: '2026-03-15',
          shares: '200',
          status: 'vested',
          actual_gross_cents: 2_000_000,
          total_taxes_cents: 700_000,
        },
        {
          id: 102,
          grant_id: 1,
          vest_date: '2026-09-15',
          shares: '400',
          status: 'projected',
        },
      ],
      2026,
    );

    const directPayments: EstimatedPaymentRecord[] = [
      {
        id: 1,
        tax_year: 2026,
        jurisdiction: 'federal',
        payment_date: '2026-04-15',
        amount_cents: 500_000,
        quarter: 1,
        notes: null,
        created_at: '2026-04-15T00:00:00Z',
      },
      {
        id: 2,
        tax_year: 2026,
        jurisdiction: 'california',
        payment_date: '2026-06-15',
        amount_cents: 200_000,
        quarter: 2,
        notes: null,
        created_at: '2026-06-15T00:00:00Z',
      },
    ];

    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-07-05',
      docs: [userDoc, spouseDoc, joint1099Doc, userDivDoc, hsaDoc],
      items,
      accountsById,
      rsuProjection: rsuProj,
      directPayments,
      householdSettings,
      taxConfig: cfg,
      activeStates: ['CA', 'NY'],
      residentState: 'CA',
      includeProjectedRsus: true,
    });

    assert.equal(res.as_of_date, '2026-07-05');
    assert.deepEqual(res.active_states, ['CA', 'NY']);
    assert.equal(res.joint_investment_income_cents, 400_000);
    assert.equal(res.joint_direct_payments_cents, 700_000);

    // Display names
    assert.equal(res.both.display_name, 'Both (Household)');
    assert.equal(res.user.display_name, 'Alice');
    assert.equal(res.spouse.display_name, 'Bob');

    // User income
    assert.equal(res.user.wages_ytd_cents, 12_080_000);
    assert.equal(res.user.rsu_vested_cents, 2_000_000); // informational only, not added onto wages_ytd_cents
    assert.equal(res.user.investment_income_ytd_cents, 200_000); // HSA excluded, qualified div not double-counted
    assert.equal(res.user.earned_ytd_cents, 12_280_000);
    assert.equal(res.user.remaining_paychecks, 12);
    assert.equal(res.user.has_w2, false);
    assert.equal(res.user.projected_remaining_wages_cents, 12 * 840_000); // 10_080_000
    assert.equal(res.user.projected_remaining_rsu_cents, 4_000_000);
    assert.equal(res.user.projected_income_cents, 12_280_000 + 10_080_000 + 4_000_000); // 26_360_000

    // Spouse income
    assert.equal(res.spouse.wages_ytd_cents, 5_400_000);
    assert.equal(res.spouse.rsu_vested_cents, 0);
    assert.equal(res.spouse.investment_income_ytd_cents, 0);
    assert.equal(res.spouse.earned_ytd_cents, 5_400_000);
    assert.equal(res.spouse.remaining_paychecks, 6);
    assert.equal(res.spouse.has_w2, false);
    assert.equal(res.spouse.projected_remaining_wages_cents, 6 * 900_000); // 5_400_000
    assert.equal(res.spouse.projected_remaining_rsu_cents, 0);
    assert.equal(res.spouse.projected_income_cents, 10_800_000);

    // Both income reconciles cleanly
    assert.equal(res.both.wages_ytd_cents, res.user.wages_ytd_cents + res.spouse.wages_ytd_cents);
    assert.equal(res.both.rsu_vested_cents, 2_000_000);
    assert.equal(
      res.both.investment_income_ytd_cents,
      res.user.investment_income_ytd_cents +
        res.spouse.investment_income_ytd_cents +
        res.joint_investment_income_cents,
    );
    assert.equal(
      res.both.earned_ytd_cents,
      res.user.earned_ytd_cents + res.spouse.earned_ytd_cents + res.joint_investment_income_cents,
    );
    assert.equal(
      res.both.projected_income_cents,
      res.user.projected_income_cents +
        res.spouse.projected_income_cents +
        res.joint_investment_income_cents,
    );

    // User withholding & projected remaining withholding
    // Projected RSU ($40,000): fed 22% = $8,800 (880_000), CA 75% * 10.23% = $3,069 (306_900), NY 25% * 11.70% = $1,170 (117_000)
    assert.equal(res.user.federal.withheld_ytd_cents, 3_000_000); // excludes projected RSU wh!
    assert.equal(res.user.federal.direct_payments_cents, 0);
    assert.equal(res.user.federal.taxes_paid_ytd_cents, 3_000_000);
    assert.equal(
      res.user.federal.projected_remaining_withholding_cents,
      12 * (220_000 + 10_000) + 880_000,
    );
    assert.equal(res.user.states.CA!.withheld_ytd_cents, 1_100_000);
    assert.equal(res.user.states.CA!.projected_remaining_withholding_cents, 12 * 80_000 + 306_900);
    assert.equal(res.user.states.NY!.withheld_ytd_cents, 60_000);
    assert.equal(res.user.states.NY!.projected_remaining_withholding_cents, 12 * 5_000 + 117_000);

    // Spouse withholding & projected remaining withholding
    assert.equal(res.spouse.federal.withheld_ytd_cents, 900_000);
    assert.equal(res.spouse.federal.projected_remaining_withholding_cents, 6 * 150_000);
    assert.equal(res.spouse.states.CA!.withheld_ytd_cents, 300_000);
    assert.equal(res.spouse.states.CA!.projected_remaining_withholding_cents, 6 * 50_000);
    assert.equal(res.spouse.states.NY!.withheld_ytd_cents, 0);
    assert.equal(res.spouse.states.NY!.projected_remaining_withholding_cents, 0);

    // Direct payments on both only
    assert.equal(res.both.federal.direct_payments_cents, 500_000);
    assert.equal(res.both.states.CA!.direct_payments_cents, 200_000);
    assert.equal(res.both.states.NY!.direct_payments_cents, 0);
    assert.equal(res.both.total.direct_payments_cents, 700_000);

    // Income shares and projected tax liability allocation
    assert.equal(res.both.income_share_pct, '100.00');
    assert.equal(res.both.federal.income_share_pct, '100.00');
    assert.equal(res.user.federal.income_share_pct, res.user.income_share_pct);
    assert.equal(res.spouse.federal.income_share_pct, res.spouse.income_share_pct);
    const shareSum = Number(res.user.income_share_pct) + Number(res.spouse.income_share_pct);
    assert.equal(shareSum.toFixed(2), '100.00');
    assert.ok(res.both.federal.projected_tax_liability_cents > 0);
    assert.ok(res.both.states.CA!.projected_tax_liability_cents > 0);
    assert.ok(res.both.states.NY!.projected_tax_liability_cents > 0);

    // Only Alice earned NY-sourced income; Bob has $0 NY income and $0 NY withholding -> Settled, not underpaid
    assert.equal(res.user.states.NY!.income_share_pct, '100.00');
    assert.equal(res.spouse.states.NY!.income_share_pct, '0.00');
    assert.equal(
      res.user.states.NY!.projected_tax_liability_cents,
      res.both.states.NY!.projected_tax_liability_cents,
    );
    assert.equal(res.spouse.states.NY!.projected_tax_liability_cents, 0);
    assert.equal(res.spouse.states.NY!.projected_balance_due_cents, 0);
    assert.equal(res.spouse.states.NY!.payment_status, 'settled');

    // User + spouse liability equals both liability for every jurisdiction
    assert.equal(
      res.user.federal.projected_tax_liability_cents +
        res.spouse.federal.projected_tax_liability_cents,
      res.both.federal.projected_tax_liability_cents,
    );
    assert.equal(
      res.user.states.CA!.projected_tax_liability_cents +
        res.spouse.states.CA!.projected_tax_liability_cents,
      res.both.states.CA!.projected_tax_liability_cents,
    );
    assert.equal(
      res.user.states.NY!.projected_tax_liability_cents +
        res.spouse.states.NY!.projected_tax_liability_cents,
      res.both.states.NY!.projected_tax_liability_cents,
    );
    assert.equal(
      res.user.total.projected_tax_liability_cents + res.spouse.total.projected_tax_liability_cents,
      res.both.total.projected_tax_liability_cents,
    );

    // Exact sum invariants for total row across all 3 views
    assertTotalEqualsSumOfJurisdictions(res.both.total, res.both.federal, res.both.states, [
      'CA',
      'NY',
    ]);
    assertTotalEqualsSumOfJurisdictions(res.user.total, res.user.federal, res.user.states, [
      'CA',
      'NY',
    ]);
    assertTotalEqualsSumOfJurisdictions(res.spouse.total, res.spouse.federal, res.spouse.states, [
      'CA',
      'NY',
    ]);
  });

  it('projects 0 remaining paychecks for a W-2 finalized earner while non-W-2 earner still projects remaining paychecks', () => {
    const cfg = getDefaultTaxConfig(2026);
    const userW2 = makeDoc({
      id: 'doc-user-w2',
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Workday',
    });
    const userPayslip = makeDoc({
      id: 'doc-user-pay',
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday',
    });
    const spousePayslip = makeDoc({
      id: 'doc-spouse-pay',
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: { pay_period_label: '06/26' },
    });

    const items: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 15_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 2,
        document_id: userW2.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 3_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 3,
        document_id: userPayslip.id,
        owner: 'user',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 800_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        reconciliation_status: 'superseded_by_w2',
      }),
      makeItem({
        id: 4,
        document_id: spousePayslip.id,
        owner: 'spouse',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 700_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 5,
        document_id: spousePayslip.id,
        owner: 'spouse',
        category: 'withholding_fed',
        amount_cents: 100_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 6,
        document_id: spousePayslip.id,
        owner: 'spouse',
        category: 'taxable_wages_fed',
        amount_cents: 4_200_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 7,
        document_id: spousePayslip.id,
        owner: 'spouse',
        category: 'withholding_fed',
        amount_cents: 600_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
    ];

    const emptyRsu = projectRsuYear([], [], 2026);
    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-07-05',
      docs: [userW2, userPayslip, spousePayslip],
      items,
      rsuProjection: emptyRsu,
      directPayments: [],
      householdSettings: DEFAULT_HOUSEHOLD_SETTINGS,
      taxConfig: cfg,
      activeStates: ['CA'],
      residentState: 'CA',
    });

    assert.equal(res.user.has_w2, true);
    assert.equal(res.user.remaining_paychecks, 0);
    assert.equal(res.user.projected_remaining_wages_cents, 0);
    assert.equal(res.user.projected_income_cents, 15_000_000);

    assert.equal(res.spouse.has_w2, false);
    assert.equal(res.spouse.remaining_paychecks, 6);
    assert.equal(res.spouse.projected_remaining_wages_cents, 6 * 700_000);
    assert.equal(res.spouse.projected_income_cents, 4_200_000 + 4_200_000);

    assert.equal(res.both.has_w2, false);
    assert.equal(res.both.remaining_paychecks, 6);
  });

  it('supports custom/generic states (e.g. MA and TX) in the states map', () => {
    const cfg = getDefaultTaxConfig(2026);
    const userDoc = makeDoc({
      id: 'doc-ma-user',
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday',
    });

    const items: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: userDoc.id,
        owner: 'user',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_000_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 2,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 200_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 3,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_state',
        jurisdiction: 'MA',
        state_code: 'MA',
        amount_cents: 45_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 4,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 12_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 5,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 2_400_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 6,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_state',
        jurisdiction: 'MA',
        state_code: 'MA',
        amount_cents: 540_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
    ];

    const emptyRsu = projectRsuYear([], [], 2026);
    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-07-05',
      docs: [userDoc],
      items,
      rsuProjection: emptyRsu,
      directPayments: [],
      householdSettings: DEFAULT_HOUSEHOLD_SETTINGS,
      taxConfig: cfg,
      activeStates: ['MA', 'TX'],
      residentState: 'MA',
    });

    assert.deepEqual(res.active_states, ['MA', 'TX']);
    assert.ok('MA' in res.both.states);
    assert.ok('TX' in res.both.states);
    assert.ok(!('CA' in res.both.states));
    assert.equal(res.both.states.MA.label, 'Massachusetts');
    assert.equal(res.both.states.TX.label, 'Texas');
    assert.equal(res.user.states.MA!.withheld_ytd_cents, 540_000);
    assert.equal(res.user.states.MA!.projected_remaining_withholding_cents, 12 * 45_000);
    assert.ok(res.both.states.MA.projected_tax_liability_cents > 0);
    assert.equal(res.both.states.TX.projected_tax_liability_cents, 0);
    assert.equal(res.user.income_share_pct, '100.00');
    assert.equal(res.spouse.income_share_pct, '0.00');
    assert.equal(
      res.user.states.MA!.projected_tax_liability_cents,
      res.both.states.MA.projected_tax_liability_cents,
    );
    assert.equal(res.spouse.states.MA!.projected_tax_liability_cents, 0);

    assertTotalEqualsSumOfJurisdictions(res.both.total, res.both.federal, res.both.states, [
      'MA',
      'TX',
    ]);
  });

  it('handles post-payslip RSU withholding allocation, excess OASDI credit, includeProjectedRsus=false, and empty years cleanly', () => {
    const cfg = getDefaultTaxConfig(2026);

    // 1. Empty year
    const emptyRes = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-07-05',
      docs: [],
      items: [],
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments: [],
      householdSettings: DEFAULT_HOUSEHOLD_SETTINGS,
      taxConfig: cfg,
      activeStates: ['CA'],
      residentState: 'CA',
    });
    assert.equal(emptyRes.both.income_share_pct, '100.00');
    assert.equal(emptyRes.user.income_share_pct, '0.00');
    assert.equal(emptyRes.spouse.income_share_pct, '0.00');
    assert.equal(emptyRes.both.total.projected_tax_liability_cents, 0);
    assert.equal(emptyRes.both.has_w2, false);

    // 2. Post-payslip RSU withholding + excess OASDI + includeProjectedRsus=false
    const rsuStmtDoc = makeDoc({
      id: 'doc-rsu-stmt',
      doc_owner: 'user',
      doc_category: 'rsu_statement',
      institution: 'Shareworks',
    });
    const w2A = makeDoc({
      id: 'doc-w2-a',
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Employer A',
    });
    const w2B = makeDoc({
      id: 'doc-w2-b',
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Employer B',
    });

    const items: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: w2A.id,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 15_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 2,
        document_id: w2A.id,
        owner: 'user',
        category: 'w2_box3_oasdi_wages',
        amount_cents: 15_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 3,
        document_id: w2A.id,
        owner: 'user',
        category: 'withholding_oasdi',
        amount_cents: 930_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 4,
        document_id: w2B.id,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 10_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 5,
        document_id: w2B.id,
        owner: 'user',
        category: 'w2_box3_oasdi_wages',
        amount_cents: 10_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 6,
        document_id: w2B.id,
        owner: 'user',
        category: 'withholding_oasdi',
        amount_cents: 620_000, // total OASDI withheld = $15,500 > max cap tax -> excess OASDI credit!
        amount_scope: 'annual',
      }),
      makeItem({
        id: 7,
        document_id: rsuStmtDoc.id,
        owner: 'user',
        category: 'rsu_income',
        amount_cents: 1_000_000,
        amount_scope: 'period',
      }),
      makeItem({
        id: 8,
        document_id: rsuStmtDoc.id,
        owner: 'user',
        category: 'rsu_withholding_total',
        amount_cents: 336_800,
        amount_scope: 'period',
      }),
    ];

    const rsuProj = projectRsuYear(
      [
        {
          id: 1,
          grant_label: 'G1',
          ticker: 'ACME',
          owner: 'user',
          assumed_share_price_cents: 10_000,
          ca_allocation_pct: '100',
          ny_allocation_pct: '0',
        },
      ],
      [
        {
          id: 10,
          grant_id: 1,
          vest_date: '2026-11-15',
          shares: '100',
          status: 'projected',
        },
      ],
      2026,
    );

    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-07-05',
      docs: [w2A, w2B, rsuStmtDoc],
      items,
      rsuProjection: rsuProj,
      directPayments: [],
      householdSettings: DEFAULT_HOUSEHOLD_SETTINGS,
      taxConfig: cfg,
      activeStates: ['CA'],
      residentState: 'CA',
      includeProjectedRsus: false,
    });

    // Unreconciled RSU statement wages included in YTD, projected RSU excluded
    assert.equal(res.user.wages_ytd_cents, 26_000_000);
    assert.equal(res.user.projected_remaining_rsu_cents, 0);
    // Post-payslip RSU withholding allocated to Fed + CA
    assert.ok(res.user.federal.withheld_ytd_cents > 0);
    assert.ok(res.user.states.CA!.withheld_ytd_cents > 0);
    // Excess OASDI credit included in federal taxes_paid_ytd_cents (strictly > withheld_ytd_cents)
    assert.ok(res.user.federal.taxes_paid_ytd_cents > res.user.federal.withheld_ytd_cents);
    assert.equal(res.both.federal.taxes_paid_ytd_cents, res.user.federal.taxes_paid_ytd_cents);
    assert.equal(res.both.has_w2, true); // single active earner with W-2

    assertTotalEqualsSumOfJurisdictions(res.both.total, res.both.federal, res.both.states, ['CA']);
    assertTotalEqualsSumOfJurisdictions(res.user.total, res.user.federal, res.user.states, ['CA']);
  });
});

describe('TaxSummaryService earner_breakdown integration', () => {
  it('populates earner_breakdown via getYearSummary without altering existing annual calculations', async () => {
    const db = new FakeDatabase();
    const service = new TaxSummaryService(db);

    const userDoc = await db.upsertDocument({
      source: 'nextcloud',
      nextcloud_path: '/Taxes/2026/Primary/payslip_2026_06_30.pdf',
      folder_path: '/Taxes/2026/Primary',
      original_filename: 'payslip_2026_06_30.pdf',
      cache_filename: 'u1.pdf',
      sha256: 'a'.repeat(64),
      size_bytes: 1000,
      tax_year: 2026,
    });
    await db.saveDocumentParse(userDoc.id, {
      docOwner: 'user',
      docCategory: 'payslip',
      institution: 'Workday',
      parserName: 'workday',
      parserVersion: '1.0',
      parseStatus: 'parsed',
      parseMetadataJson: { ytd_taxes_available: true, detected_states: ['CA'] },
    });

    await db.replaceDocumentLineItems(userDoc.id, [
      {
        tax_year: 2026,
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_000_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Federal Withholding',
        amount_cents: 220_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Withholding',
        amount_cents: 80_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_fed',
        label: 'Fed Taxable Wages YTD',
        amount_cents: 12_000_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Fed Withholding YTD',
        amount_cents: 2_640_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Withholding YTD',
        amount_cents: 960_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      },
    ]);

    const spouseDoc = await db.upsertDocument({
      source: 'nextcloud',
      nextcloud_path: '/Taxes/2026/Spouse/cec_06_2026.pdf',
      folder_path: '/Taxes/2026/Spouse',
      original_filename: 'cec_06_2026.pdf',
      cache_filename: 's1.pdf',
      sha256: 'b'.repeat(64),
      size_bytes: 1000,
      tax_year: 2026,
    });
    await db.saveDocumentParse(spouseDoc.id, {
      docOwner: 'spouse',
      docCategory: 'payslip',
      institution: 'Cal Employee Connect',
      parserName: 'cec',
      parserVersion: '1.0',
      parseStatus: 'parsed',
      parseMetadataJson: {
        ytd_taxes_available: true,
        pay_period_label: '06/26',
        detected_states: ['CA'],
      },
    });

    await db.replaceDocumentLineItems(spouseDoc.id, [
      {
        tax_year: 2026,
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 800_000,
        owner: 'spouse',
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Federal Withholding',
        amount_cents: 120_000,
        owner: 'spouse',
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Withholding',
        amount_cents: 40_000,
        owner: 'spouse',
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_fed',
        label: 'Fed Taxable Wages YTD',
        amount_cents: 4_800_000,
        owner: 'spouse',
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Fed Withholding YTD',
        amount_cents: 720_000,
        owner: 'spouse',
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Withholding YTD',
        amount_cents: 240_000,
        owner: 'spouse',
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      },
    ]);

    await db.createEstimatedPayment({
      taxYear: 2026,
      jurisdiction: 'federal',
      paymentDate: '2026-04-15',
      amountCents: 300_000,
      quarter: 1,
    });

    const summary = await service.getYearSummary(2026, { asOfDate: '2026-07-05' });

    // Existing annual remains YTD-based (12M + 4.8M = 16.8M)
    assert.equal(summary.annual.federal.wages_cents, 16_800_000);
    assert.equal(summary.annual.federal.withheld_cents, 3_360_000);

    // Earner breakdown is populated with full-year projections
    assert.ok(summary.earner_breakdown);
    const eb = summary.earner_breakdown;
    assert.equal(eb.as_of_date, '2026-07-05');
    assert.equal(eb.user.remaining_paychecks, 12);
    assert.equal(eb.spouse.remaining_paychecks, 6);
    assert.equal(eb.user.projected_income_cents, 24_000_000);
    assert.equal(eb.spouse.projected_income_cents, 9_600_000);
    assert.equal(eb.both.projected_income_cents, 33_600_000);
    assert.equal(eb.joint_direct_payments_cents, 300_000);
    assert.equal(eb.both.federal.direct_payments_cents, 300_000);
    // Projected full-year liability is strictly greater than YTD-only annual liability
    assert.ok(
      eb.both.federal.projected_tax_liability_cents > summary.annual.federal.total_tax_cents,
    );

    // When year is ended (asOfDate in 2027), projected liability matches annual directly!
    const yearEndSummary = await service.getYearSummary(2026, { asOfDate: '2027-02-01' });
    assert.ok(yearEndSummary.earner_breakdown);
    assert.equal(yearEndSummary.earner_breakdown.user.remaining_paychecks, 0);
    assert.equal(yearEndSummary.earner_breakdown.spouse.remaining_paychecks, 0);
    assert.equal(
      yearEndSummary.earner_breakdown.both.federal.projected_tax_liability_cents,
      yearEndSummary.annual.federal.total_tax_cents,
    );
    assert.equal(
      yearEndSummary.earner_breakdown.both.states.CA!.projected_tax_liability_cents,
      yearEndSummary.annual.states.CA!.total_tax_cents,
    );
  });

  it('identifies which earner overpaid and which earner underpaid with cross-earner offset and jurisdiction standings', () => {
    const cfg = getDefaultTaxConfig(2026);
    const householdSettings: HouseholdSettings = {
      ...structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      owners: {
        user: { display_name: 'Alice', keywords: ['Alice'] },
        spouse: { display_name: 'Bob', keywords: ['Bob'] },
        joint: { display_name: 'Joint', keywords: ['Joint'] },
      },
    };

    const userW2 = makeDoc({
      id: 'w2-user',
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Acme',
    });
    const spouseW2 = makeDoc({
      id: 'w2-spouse',
      doc_owner: 'spouse',
      doc_category: 'w2',
      institution: 'State CA',
    });

    // Alice earns $300k and heavily overwithholds; Bob earns $100k and heavily underwithholds
    const items: LineItemRecord[] = [
      makeItem({
        id: 101,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 30_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 102,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box16_ca_wages',
        amount_cents: 30_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 103,
        document_id: userW2.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 8_000_000, // $80k withheld
        amount_scope: 'annual',
      }),
      makeItem({
        id: 104,
        document_id: userW2.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 3_000_000, // $30k withheld
        amount_scope: 'annual',
      }),
      makeItem({
        id: 201,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'w2_box1_wages',
        amount_cents: 10_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 202,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'w2_box16_ca_wages',
        amount_cents: 10_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 203,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'withholding_fed',
        amount_cents: 500_000, // $5k withheld (severely underwithheld)
        amount_scope: 'annual',
      }),
      makeItem({
        id: 204,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'withholding_ca',
        amount_cents: 100_000, // $1k withheld (severely underwithheld)
        amount_scope: 'annual',
      }),
    ];

    const rsuProj = projectRsuYear([], [], 2026);
    const result = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-12-31',
      docs: [userW2, spouseW2],
      items,
      rsuProjection: rsuProj,
      directPayments: [],
      householdSettings,
      taxConfig: cfg,
      activeStates: ['CA'],
      residentState: 'CA',
    });

    assert.ok(result.overpayment_summary, 'overpayment_summary must be populated');
    const summary = result.overpayment_summary;
    assert.deepEqual(summary.overpaid_earners, ['user']);
    assert.deepEqual(summary.underpaid_earners, ['spouse']);
    assert.deepEqual(summary.settled_earners, []);

    const alice = summary.earners.find((e) => e.scope === 'user')!;
    const bob = summary.earners.find((e) => e.scope === 'spouse')!;
    assert.equal(alice.display_name, 'Alice');
    assert.equal(alice.is_active, true);
    assert.equal(alice.status, 'overpaid');
    assert.ok(alice.overpaid_cents > 0);
    assert.equal(alice.underpaid_cents, 0);
    assert.equal(alice.federal.status, 'overpaid');
    assert.equal(alice.states.CA!.status, 'overpaid');

    assert.equal(bob.display_name, 'Bob');
    assert.equal(bob.is_active, true);
    assert.equal(bob.status, 'underpaid');
    assert.ok(bob.underpaid_cents > 0);
    assert.equal(bob.overpaid_cents, 0);
    assert.equal(bob.federal.status, 'underpaid');
    assert.equal(bob.states.CA!.status, 'underpaid');

    assert.equal(
      summary.cross_earner_offset_cents,
      Math.min(alice.overpaid_cents, bob.underpaid_cents),
    );
    assert.ok(summary.cross_earner_offset_cents > 0);
    assert.equal(
      summary.household_net_balance_due_cents,
      result.both.total.projected_balance_due_cents,
    );
    assert.equal(result.user.total.payment_status, 'overpaid');
    assert.equal(result.spouse.total.payment_status, 'underpaid');
  });

  it('marks inactive spouse as is_active=false and excludes them from overpaid/underpaid lists in single-earner households', () => {
    const cfg = getDefaultTaxConfig(2026);
    const userW2 = makeDoc({
      id: 'w2-only-user',
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Acme',
    });
    const items: LineItemRecord[] = [
      makeItem({
        id: 301,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 20_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 302,
        document_id: userW2.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 1_000_000,
        amount_scope: 'annual',
      }),
    ];

    const result = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-12-31',
      docs: [userW2],
      items,
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments: [],
      householdSettings: structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      taxConfig: cfg,
      activeStates: [],
      residentState: null,
    });

    assert.ok(result.overpayment_summary);
    const spouse = result.overpayment_summary.earners.find((e) => e.scope === 'spouse')!;
    assert.equal(spouse.is_active, false);
    assert.deepEqual(result.overpayment_summary.underpaid_earners, ['user']);
    assert.deepEqual(result.overpayment_summary.overpaid_earners, []);
    assert.deepEqual(result.overpayment_summary.settled_earners, []);
    assert.equal(result.overpayment_summary.cross_earner_offset_cents, 0);
  });

  it('assigns $0 non-resident state liability (never underpaid) to earner with no income in that state, and marks stray withholding as overpaid', () => {
    const cfg = getDefaultTaxConfig(2026);
    const householdSettings: HouseholdSettings = {
      ...structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      owners: {
        user: { display_name: 'Alice', keywords: ['Alice'] },
        spouse: { display_name: 'Bob', keywords: ['Bob'] },
        joint: { display_name: 'Joint', keywords: ['Joint'] },
      },
    };
    const userW2 = makeDoc({
      id: 'w2-nr-user',
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Acme',
    });
    const spouseW2 = makeDoc({
      id: 'w2-nr-spouse',
      doc_owner: 'spouse',
      doc_category: 'w2',
      institution: 'State CA',
    });

    const items: LineItemRecord[] = [
      makeItem({
        id: 401,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 30_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 402,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box16_ca_wages',
        amount_cents: 30_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 403,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box16_ny_wages',
        amount_cents: 5_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 404,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box16_state_wages',
        jurisdiction: 'NJ',
        state_code: 'NJ',
        amount_cents: 2_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 405,
        document_id: userW2.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 7_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 406,
        document_id: userW2.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 2_500_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 407,
        document_id: userW2.id,
        owner: 'user',
        category: 'withholding_ny',
        amount_cents: 300_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 408,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'w2_box1_wages',
        amount_cents: 10_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 409,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'w2_box16_ca_wages',
        amount_cents: 10_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 410,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'withholding_fed',
        amount_cents: 2_500_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 411,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'withholding_ca',
        amount_cents: 1_000_000,
        amount_scope: 'annual',
      }),
      // Stray NJ withholding for Bob despite $0 NJ income
      makeItem({
        id: 412,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'withholding_state',
        jurisdiction: 'NJ',
        state_code: 'NJ',
        amount_cents: 50_000,
        amount_scope: 'annual',
      }),
    ];

    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-12-31',
      docs: [userW2, spouseW2],
      items,
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments: [],
      householdSettings,
      taxConfig: cfg,
      activeStates: ['CA', 'NY', 'NJ'],
      residentState: 'CA',
    });

    assert.ok(res.both.states.NY!.projected_tax_liability_cents > 0);
    assert.ok(res.both.states.NJ!.projected_tax_liability_cents > 0);

    // Bob earned $0 in NY and $0 in NJ
    assert.equal(res.spouse.states.NY!.income_share_pct, '0.00');
    assert.equal(res.spouse.states.NY!.projected_tax_liability_cents, 0);
    assert.equal(res.spouse.states.NY!.projected_balance_due_cents, 0);
    assert.equal(res.spouse.states.NY!.payment_status, 'settled');

    assert.equal(res.spouse.states.NJ!.income_share_pct, '0.00');
    assert.equal(res.spouse.states.NJ!.projected_tax_liability_cents, 0);
    assert.equal(res.spouse.states.NJ!.projected_balance_due_cents, -50_000);
    assert.equal(res.spouse.states.NJ!.payment_status, 'overpaid');

    const bobStanding = res.overpayment_summary!.earners.find((e) => e.scope === 'spouse')!;
    assert.equal(bobStanding.states.NY!.income_share_pct, '0.00');
    assert.equal(bobStanding.states.NY!.status, 'settled');
    assert.equal(bobStanding.states.NY!.underpaid_cents, 0);
    assert.equal(bobStanding.states.NJ!.income_share_pct, '0.00');
    assert.equal(bobStanding.states.NJ!.status, 'overpaid');
    assert.equal(bobStanding.states.NJ!.overpaid_cents, 50_000);

    // Alice earned 100% of NY and NJ
    assert.equal(res.user.states.NY!.income_share_pct, '100.00');
    assert.equal(
      res.user.states.NY!.projected_tax_liability_cents,
      res.both.states.NY!.projected_tax_liability_cents,
    );
    assert.equal(res.user.states.NJ!.income_share_pct, '100.00');
    assert.equal(
      res.user.states.NJ!.projected_tax_liability_cents,
      res.both.states.NJ!.projected_tax_liability_cents,
    );

    // Sum invariants hold across all active states
    assert.equal(
      res.user.total.projected_tax_liability_cents + res.spouse.total.projected_tax_liability_cents,
      res.both.total.projected_tax_liability_cents,
    );
    assertTotalEqualsSumOfJurisdictions(res.both.total, res.both.federal, res.both.states, [
      'CA',
      'NY',
      'NJ',
    ]);
    assertTotalEqualsSumOfJurisdictions(res.user.total, res.user.federal, res.user.states, [
      'CA',
      'NY',
      'NJ',
    ]);
    assertTotalEqualsSumOfJurisdictions(res.spouse.total, res.spouse.federal, res.spouse.states, [
      'CA',
      'NY',
      'NJ',
    ]);
  });

  it('splits non-resident state liability by state-specific income ratio when both earners earn in that state', () => {
    const cfg = getDefaultTaxConfig(2026);
    const userW2 = makeDoc({
      id: 'w2-both-ny-user',
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Acme',
    });
    const spouseW2 = makeDoc({
      id: 'w2-both-ny-spouse',
      doc_owner: 'spouse',
      doc_category: 'w2',
      institution: 'NY Co',
    });

    // Federal/CA: Alice $300k (75%), Bob $100k (25%)
    // NY: Alice $20k (25%), Bob $60k (75%)
    const items: LineItemRecord[] = [
      makeItem({
        id: 501,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 30_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 502,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box16_ny_wages',
        amount_cents: 2_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 503,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'w2_box1_wages',
        amount_cents: 10_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 504,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'w2_box16_ny_wages',
        amount_cents: 6_000_000,
        amount_scope: 'annual',
      }),
    ];

    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-12-31',
      docs: [userW2, spouseW2],
      items,
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments: [],
      householdSettings: structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      taxConfig: cfg,
      activeStates: ['CA', 'NY'],
      residentState: 'CA',
    });

    assert.equal(res.user.federal.income_share_pct, '75.00');
    assert.equal(res.spouse.federal.income_share_pct, '25.00');
    assert.equal(res.user.states.CA!.income_share_pct, '75.00');
    assert.equal(res.spouse.states.CA!.income_share_pct, '25.00');
    assert.equal(res.user.states.NY!.income_share_pct, '25.00');
    assert.equal(res.spouse.states.NY!.income_share_pct, '75.00');
    assert.ok(
      res.spouse.states.NY!.projected_tax_liability_cents >
        res.user.states.NY!.projected_tax_liability_cents,
    );
    assert.equal(
      res.user.states.NY!.projected_tax_liability_cents +
        res.spouse.states.NY!.projected_tax_liability_cents,
      res.both.states.NY!.projected_tax_liability_cents,
    );
  });

  it('falls back to state withholding share when non-resident state has tax but no per-earner state wages', () => {
    const cfg = getDefaultTaxConfig(2026);
    const userW2 = makeDoc({
      id: 'w2-fb-user',
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Acme',
    });
    const spouseW2 = makeDoc({
      id: 'w2-fb-spouse',
      doc_owner: 'spouse',
      doc_category: 'w2',
      institution: 'State CA',
    });

    const items: LineItemRecord[] = [
      makeItem({
        id: 601,
        document_id: userW2.id,
        owner: 'user',
        category: 'w2_box1_wages',
        amount_cents: 20_000_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 602,
        document_id: userW2.id,
        owner: 'user',
        category: 'withholding_ny',
        amount_cents: 300_000,
        amount_scope: 'annual',
      }),
      makeItem({
        id: 603,
        document_id: spouseW2.id,
        owner: 'spouse',
        category: 'w2_box1_wages',
        amount_cents: 20_000_000,
        amount_scope: 'annual',
      }),
    ];

    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-12-31',
      docs: [userW2, spouseW2],
      items,
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments: [],
      householdSettings: structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      taxConfig: cfg,
      activeStates: ['CA', 'NY'],
      residentState: 'CA',
      baseTaxInput: {
        tax_year: 2026,
        user_fed_wages_cents: 20_000_000,
        spouse_fed_wages_cents: 20_000_000,
        user_ca_wages_cents: 20_000_000,
        spouse_ca_wages_cents: 20_000_000,
        ny_sourced_wages_cents: 5_000_000,
        ny_withheld_cents: 300_000,
        active_states: ['CA', 'NY'],
        resident_state: 'CA',
      },
    });

    assert.ok(res.both.states.NY!.projected_tax_liability_cents > 0);
    assert.equal(res.user.states.NY!.income_share_pct, '100.00');
    assert.equal(
      res.user.states.NY!.projected_tax_liability_cents,
      res.both.states.NY!.projected_tax_liability_cents,
    );
    assert.equal(res.spouse.states.NY!.income_share_pct, '0.00');
    assert.equal(res.spouse.states.NY!.projected_tax_liability_cents, 0);
    assert.equal(res.spouse.states.NY!.payment_status, 'settled');
  });

  it('does not leak non-CA mid-year spouse payslip wages into non-resident CA tax liability', () => {
    const cfg = getDefaultTaxConfig(2026);
    const userDoc = makeDoc({
      id: 'pay-tx-user',
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday',
    });
    const spouseDoc = makeDoc({
      id: 'pay-tx-spouse',
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Acme TX',
    });

    const items: LineItemRecord[] = [
      // Primary has CA non-resident wages + CA withholding
      makeItem({
        id: 701,
        document_id: userDoc.id,
        owner: 'user',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_000_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 702,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 80_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 703,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 12_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 704,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_ca',
        amount_cents: 12_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 705,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 960_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      // Spouse works solely in TX (mid-year payslip, no W-2 yet, $0 CA wages, $0 CA withholding)
      makeItem({
        id: 706,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 800_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 707,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'taxable_wages_fed',
        amount_cents: 4_800_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
    ];

    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-07-05',
      docs: [userDoc, spouseDoc],
      items,
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments: [],
      householdSettings: structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      taxConfig: cfg,
      activeStates: ['TX', 'CA'],
      residentState: 'TX',
    });

    assert.ok(res.both.states.CA!.projected_tax_liability_cents > 0);
    assert.equal(res.user.states.CA!.income_share_pct, '100.00');
    assert.equal(
      res.user.states.CA!.projected_tax_liability_cents,
      res.both.states.CA!.projected_tax_liability_cents,
    );
    assert.equal(res.spouse.states.CA!.income_share_pct, '0.00');
    assert.equal(res.spouse.states.CA!.projected_tax_liability_cents, 0);
    assert.equal(res.spouse.states.CA!.projected_balance_due_cents, 0);
    assert.equal(res.spouse.states.CA!.payment_status, 'settled');
  });

  it('uses resident worldwide share for CA in auto mode when both CA and NY are detected without explicit resident_state', async () => {
    const db = new FakeDatabase();

    // Default household settings: mode='auto', resident_state=null
    const userDoc = await db.upsertDocument({
      source: 'nextcloud',
      nextcloud_path: '/Taxes/2026/Primary/uber_2026_12_15.pdf',
      folder_path: '/Taxes/2026/Primary',
      original_filename: 'uber_2026_12_15.pdf',
      cache_filename: 'u-auto-ca-ny.pdf',
      sha256: 'c'.repeat(64),
      size_bytes: 1000,
      tax_year: 2026,
    });
    await db.saveDocumentParse(userDoc.id, {
      docOwner: 'user',
      docCategory: 'payslip',
      institution: 'Uber Technologies',
      parserName: 'uber',
      parserVersion: '1.0',
      parseStatus: 'parsed',
      parseMetadataJson: { ytd_taxes_available: true, detected_states: ['CA', 'NY'] },
    });
    await db.replaceDocumentLineItems(userDoc.id, [
      {
        tax_year: 2026,
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 800_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Federal Withholding',
        amount_cents: 150_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Withholding',
        amount_cents: 65_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_fed',
        label: 'Fed Taxable Wages YTD',
        amount_cents: 40_000_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_ca',
        label: 'CA Taxable Wages YTD',
        amount_cents: 40_000_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_ny',
        label: 'NY Taxable Wages YTD',
        amount_cents: 2_000_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Fed Withholding YTD',
        amount_cents: 11_500_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Withholding YTD',
        amount_cents: 3_600_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_ny',
        label: 'NY Withholding YTD',
        amount_cents: 70_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
    ]);

    // Spouse on Cal Employee Connect: no explicit taxable_wages_ca line, only taxable_wages_fed + withholding_ca
    const spouseDoc = await db.upsertDocument({
      source: 'nextcloud',
      nextcloud_path: '/Taxes/2026/Spouse/cec_11_2026.pdf',
      folder_path: '/Taxes/2026/Spouse',
      original_filename: 'cec_11_2026.pdf',
      cache_filename: 's-auto-ca-ny.pdf',
      sha256: 'd'.repeat(64),
      size_bytes: 1000,
      tax_year: 2026,
    });
    await db.saveDocumentParse(spouseDoc.id, {
      docOwner: 'spouse',
      docCategory: 'payslip',
      institution: 'Cal Employee Connect',
      parserName: 'cec',
      parserVersion: '1.0',
      parseStatus: 'parsed',
      parseMetadataJson: {
        ytd_taxes_available: true,
        pay_period_label: '11/26',
        detected_states: ['CA'],
      },
    });
    await db.replaceDocumentLineItems(spouseDoc.id, [
      {
        tax_year: 2026,
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_300_000,
        owner: 'spouse',
        amount_scope: 'period',
        pay_period_end: '2026-11-30',
        statement_date: '2026-12-01',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Federal Withholding',
        amount_cents: 250_000,
        owner: 'spouse',
        amount_scope: 'period',
        pay_period_end: '2026-11-30',
        statement_date: '2026-12-01',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Withholding',
        amount_cents: 62_000,
        owner: 'spouse',
        amount_scope: 'period',
        pay_period_end: '2026-11-30',
        statement_date: '2026-12-01',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_fed',
        label: 'Fed Taxable Wages YTD',
        amount_cents: 17_200_000,
        owner: 'spouse',
        amount_scope: 'ytd',
        pay_period_end: '2026-11-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Fed Withholding YTD',
        amount_cents: 2_460_000,
        owner: 'spouse',
        amount_scope: 'ytd',
        pay_period_end: '2026-11-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Withholding YTD',
        amount_cents: 825_000,
        owner: 'spouse',
        amount_scope: 'ytd',
        pay_period_end: '2026-11-30',
      },
    ]);

    const svc = new TaxSummaryService(db);
    const summary = await svc.getYearSummary(2026, { asOfDate: '2026-12-28' });

    assert.equal(summary.annual.resident_state, 'CA');
    assert.ok(summary.earner_breakdown);
    const eb = summary.earner_breakdown;
    assert.deepEqual(eb.active_states, ['CA', 'NY']);

    // CA is the effective resident state, so CA income share matches worldwide income share (~68.8% / ~31.2%)
    assert.equal(eb.user.states.CA!.income_share_pct, eb.user.income_share_pct);
    assert.equal(eb.spouse.states.CA!.income_share_pct, eb.spouse.income_share_pct);
    assert.equal(eb.spouse.states.CA!.payment_status, 'underpaid');
    assert.equal(eb.user.states.CA!.payment_status, 'overpaid');

    // current_earner_breakdown also preserves CA effective resident state share
    assert.ok(summary.current_earner_breakdown);
    assert.equal(
      summary.current_earner_breakdown.user.states.CA!.income_share_pct,
      summary.current_earner_breakdown.user.income_share_pct,
    );
    assert.equal(
      summary.current_earner_breakdown.spouse.states.CA!.income_share_pct,
      summary.current_earner_breakdown.spouse.income_share_pct,
    );

    // NY remains non-resident sourced strictly to Primary
    assert.equal(eb.user.states.NY!.income_share_pct, '100.00');
    assert.equal(eb.spouse.states.NY!.income_share_pct, '0.00');
    assert.equal(eb.spouse.states.NY!.projected_tax_liability_cents, 0);
  });

  it('includes spouse YTD wages in non-resident CA share when spouse has CA withholding without explicit CA wage lines', () => {
    const cfg = getDefaultTaxConfig(2026);
    const userDoc = makeDoc({
      id: 'pay-nr-ca-user',
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday',
    });
    const spouseDoc = makeDoc({
      id: 'pay-nr-ca-spouse',
      doc_owner: 'spouse',
      doc_category: 'payslip',
      institution: 'Cal Employee Connect',
      parse_metadata_json: { pay_period_label: '06/26' },
    });

    const items: LineItemRecord[] = [
      // Primary: $200k projected CA ($100k YTD + 12 * $8,333.33 -> use clean $100k YTD + 12 * $10k = $220k)
      makeItem({
        id: 801,
        document_id: userDoc.id,
        owner: 'user',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_000_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 802,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 80_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 803,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 12_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 804,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_ca',
        amount_cents: 12_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 805,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 960_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      // Spouse: CEC payslip with CA withholding YTD + period, no explicit taxable_wages_ca
      // $60k YTD + 6 * $10k = $120k projected -> exact 1/3 of ($240k + $120k) = 33.33%
      makeItem({
        id: 806,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_000_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 807,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'withholding_ca',
        amount_cents: 50_000,
        amount_scope: 'period',
        pay_period_end: '2026-06-30',
        statement_date: '2026-06-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 808,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'taxable_wages_fed',
        amount_cents: 6_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
      makeItem({
        id: 809,
        document_id: spouseDoc.id,
        owner: 'spouse',
        category: 'withholding_ca',
        amount_cents: 300_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-06-30',
      }),
    ];

    const res = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-07-05',
      docs: [userDoc, spouseDoc],
      items,
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments: [],
      householdSettings: structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      taxConfig: cfg,
      activeStates: ['TX', 'CA'],
      residentState: 'TX',
    });

    assert.equal(res.user.states.CA!.income_share_pct, '66.67');
    assert.equal(res.spouse.states.CA!.income_share_pct, '33.33');
  });

  it('supports projectRemainingPaychecks=false so current_earner_breakdown matches annual YTD+RSU basis exactly', () => {
    const cfg = getDefaultTaxConfig(2026);
    const userDoc = makeDoc({
      id: 'pay-cur-user',
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday',
    });
    const items: LineItemRecord[] = [
      makeItem({
        id: 901,
        document_id: userDoc.id,
        owner: 'user',
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_800_000,
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 902,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 450_000,
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 903,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 150_000,
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 904,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_fed',
        amount_cents: 45_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      }),
      makeItem({
        id: 905,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_ca',
        amount_cents: 45_000_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      }),
      makeItem({
        id: 906,
        document_id: userDoc.id,
        owner: 'user',
        category: 'taxable_wages_ny',
        amount_cents: 1_500_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      }),
      makeItem({
        id: 907,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_fed',
        amount_cents: 8_820_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      }),
      makeItem({
        id: 908,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ca',
        amount_cents: 3_290_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      }),
      makeItem({
        id: 909,
        document_id: userDoc.id,
        owner: 'user',
        category: 'withholding_ny',
        amount_cents: 10_000,
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      }),
    ];

    const directPayments: EstimatedPaymentRecord[] = [
      {
        id: 1,
        tax_year: 2026,
        jurisdiction: 'new_york',
        payment_date: '2026-09-15',
        amount_cents: 50_000,
        quarter: 3,
        notes: 'NY Q3',
        created_at: '2026-09-15T00:00:00Z',
      },
    ];

    const projected = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-12-28',
      docs: [userDoc],
      items,
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments,
      householdSettings: structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      taxConfig: cfg,
      activeStates: ['CA', 'NY'],
      residentState: 'CA',
      projectRemainingPaychecks: true,
    });
    const current = computeEarnerBreakdown({
      taxYear: 2026,
      asOfDate: '2026-12-28',
      docs: [userDoc],
      items,
      rsuProjection: projectRsuYear([], [], 2026),
      directPayments,
      householdSettings: structuredClone(DEFAULT_HOUSEHOLD_SETTINGS),
      taxConfig: cfg,
      activeStates: ['CA', 'NY'],
      residentState: 'CA',
      projectRemainingPaychecks: false,
    });

    assert.equal(projected.both.remaining_paychecks, 1);
    assert.equal(current.both.remaining_paychecks, 0);
    assert.equal(current.both.projected_remaining_wages_cents, 0);
    // Projected NY liability is slightly higher than current NY liability due to worldwide AGI rate effect
    assert.ok(
      projected.both.states.NY!.projected_tax_liability_cents >
        current.both.states.NY!.projected_tax_liability_cents,
    );
    assert.equal(
      current.both.states.NY!.projected_balance_due_cents,
      current.both.states.NY!.projected_tax_liability_cents - 10_000 - 50_000,
    );
  });

  it('TaxSummaryService returns projected_annual, projected_quarterly, and current_earner_breakdown aligned with annual and excess OASDI', async () => {
    const db = new FakeDatabase();
    const service = new TaxSummaryService(db);
    const userDoc = await db.upsertDocument({
      source: 'nextcloud',
      nextcloud_path: '/Taxes/2026/Primary/user_dec15.pdf',
      folder_path: '/Taxes/2026/Primary',
      original_filename: 'user_dec15.pdf',
      cache_filename: 'user_dec15.pdf',
      sha256: 'e'.repeat(64),
      size_bytes: 1000,
      tax_year: 2026,
    });
    await db.saveDocumentParse(userDoc.id, {
      docOwner: 'user',
      docCategory: 'payslip',
      institution: 'Workday',
      parserName: 'workday',
      parserVersion: '1.0',
      parseStatus: 'parsed',
      parseMetadataJson: { ytd_taxes_available: true, detected_states: ['CA', 'NY'] },
    });

    await db.replaceDocumentLineItems(userDoc.id, [
      {
        tax_year: 2026,
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_800_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Fed WH',
        amount_cents: 450_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA WH',
        amount_cents: 150_000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-12-15',
        statement_date: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_fed',
        label: 'Fed Wages YTD',
        amount_cents: 45_000_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_ca',
        label: 'CA Wages YTD',
        amount_cents: 45_000_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_ny',
        label: 'NY Wages YTD',
        amount_cents: 1_500_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'taxable_wages_oasdi',
        label: 'OASDI Wages YTD',
        amount_cents: 15_000_000, // below cap, with excess OASDI withheld from job switch
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_oasdi',
        label: 'OASDI WH YTD',
        amount_cents: 1_200_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Fed WH YTD',
        amount_cents: 8_820_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA WH YTD',
        amount_cents: 3_290_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
      {
        tax_year: 2026,
        category: 'withholding_ny',
        label: 'NY WH YTD',
        amount_cents: 10_000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-12-15',
      },
    ]);

    await db.createEstimatedPayment({
      taxYear: 2026,
      jurisdiction: 'new_york',
      paymentDate: '2026-09-15',
      amountCents: 50_000,
      quarter: 3,
    });

    const summary = await service.getYearSummary(2026, {
      asOfDate: '2026-12-28',
      scheduleAi: true,
    });

    assert.ok(summary.projected_annual, 'projected_annual must be returned');
    assert.ok(summary.projected_quarterly, 'projected_quarterly must be returned');
    assert.ok(summary.current_earner_breakdown, 'current_earner_breakdown must be returned');

    // current_earner_breakdown matches annual YTD basis exactly (including direct NY payment)
    assert.equal(summary.current_earner_breakdown.both.remaining_paychecks, 0);
    assert.equal(
      summary.current_earner_breakdown.both.states.NY!.projected_tax_liability_cents,
      summary.annual.new_york!.total_tax_cents,
    );
    assert.equal(
      summary.current_earner_breakdown.both.states.NY!.projected_balance_due_cents,
      summary.annual.new_york!.total_tax_cents - summary.annual.new_york!.withheld_cents - 50_000,
    );

    // projected_annual matches earner_breakdown full-year projection and preserves excess OASDI credit
    assert.equal(
      summary.projected_annual.new_york!.total_tax_cents,
      summary.earner_breakdown!.both.states.NY!.projected_tax_liability_cents,
    );
    assert.ok(
      summary.projected_annual.new_york!.total_tax_cents > summary.annual.new_york!.total_tax_cents,
    );
    assert.ok(summary.annual.federal.excess_oasdi_credit_cents > 0);
    assert.equal(
      summary.projected_annual.federal.excess_oasdi_credit_cents,
      summary.annual.federal.excess_oasdi_credit_cents,
    );

    // projected_quarterly uses standard Safe Harbor (scheduleAi: false)
    assert.equal(summary.projected_quarterly.schedule_ai_enabled, false);
    assert.equal(
      summary.projected_quarterly.jurisdictions.new_york!.current_total_tax_cents,
      summary.projected_annual.new_york!.total_tax_cents,
    );

    // When year has ended (remaining_paychecks === 0), projected_annual equals annual
    const finalized = await service.getYearSummary(2026, { asOfDate: '2027-02-01' });
    assert.deepEqual(finalized.projected_annual, finalized.annual);
    assert.equal(finalized.current_earner_breakdown!.both.remaining_paychecks, 0);
    assert.equal(
      finalized.current_earner_breakdown!.both.states.NY!.projected_tax_liability_cents,
      finalized.earner_breakdown!.both.states.NY!.projected_tax_liability_cents,
    );
  });
});
