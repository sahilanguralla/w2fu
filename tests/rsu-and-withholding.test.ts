import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  DocumentRecord,
  EarnerBaseline,
  LineItemRecord,
  PriorYearReturnRecord,
} from '../shared/types.js';
import { Decimal } from '../src/decimal.js';
import { computeGrantAllocation, projectRsuYear } from '../src/rsu-schedule.js';
import { getDefaultTaxConfig } from '../src/tax-tables.js';
import { TaxSummaryService } from '../src/tax-summary-service.js';
import { extractEmpiricalBaselines, planNextYearWithholding } from '../src/withholding-planner.js';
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

function makePriorYear(partial: Partial<PriorYearReturnRecord>): PriorYearReturnRecord {
  return {
    tax_year: 2026,
    filing_status: 'mfj',
    fed_agi_cents: 0,
    fed_total_tax_cents: 0,
    ca_agi_cents: 0,
    ca_total_tax_cents: 0,
    ny_agi_cents: 0,
    ny_total_tax_cents: 0,
    fed_cap_loss_carryforward_cents: 0,
    ca_cap_loss_carryforward_cents: 0,
    state_returns_json: {},
    source_document_id: null,
    confirmed: true,
    notes: null,
    ...partial,
  };
}

describe('RsuScheduleTests', () => {
  it('test_compute_grant_allocation_workdays_and_percentages', () => {
    const [caPct, nyPct] = computeGrantAllocation({ ny_workdays: 60, total_workdays: 240 });
    assert.ok(caPct.equals(new Decimal('75.0000')));
    assert.ok(nyPct.equals(new Decimal('25.0000')));

    const [caPct2, nyPct2] = computeGrantAllocation({ ny_workdays: 1, total_workdays: 3 });
    assert.ok(nyPct2.equals(new Decimal('33.3333')));
    assert.ok(caPct2.equals(new Decimal('66.6667')));
    assert.ok(caPct2.plus(nyPct2).equals(new Decimal('100.0000')));

    const [caPct3, nyPct3] = computeGrantAllocation({
      ny_allocation_pct: '12.5000',
      ca_allocation_pct: '87.5000',
    });
    assert.ok(caPct3.equals(new Decimal('87.5000')));
    assert.ok(nyPct3.equals(new Decimal('12.5000')));

    assert.throws(() => computeGrantAllocation({ ny_workdays: 250, total_workdays: 240 }));
    assert.throws(() => computeGrantAllocation({ ny_workdays: -1, total_workdays: 240 }));
    assert.throws(() => computeGrantAllocation({ ny_workdays: 0, total_workdays: 0 }));
    assert.throws(() => computeGrantAllocation({ ny_workdays: true, total_workdays: 100 }));
    assert.throws(() =>
      computeGrantAllocation({ ny_allocation_pct: '105', ca_allocation_pct: '0' }),
    );
    assert.throws(() =>
      computeGrantAllocation({ ny_allocation_pct: '60', ca_allocation_pct: '50' }),
    );
  });

  it('test_project_rsu_year_mixed_vested_projected_and_scenario_override', () => {
    const grants = [
      {
        id: 1,
        grant_label: '2024-NH-RSU',
        ticker: 'ACME',
        owner: 'user',
        assumed_share_price_cents: 8000,
        ny_workdays: 60,
        total_workdays: 240,
      },
      {
        id: 2,
        grant_label: '2025-REF-RSU',
        ticker: 'ACME',
        owner: 'user',
        assumed_share_price_cents: 8000,
        ny_allocation_pct: '0',
        ca_allocation_pct: '100',
      },
    ];
    const vests = [
      {
        id: 10,
        grant_id: 1,
        vest_date: '2025-11-16',
        shares: '100.0000',
        status: 'vested',
        actual_gross_cents: 700000,
        total_taxes_cents: 250000,
      },
      {
        id: 11,
        grant_id: 1,
        vest_date: '2026-03-16',
        shares: '100.0000',
        status: 'vested',
        actual_gross_cents: 800000,
        total_taxes_cents: 320000,
      },
      {
        id: 12,
        grant_id: 2,
        vest_date: '2026-06-16',
        shares: '50.0000',
        status: 'vested',
        actual_fmv_cents: 9000,
        total_taxes_cents: null,
      },
      {
        id: 13,
        grant_id: 1,
        vest_date: '2026-09-16',
        shares: '200.0000',
        status: 'projected',
      },
      {
        id: 14,
        grant_id: 2,
        vest_date: '2026-12-16',
        shares: '100.0000',
        status: 'projected',
      },
    ];

    const res = projectRsuYear(grants, vests, 2026);
    assert.equal(res.tax_year, 2026);
    assert.equal(res.vested_gross_cents, 1250000);
    assert.equal(res.projected_gross_cents, 2400000);
    assert.equal(res.total_gross_cents, 3650000);

    assert.equal(res.ny_sourced_cents, 600000);
    assert.equal(res.ca_sourced_cents, 3050000);
    assert.equal(res.actual_total_taxes_cents, 320000);

    assert.equal(res.projected_fed_wh_cents, 627000);
    assert.equal(res.projected_ca_wh_cents, 250635);
    assert.equal(res.projected_ny_wh_cents, 46800);
    assert.equal(res.total_projected_wh_cents, 627000 + 250635 + 46800);
    assert.equal(res.vest_events.length, 4);

    const res100 = projectRsuYear(grants, vests, 2026, {
      scenarioPriceCents: 10000,
      fedSuppRate: new Decimal('0.37'),
    });
    assert.equal(res100.vested_gross_cents, 1250000);
    assert.equal(res100.projected_gross_cents, 3000000);
    assert.equal(res100.total_gross_cents, 4250000);
    assert.equal(res100.projected_fed_wh_cents, Math.round((450000 + 3000000) * 0.37));
  });
});

describe('EmpiricalBaselinesTests', () => {
  it('test_extract_empirical_baselines_user_and_spouse', () => {
    const documents: DocumentRecord[] = [
      makeDoc({
        id: 'doc-workday-archived',
        status: 'archived_missing_in_nextcloud',
        doc_category: 'payslip',
        doc_owner: 'user',
        institution: 'Acme Corp',
        tax_year: 2026,
        parse_metadata_json: { regular_salary_cents: 9999999 },
      }),
      makeDoc({
        id: 'doc-workday-old',
        status: 'active',
        doc_category: 'payslip',
        doc_owner: 'user',
        institution: 'Acme Corp',
        tax_year: 2026,
        parse_metadata_json: { pay_frequency: 'semi_monthly', regular_salary_cents: 800000 },
      }),
      makeDoc({
        id: 'doc-workday-new',
        status: 'active',
        doc_category: 'payslip',
        doc_owner: 'user',
        institution: 'Acme Corp',
        tax_year: 2026,
        parse_metadata_json: {
          pay_frequency: 'semi_monthly',
          regular_salary_cents: 850000,
          regular_fed_withholding_cents: 140000,
          regular_ca_withholding_cents: 60000,
          withholding_elections: { federal: 'MFJ', ca: 'M1' },
        },
      }),
      makeDoc({
        id: 'doc-cec-jan',
        status: 'active',
        doc_category: 'payslip',
        doc_owner: 'spouse',
        institution: 'Cal Employee Connect',
        tax_year: 2026,
        parse_metadata_json: {
          pay_period_label: '01/26',
          agency_unit: 'UNIT-101',
          casdi_present: true,
        },
      }),
      makeDoc({
        id: 'doc-cec-sep',
        status: 'active',
        doc_category: 'payslip',
        doc_owner: 'spouse',
        institution: 'Cal Employee Connect',
        tax_year: 2026,
        parse_metadata_json: {
          pay_period_label: '09/26',
          agency_unit: 'UNIT-102',
          casdi_present: false,
        },
      }),
    ];

    const lineItems: LineItemRecord[] = [
      makeItem({
        id: 1,
        document_id: 'doc-workday-old',
        owner: 'user',
        category: 'wage_regular',
        label: 'Salary Pay',
        amount_cents: 800000,
        amount_scope: 'period',
        pay_period_end: '2026-02-15',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 2,
        document_id: 'doc-workday-new',
        owner: 'user',
        page_number: 2,
        category: 'wage_regular',
        label: 'Salary Pay',
        amount_cents: 850000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 3,
        document_id: 'doc-workday-new',
        owner: 'user',
        page_number: 2,
        category: 'wage_regular',
        label: 'Wellbeing Reimbursement',
        amount_cents: 15000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 4,
        document_id: 'doc-workday-new',
        owner: 'user',
        page_number: 2,
        category: 'withholding_fed',
        label: 'Federal Withholding',
        amount_cents: 140000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 5,
        document_id: 'doc-workday-new',
        owner: 'user',
        page_number: 2,
        category: 'withholding_ca',
        label: 'Work - CA',
        amount_cents: 60000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 6,
        document_id: 'doc-workday-new',
        owner: 'user',
        page_number: 2,
        category: 'pretax_401k',
        label: '401(k)',
        amount_cents: 95000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 7,
        document_id: 'doc-workday-new',
        owner: 'user',
        page_number: 2,
        category: 'pretax_sec125',
        label: 'Medical Pre-Tax',
        amount_cents: 17500,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 8,
        document_id: 'doc-workday-new',
        owner: 'user',
        page_number: 2,
        category: 'pretax_hsa',
        label: 'HSA',
        amount_cents: 20000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        reconciliation_status: 'superseded_by_newer_ytd',
      }),
      makeItem({
        id: 9,
        document_id: 'doc-workday-new',
        owner: 'user',
        page_number: 2,
        category: 'withholding_fed',
        label: 'Federal Withholding',
        amount_cents: 2500000,
        amount_scope: 'ytd',
        pay_period_end: '2026-09-30',
        reconciliation_status: 'active',
      }),
      makeItem({
        id: 20,
        document_id: 'doc-cec-jan',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'REGULAR',
        amount_cents: 920000,
        amount_scope: 'period',
        pay_period_end: '2026-01-31',
        statement_date: '2026-01-30',
      }),
      makeItem({
        id: 21,
        document_id: 'doc-cec-jan',
        owner: 'spouse',
        category: 'withholding_casdi',
        label: 'CASDI',
        amount_cents: 11000,
        amount_scope: 'period',
        pay_period_end: '2026-01-31',
        statement_date: '2026-01-30',
      }),
      makeItem({
        id: 30,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'REGULAR',
        amount_cents: 970000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 31,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'COBEN CASH',
        amount_cents: 15000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 32,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'OVERTIME',
        amount_cents: 50000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 33,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'withholding_fed',
        label: 'FEDERAL TAX',
        amount_cents: 150000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 34,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'withholding_fed_extra',
        label: 'FED TAX ADJ',
        amount_cents: 40000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 35,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'withholding_ca',
        label: 'STATE TAX',
        amount_cents: 65000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 36,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'pretax_401k',
        label: '*RETIREMENT',
        amount_cents: 75000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 37,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'pretax_commuter',
        label: '*PARKING',
        amount_cents: 6000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 38,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'pretax_sec125',
        label: '*VISION-VSP',
        amount_cents: 1000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
      makeItem({
        id: 39,
        document_id: 'doc-cec-sep',
        owner: 'spouse',
        category: 'pretax_sec125',
        label: '*BENEFITAMT',
        amount_cents: -1000,
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      }),
    ];

    const baselines = extractEmpiricalBaselines(documents, lineItems);
    const u = baselines.user;
    assert.equal(u.found, true);
    assert.equal(u.pay_periods_per_year, 24);
    assert.equal(u.regular_salary_cents, 850000);
    assert.equal(u.annual_salary_cents, 850000 * 24);
    assert.equal(u.withholding_fed_cents, 140000);
    assert.equal(u.withholding_ca_cents, 60000);
    assert.equal(u.pretax_401k_cents, 95000);
    assert.equal(u.pretax_sec125_cents, 17500);
    assert.equal(u.pretax_hsa_cents, 20000);

    const s = baselines.spouse;
    assert.equal(s.found, true);
    assert.equal(s.pay_periods_per_year, 12);
    assert.equal(s.regular_salary_cents, 970000 + 15000);
    assert.equal(s.withholding_fed_cents, 150000);
    assert.equal(s.withholding_fed_extra_cents, 40000);
    assert.equal(s.withholding_ca_cents, 65000);
    assert.equal(s.pretax_401k_cents, 75000);
    assert.equal(s.pretax_commuter_cents, 6000);
    assert.equal(s.pretax_sec125_cents, 0);
    assert.equal(s.casdi_covered, false);
    assert.equal(s.agency_unit, 'UNIT-102');
  });

  it('test_extract_empirical_baselines_metadata_fallback_and_casdi_true', () => {
    const documents: DocumentRecord[] = [
      makeDoc({
        id: 'doc-workday-meta',
        status: 'active',
        doc_category: 'payslip',
        doc_owner: 'user',
        institution: 'Acme Corp',
        tax_year: 2026,
        parse_metadata_json: {
          regular_salary_cents: 900000,
          regular_fed_withholding_cents: 150000,
          regular_ca_withholding_cents: 65000,
        },
      }),
      makeDoc({
        id: 'doc-cec-275625',
        status: 'active',
        doc_category: 'payslip',
        doc_owner: 'spouse',
        institution: 'Cal Employee Connect',
        tax_year: 2026,
        parse_metadata_json: {
          pay_period_label: '01/26',
          agency_unit: 'UNIT-101',
          casdi_present: true,
        },
      }),
    ];
    const lineItems: LineItemRecord[] = [
      makeItem({
        id: 100,
        document_id: 'doc-cec-275625',
        owner: 'spouse',
        category: 'wage_regular',
        label: 'REGULAR',
        amount_cents: 1200000,
        amount_scope: 'period',
      }),
      makeItem({
        id: 101,
        document_id: 'doc-cec-275625',
        owner: 'spouse',
        category: 'withholding_casdi',
        label: 'CASDI',
        amount_cents: 15600,
        amount_scope: 'period',
      }),
    ];
    const baselines = extractEmpiricalBaselines(documents, lineItems);
    assert.equal(baselines.user.regular_salary_cents, 900000);
    assert.equal(baselines.user.withholding_fed_cents, 150000);
    assert.equal(baselines.user.withholding_ca_cents, 65000);
    assert.equal(baselines.spouse.casdi_covered, true);
  });
});

function sampleBaselines(casdiCovered = false): { user: EarnerBaseline; spouse: EarnerBaseline } {
  return {
    user: {
      found: true,
      institution: 'Primary Employer',
      pay_periods_per_year: 24,
      latest_pay_period_end: null,
      latest_statement_date: null,
      document_id: null,
      regular_salary_cents: 850000,
      annual_salary_cents: 850000 * 24,
      withholding_fed_cents: 135000,
      withholding_fed_extra_cents: 0,
      withholding_ca_cents: 57500,
      pretax_401k_cents: 95000,
      pretax_sec125_cents: 17500,
      pretax_hsa_cents: 20000,
      pretax_commuter_cents: 0,
      withholding_elections: null,
    },
    spouse: {
      found: true,
      institution: 'Cal Employee Connect',
      pay_periods_per_year: 12,
      latest_pay_period_end: null,
      latest_statement_date: null,
      document_id: null,
      regular_salary_cents: 1400000,
      annual_salary_cents: 1400000 * 12,
      withholding_fed_cents: 150000,
      withholding_fed_extra_cents: 100000,
      withholding_ca_cents: 65000,
      pretax_401k_cents: 115000,
      pretax_commuter_cents: 6000,
      pretax_sec125_cents: 0,
      pretax_hsa_cents: 0,
      casdi_covered: casdiCovered,
      withholding_elections: null,
    },
  };
}

describe('WithholdingPlannerTests', () => {
  it('test_plan_next_year_rsu_supp_rates_scaling_ca_1m_rule_and_splits', () => {
    const cfg2027 = getDefaultTaxConfig(2027);
    const baselines = sampleBaselines(false);

    const grants = [
      {
        id: 1,
        grant_label: '2025-RSU',
        ticker: 'ACME',
        owner: 'user',
        assumed_share_price_cents: 10000,
        ny_workdays: 40,
        total_workdays: 200,
      },
    ];
    const vests = [
      {
        id: 1,
        grant_id: 1,
        vest_date: '2027-03-16',
        shares: '7000.0000',
        status: 'projected',
      },
    ];
    const rsuProj = projectRsuYear(grants, vests, 2027);

    const priorYear = makePriorYear({
      tax_year: 2026,
      confirmed: true,
      fed_agi_cents: 40000000,
      fed_total_tax_cents: 8000000,
      ca_agi_cents: 40000000,
      ca_total_tax_cents: 3000000,
      ny_agi_cents: 0,
      ny_total_tax_cents: 0,
    });

    const assumptions22: Record<string, unknown> = {
      target_year: 2027,
      user_annual_salary_cents: Math.round(850000 * 24 * 1.1),
      spouse_annual_salary_cents: 1400000 * 12,
      expected_interest_cents: 500000,
      expected_us_treasury_interest_cents: 400000,
      expected_ordinary_div_cents: 1000000,
      expected_qualified_div_cents: 800000,
      expected_lt_cap_gain_cents: 2000000,
      rsu_fed_supp_rate: '0.22',
      rsu_ca_supp_rate: '0.1023',
      rsu_ny_supp_rate: '0.1170',
      user_extra_fed_per_check_cents: 0,
      spouse_extra_fed_per_check_cents: 0,
      split_user_share_pct: 50,
    };

    const plan22 = planNextYearWithholding(baselines, rsuProj, assumptions22, cfg2027, priorYear);
    assert.equal(plan22.target_year, 2027);
    assert.equal(plan22.ca_high_income_rule_applied, true);
    assert.equal(plan22.projected_withholding.federal.total_cents, 20764000);

    const caSh = plan22.targets.safe_harbor.california!;
    assert.equal(caSh.rule_used, 'ca_1m_90pct_current');
    assert.equal(
      caSh.target_cents,
      Math.round(plan22.annual_taxes.california!.total_tax_cents * 0.9),
    );

    assert.equal(plan22.annual_taxes.california!.hsa_addback_cents, 480000);
    assert.equal(plan22.annual_taxes.california!.ca_commuter_addback_cents, 72000);
    assert.equal(plan22.annual_taxes.payroll.spouse_casdi_tax_cents, 0);

    const nyZero = plan22.targets.zero_april_balance.new_york!;
    assert.ok('gap_cents' in nyZero);
    assert.ok('overwithheld_cents' in nyZero);

    const fedZero22 = plan22.targets.zero_april_balance.federal!;
    assert.ok(fedZero22.gap_cents > 0);
    assert.equal(
      fedZero22.user_annual_extra_cents + fedZero22.spouse_annual_extra_cents,
      fedZero22.gap_cents,
    );
    assert.ok(
      Math.abs(
        fedZero22.user_w4_step4c_per_check_cents! * 24 +
          fedZero22.spouse_w4_step4c_per_check_cents! * 12 -
          fedZero22.gap_cents,
      ) <= 36,
    );

    const caZero22 = plan22.targets.zero_april_balance.california!;
    assert.ok(caZero22.gap_cents >= 0);
    assert.ok('user_de4_extra_per_check_cents' in caZero22);
    assert.ok('spouse_de4_extra_per_check_cents' in caZero22);

    const assumptions30 = { ...assumptions22, rsu_fed_supp_rate: '0.30' };
    const plan30 = planNextYearWithholding(baselines, rsuProj, assumptions30, cfg2027, priorYear);
    assert.equal(
      plan30.projected_withholding.federal.total_cents,
      plan22.projected_withholding.federal.total_cents! + 5600000,
    );

    const assumptions37 = { ...assumptions22, rsu_fed_supp_rate: '0.37' };
    const plan37 = planNextYearWithholding(baselines, rsuProj, assumptions37, cfg2027, priorYear);
    assert.equal(
      plan37.projected_withholding.federal.total_cents,
      plan22.projected_withholding.federal.total_cents! + 10500000,
    );
    assert.ok(
      plan37.targets.zero_april_balance.federal!.user_w4_step4c_per_check_cents! <
        plan30.targets.zero_april_balance.federal!.user_w4_step4c_per_check_cents!,
    );
    assert.ok(
      plan30.targets.zero_april_balance.federal!.user_w4_step4c_per_check_cents! <
        fedZero22.user_w4_step4c_per_check_cents!,
    );
  });

  it('test_100pct_prior_year_safe_harbor_and_empty_baselines', () => {
    const cfg2027 = getDefaultTaxConfig(2027);
    const emptyBaselines = extractEmpiricalBaselines([], []);
    assert.equal(emptyBaselines.user.found, false);
    assert.equal(emptyBaselines.spouse.found, false);

    const rsuProj = projectRsuYear([], [], 2027);
    const priorLowAgi = makePriorYear({
      tax_year: 2026,
      confirmed: true,
      fed_agi_cents: 14000000,
      fed_total_tax_cents: 1500000,
      ca_agi_cents: 14000000,
      ca_total_tax_cents: 400000,
      ny_agi_cents: 0,
      ny_total_tax_cents: 0,
    });
    const plan = planNextYearWithholding(
      emptyBaselines,
      rsuProj,
      { target_year: 2027, user_annual_salary_cents: 30000000 },
      cfg2027,
      priorLowAgi,
    );
    assert.equal(plan.ca_high_income_rule_applied, false);
    assert.equal(plan.targets.safe_harbor.federal!.rule_used, '100pct_prior');
    assert.equal(plan.targets.safe_harbor.federal!.target_cents, 1500000);
    assert.equal(plan.targets.safe_harbor.california!.rule_used, '100pct_prior');
    assert.equal(plan.targets.safe_harbor.california!.target_cents, 400000);
  });

  it('test_spouse_casdi_covered_and_custom_split_and_overwithholding', () => {
    const cfg2027 = getDefaultTaxConfig(2027);
    const baselines = sampleBaselines(true);
    const rsuProj = projectRsuYear([], [], 2027);

    const assumptions = {
      target_year: 2027,
      user_extra_fed_per_check_cents: 200000,
      split_user_share_pct: 70,
    };
    const plan = planNextYearWithholding(baselines, rsuProj, assumptions, cfg2027, null);

    assert.ok(plan.annual_taxes.payroll.spouse_casdi_tax_cents > 0);
    assert.equal(plan.prior_year_missing, true);

    const fedZero = plan.targets.zero_april_balance.federal!;
    assert.equal(fedZero.remaining_gap_cents, 0);
    assert.ok(fedZero.overwithheld_cents > 0);
    assert.equal(fedZero.user_additional_per_check_cents, 0);
    assert.equal(fedZero.spouse_additional_per_check_cents, 0);

    const caZero = plan.targets.zero_april_balance.california!;
    if (caZero.gap_cents > 0) {
      assert.ok(Math.abs(caZero.user_annual_extra_cents / caZero.gap_cents - 0.7) < 0.005);
    }
  });
});

describe('TaxSummaryServiceIntegrationTests', () => {
  it('computes year summary, waterfall, provenance masking, and withholding plan via DatabasePort', async () => {
    const db = new FakeDatabase();
    const doc = await db.upsertDocument({
      sha256: 'abc123',
      original_filename: 'workday-2026-09.pdf',
      cache_filename: 'workday-2026-09.pdf',
      size_bytes: 512,
      tax_year: 2026,
      source: 'nextcloud',
      extraction_status: 'extracted',
    });
    await db.saveDocumentParse(doc.id, {
      docOwner: 'user',
      docCategory: 'payslip',
      institution: 'Acme Corp',
      parserName: 'workday',
      parserVersion: '1.0',
      parseStatus: 'parsed',
      parseMetadataJson: { ytd_taxes_available: true, detected_states: ['CA', 'NY'] },
      taxYear: 2026,
    });
    const inserted = await db.replaceDocumentLineItems(doc.id, [
      {
        tax_year: 2026,
        category: 'taxable_wages_fed',
        label: 'Fed Taxable Wages',
        raw_line: 'SSN 123-45-6789 Wages 200000.00',
        amount_cents: 20000000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      },
      {
        tax_year: 2026,
        category: 'wage_regular',
        label: 'Salary Pay',
        amount_cents: 850000,
        owner: 'user',
        amount_scope: 'period',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      },
      {
        tax_year: 2026,
        category: 'pretax_hsa',
        label: 'HSA Contrib',
        amount_cents: 400000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_fed',
        label: 'Fed Tax',
        amount_cents: 3500000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      },
      {
        tax_year: 2026,
        category: 'withholding_ca',
        label: 'CA Tax',
        amount_cents: 1200000,
        owner: 'user',
        amount_scope: 'ytd',
        pay_period_end: '2026-09-30',
        statement_date: '2026-09-30',
      },
    ]);

    const svc = new TaxSummaryService(db);
    const summary = await svc.getYearSummary(2026, { asOfDate: '2026-10-01' });
    assert.equal(summary.tax_year, 2026);
    assert.equal(summary.annual.federal.agi_cents, 20000000);
    assert.equal(summary.annual.california!.hsa_addback_cents, 400000);
    assert.ok(summary.reconciliation_warnings.some((w) => w.code === 'ca_hsa_nonconformity'));

    const waterfall = await svc.getWaterfall(2026);
    assert.equal(waterfall.tax_year, 2026);
    assert.equal(waterfall.stages.length, 7);

    const provMasked = await svc.getLineItemProvenance(inserted[0]!.id);
    assert.ok(provMasked !== null);
    assert.equal(provMasked.masked, true);
    assert.ok(!provMasked.line_item.raw_line!.includes('123-45-6789'));

    const provUnmasked = await svc.getLineItemProvenance(inserted[0]!.id, { masked: false });
    assert.equal(provUnmasked!.masked, false);
    assert.ok(provUnmasked!.line_item.raw_line!.includes('123-45-6789'));

    const plan = await svc.runWithholdingPlan({ target_year: 2027, source_year: 2026 });
    assert.equal(plan.target_year, 2027);
    assert.equal(plan.baselines.user.found, true);
    assert.equal(plan.baselines.user.regular_salary_cents, 850000);
  });
});
