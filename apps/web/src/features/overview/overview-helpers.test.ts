import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAnnualPenaltyOverview,
  buildGuidedOverviewModel,
  computeCoveragePercent,
  countNeedsConfirmationItems,
  countQuarterlyActionItems,
  formatBalanceBadge,
  formatPlainBalance,
  formatPlainSafeHarborRule,
  getDefaultPaymentDate,
  hasActiveScenarioOverrides,
  resolveEarnerOverpaymentSummary,
} from './overview-helpers';

test('hasActiveScenarioOverrides detects any non-default scenario lever', () => {
  const defaults = {
    appliedPriceCents: null,
    rsuFedRate: '0.22',
    includeProjectedRsus: true,
    scheduleAi: false,
  };
  assert.equal(hasActiveScenarioOverrides(defaults), false);
  assert.equal(hasActiveScenarioOverrides({ ...defaults, appliedPriceCents: 18500 }), true);
  assert.equal(hasActiveScenarioOverrides({ ...defaults, rsuFedRate: '0.37' }), true);
  assert.equal(hasActiveScenarioOverrides({ ...defaults, includeProjectedRsus: false }), true);
  assert.equal(hasActiveScenarioOverrides({ ...defaults, scheduleAi: true }), true);
});

test('computeCoveragePercent handles zero/negative tax without NaN and clamps 0..100', () => {
  assert.equal(computeCoveragePercent(0, 0), 0);
  assert.equal(computeCoveragePercent(50000, 0), 100);
  assert.equal(computeCoveragePercent(50000, -100), 100);
  assert.equal(computeCoveragePercent(-500, 10000), 0);
  assert.equal(computeCoveragePercent(75000, 100000), 75);
  assert.equal(computeCoveragePercent(150000, 100000), 100);
});

test('countNeedsConfirmationItems counts only needs_confirmation items across stages', () => {
  assert.equal(countNeedsConfirmationItems(null), 0);
  const wf = {
    tax_year: 2026,
    stages: [
      {
        stage_key: 'wages',
        title: 'Wages',
        active_total_cents: 100,
        items: [
          { id: 1, confidence_status: 'confirmed' },
          { id: 2, confidence_status: 'needs_confirmation' },
        ],
      },
      {
        stage_key: 'invest',
        title: 'Investments',
        active_total_cents: 50,
        items: [{ id: 3, confidence_status: 'needs_confirmation' }],
      },
    ],
  } as unknown as Parameters<typeof countNeedsConfirmationItems>[0];
  assert.equal(countNeedsConfirmationItems(wf), 2);
});

test('countQuarterlyActionItems uses Safe Harbor by default and Schedule AI when enabled', () => {
  const quarterly = {
    as_of_date: '2026-10-01',
    schedule_ai_enabled: true,
    jurisdictions: {
      federal: {
        safe_harbor: {
          quarters: [
            { quarter: 1, status: 'covered', cumulative_shortfall_cents: 0 },
            { quarter: 4, status: 'upcoming', cumulative_shortfall_cents: 425000 },
          ],
        },
        projected_actual: {
          quarters: [
            { quarter: 1, status: 'past_due_shortfall', cumulative_shortfall_cents: 900000 },
          ],
        },
        schedule_ai: {
          quarters: [
            { quarter: 1, cumulative_shortfall_cents: 0 },
            { quarter: 4, cumulative_shortfall_cents: 0 },
          ],
        },
      },
    },
  } as unknown as Parameters<typeof countQuarterlyActionItems>[0];

  assert.equal(countQuarterlyActionItems(null, false), 0);
  assert.equal(countQuarterlyActionItems(quarterly, false), 1);
  assert.equal(countQuarterlyActionItems(quarterly, true), 0);
});

test('countQuarterlyActionItems ignores backfilled quarters and counts partially backfilled quarters with remaining shortfall', () => {
  const quarterly = {
    as_of_date: '2026-10-01',
    schedule_ai_enabled: true,
    jurisdictions: {
      federal: {
        safe_harbor: {
          quarters: [
            {
              quarter: 1,
              status: 'backfilled',
              raw_cumulative_shortfall_cents: 400000,
              backfilled_cents: 400000,
              cumulative_shortfall_cents: 0,
            },
            {
              quarter: 2,
              status: 'past_due_shortfall',
              raw_cumulative_shortfall_cents: 600000,
              backfilled_cents: 200000,
              cumulative_shortfall_cents: 400000,
            },
            {
              quarter: 3,
              status: 'past_due_shortfall',
              raw_cumulative_shortfall_cents: 200000,
              backfilled_cents: 200000,
              cumulative_shortfall_cents: 0,
            },
            {
              quarter: 4,
              status: 'upcoming',
              raw_cumulative_shortfall_cents: 400000,
              backfilled_cents: 0,
              cumulative_shortfall_cents: 400000,
            },
          ],
        },
        schedule_ai: {
          quarters: [
            {
              quarter: 1,
              raw_cumulative_shortfall_cents: 300000,
              backfilled_cents: 300000,
              cumulative_shortfall_cents: 0,
            },
            {
              quarter: 2,
              raw_cumulative_shortfall_cents: 500000,
              backfilled_cents: 200000,
              cumulative_shortfall_cents: 300000,
            },
          ],
        },
      },
    },
  } as unknown as Parameters<typeof countQuarterlyActionItems>[0];

  // Safe Harbor: Q1 backfilled (0) ignored, Q2 past_due_shortfall (>0) counted,
  // Q3 past_due_shortfall with 0 remaining shortfall ignored, Q4 upcoming (>0) counted => 2
  assert.equal(countQuarterlyActionItems(quarterly, false), 2);
  // Schedule AI: Q1 backfilled (0) ignored, Q2 (>0) counted => 1
  assert.equal(countQuarterlyActionItems(quarterly, true), 1);
});

test('getDefaultPaymentDate uses today within payment window and falls back to Apr 15 outside it', () => {
  assert.equal(getDefaultPaymentDate(2026, new Date(2026, 11, 20)), '2026-12-20');
  assert.equal(getDefaultPaymentDate(2026, new Date(2027, 0, 15)), '2027-01-15');
  assert.equal(getDefaultPaymentDate(2025, new Date(2026, 11, 20)), '2025-04-15');
  assert.equal(getDefaultPaymentDate(2027, new Date(2026, 11, 20)), '2027-04-15');
});

test('formatBalanceBadge distinguishes refund (<0), settled (0), and due (>0)', () => {
  assert.deepEqual(formatBalanceBadge(-150000), {
    text: 'Refund: $1,500.00',
    className: 'badge badge-extracted',
  });
  assert.deepEqual(formatBalanceBadge(0), {
    text: 'Settled: $0.00',
    className: 'badge badge-extracted',
  });
  assert.deepEqual(formatBalanceBadge(250000), {
    text: 'Due: $2,500.00',
    className: 'badge badge-scanned',
  });
});

test('resolveEarnerOverpaymentSummary derives overpaid/underpaid standings and cross-earner offset', () => {
  assert.equal(resolveEarnerOverpaymentSummary(null), null);

  const earnerBreakdown = {
    as_of_date: '2026-11-30',
    active_states: ['CA'],
    joint_investment_income_cents: 500000,
    joint_direct_payments_cents: 0,
    both: {
      scope: 'both',
      display_name: 'Both (Household)',
      wages_ytd_cents: 40000000,
      rsu_vested_cents: 5000000,
      investment_income_ytd_cents: 500000,
      earned_ytd_cents: 40500000,
      projected_remaining_wages_cents: 4500000,
      projected_remaining_rsu_cents: 0,
      projected_income_cents: 45000000,
      remaining_paychecks: 3,
      has_w2: false,
      income_share_pct: '100.00',
      total: {
        jurisdiction: 'total',
        label: 'Total',
        withheld_ytd_cents: 13500000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 13500000,
        projected_remaining_withholding_cents: 1200000,
        projected_tax_payments_cents: 14700000,
        projected_tax_liability_cents: 15000000,
        projected_balance_due_cents: 300000,
      },
      federal: {
        jurisdiction: 'federal',
        label: 'Federal',
        withheld_ytd_cents: 10000000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 10000000,
        projected_remaining_withholding_cents: 900000,
        projected_tax_payments_cents: 10900000,
        projected_tax_liability_cents: 11000000,
        projected_balance_due_cents: 100000,
      },
      states: {
        CA: {
          jurisdiction: 'CA',
          label: 'California',
          withheld_ytd_cents: 3500000,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 3500000,
          projected_remaining_withholding_cents: 300000,
          projected_tax_payments_cents: 3800000,
          projected_tax_liability_cents: 4000000,
          projected_balance_due_cents: 200000,
        },
      },
    },
    user: {
      scope: 'user',
      display_name: 'Primary',
      wages_ytd_cents: 28000000,
      rsu_vested_cents: 5000000,
      investment_income_ytd_cents: 0,
      earned_ytd_cents: 28000000,
      projected_remaining_wages_cents: 2000000,
      projected_remaining_rsu_cents: 0,
      projected_income_cents: 30000000,
      remaining_paychecks: 2,
      has_w2: false,
      income_share_pct: '67.42',
      total: {
        jurisdiction: 'total',
        label: 'Total',
        withheld_ytd_cents: 9500000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 9500000,
        projected_remaining_withholding_cents: 800000,
        projected_tax_payments_cents: 10300000,
        projected_tax_liability_cents: 10113000,
        projected_balance_due_cents: -187000,
      },
      federal: {
        jurisdiction: 'federal',
        label: 'Federal',
        withheld_ytd_cents: 7000000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 7000000,
        projected_remaining_withholding_cents: 600000,
        projected_tax_payments_cents: 7600000,
        projected_tax_liability_cents: 7416200,
        projected_balance_due_cents: -183800,
      },
      states: {
        CA: {
          jurisdiction: 'CA',
          label: 'California',
          withheld_ytd_cents: 2500000,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 2500000,
          projected_remaining_withholding_cents: 200000,
          projected_tax_payments_cents: 2700000,
          projected_tax_liability_cents: 2696800,
          projected_balance_due_cents: -3200,
        },
      },
    },
    spouse: {
      scope: 'spouse',
      display_name: 'Spouse',
      wages_ytd_cents: 12000000,
      rsu_vested_cents: 0,
      investment_income_ytd_cents: 0,
      earned_ytd_cents: 12000000,
      projected_remaining_wages_cents: 2500000,
      projected_remaining_rsu_cents: 0,
      projected_income_cents: 14500000,
      remaining_paychecks: 1,
      has_w2: false,
      income_share_pct: '32.58',
      total: {
        jurisdiction: 'total',
        label: 'Total',
        withheld_ytd_cents: 4000000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 4000000,
        projected_remaining_withholding_cents: 400000,
        projected_tax_payments_cents: 4400000,
        projected_tax_liability_cents: 4887000,
        projected_balance_due_cents: 487000,
      },
      federal: {
        jurisdiction: 'federal',
        label: 'Federal',
        withheld_ytd_cents: 3000000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 3000000,
        projected_remaining_withholding_cents: 300000,
        projected_tax_payments_cents: 3300000,
        projected_tax_liability_cents: 3583800,
        projected_balance_due_cents: 283800,
      },
      states: {
        CA: {
          jurisdiction: 'CA',
          label: 'California',
          withheld_ytd_cents: 1000000,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 1000000,
          projected_remaining_withholding_cents: 100000,
          projected_tax_payments_cents: 1100000,
          projected_tax_liability_cents: 1303200,
          projected_balance_due_cents: 203200,
        },
      },
    },
  } as unknown as Parameters<typeof resolveEarnerOverpaymentSummary>[0];

  const summary = resolveEarnerOverpaymentSummary(earnerBreakdown)!;
  assert.deepEqual(summary.overpaid_earners, ['user']);
  assert.deepEqual(summary.underpaid_earners, ['spouse']);
  assert.equal(summary.cross_earner_offset_cents, 187000);
  assert.equal(summary.household_status, 'underpaid');
  assert.equal(summary.household_net_balance_due_cents, 300000);
  assert.equal(summary.earners[0]!.overpaid_cents, 187000);
  assert.equal(summary.earners[1]!.underpaid_cents, 487000);
  assert.equal(summary.earners[0]!.federal.income_share_pct, undefined);
});

test('resolveEarnerOverpaymentSummary preserves per-jurisdiction income_share_pct and handles settled zero-income non-resident states', () => {
  const earnerBreakdown = {
    as_of_date: '2026-11-30',
    active_states: ['CA', 'NY'],
    joint_investment_income_cents: 0,
    joint_direct_payments_cents: 0,
    both: {
      scope: 'both',
      display_name: 'Both (Household)',
      wages_ytd_cents: 40000000,
      rsu_vested_cents: 5000000,
      investment_income_ytd_cents: 0,
      earned_ytd_cents: 40000000,
      projected_remaining_wages_cents: 0,
      projected_remaining_rsu_cents: 0,
      projected_income_cents: 40000000,
      remaining_paychecks: 0,
      has_w2: true,
      income_share_pct: '100.00',
      total: {
        jurisdiction: 'total',
        label: 'Total',
        withheld_ytd_cents: 14000000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 14000000,
        projected_remaining_withholding_cents: 0,
        projected_tax_payments_cents: 14000000,
        projected_tax_liability_cents: 14000000,
        projected_balance_due_cents: 0,
        income_share_pct: '100.00',
      },
      federal: {
        jurisdiction: 'federal',
        label: 'Federal',
        withheld_ytd_cents: 10000000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 10000000,
        projected_remaining_withholding_cents: 0,
        projected_tax_payments_cents: 10000000,
        projected_tax_liability_cents: 10000000,
        projected_balance_due_cents: 0,
        income_share_pct: '100.00',
      },
      states: {
        CA: {
          jurisdiction: 'CA',
          label: 'California',
          withheld_ytd_cents: 3500000,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 3500000,
          projected_remaining_withholding_cents: 0,
          projected_tax_payments_cents: 3500000,
          projected_tax_liability_cents: 3500000,
          projected_balance_due_cents: 0,
          income_share_pct: '100.00',
        },
        NY: {
          jurisdiction: 'NY',
          label: 'New York',
          withheld_ytd_cents: 500000,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 500000,
          projected_remaining_withholding_cents: 0,
          projected_tax_payments_cents: 500000,
          projected_tax_liability_cents: 500000,
          projected_balance_due_cents: 0,
          income_share_pct: '100.00',
        },
      },
    },
    user: {
      scope: 'user',
      display_name: 'Primary',
      wages_ytd_cents: 30000000,
      rsu_vested_cents: 5000000,
      investment_income_ytd_cents: 0,
      earned_ytd_cents: 30000000,
      projected_remaining_wages_cents: 0,
      projected_remaining_rsu_cents: 0,
      projected_income_cents: 30000000,
      remaining_paychecks: 0,
      has_w2: true,
      income_share_pct: '75.00',
      total: {
        jurisdiction: 'total',
        label: 'Total',
        withheld_ytd_cents: 10625000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 10625000,
        projected_remaining_withholding_cents: 0,
        projected_tax_payments_cents: 10625000,
        projected_tax_liability_cents: 10625000,
        projected_balance_due_cents: 0,
        income_share_pct: '75.00',
      },
      federal: {
        jurisdiction: 'federal',
        label: 'Federal',
        withheld_ytd_cents: 7500000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 7500000,
        projected_remaining_withholding_cents: 0,
        projected_tax_payments_cents: 7500000,
        projected_tax_liability_cents: 7500000,
        projected_balance_due_cents: 0,
        income_share_pct: '75.00',
      },
      states: {
        CA: {
          jurisdiction: 'CA',
          label: 'California',
          withheld_ytd_cents: 2625000,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 2625000,
          projected_remaining_withholding_cents: 0,
          projected_tax_payments_cents: 2625000,
          projected_tax_liability_cents: 2625000,
          projected_balance_due_cents: 0,
          income_share_pct: '75.00',
        },
        NY: {
          jurisdiction: 'NY',
          label: 'New York',
          withheld_ytd_cents: 500000,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 500000,
          projected_remaining_withholding_cents: 0,
          projected_tax_payments_cents: 500000,
          projected_tax_liability_cents: 500000,
          projected_balance_due_cents: 0,
          income_share_pct: '100.00',
        },
      },
    },
    spouse: {
      scope: 'spouse',
      display_name: 'Spouse',
      wages_ytd_cents: 10000000,
      rsu_vested_cents: 0,
      investment_income_ytd_cents: 0,
      earned_ytd_cents: 10000000,
      projected_remaining_wages_cents: 0,
      projected_remaining_rsu_cents: 0,
      projected_income_cents: 10000000,
      remaining_paychecks: 0,
      has_w2: true,
      income_share_pct: '25.00',
      total: {
        jurisdiction: 'total',
        label: 'Total',
        withheld_ytd_cents: 3375000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 3375000,
        projected_remaining_withholding_cents: 0,
        projected_tax_payments_cents: 3375000,
        projected_tax_liability_cents: 3375000,
        projected_balance_due_cents: 0,
        income_share_pct: '25.00',
      },
      federal: {
        jurisdiction: 'federal',
        label: 'Federal',
        withheld_ytd_cents: 2500000,
        direct_payments_cents: 0,
        taxes_paid_ytd_cents: 2500000,
        projected_remaining_withholding_cents: 0,
        projected_tax_payments_cents: 2500000,
        projected_tax_liability_cents: 2500000,
        projected_balance_due_cents: 0,
        income_share_pct: '25.00',
      },
      states: {
        CA: {
          jurisdiction: 'CA',
          label: 'California',
          withheld_ytd_cents: 875000,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 875000,
          projected_remaining_withholding_cents: 0,
          projected_tax_payments_cents: 875000,
          projected_tax_liability_cents: 875000,
          projected_balance_due_cents: 0,
          income_share_pct: '25.00',
        },
        NY: {
          jurisdiction: 'NY',
          label: 'New York',
          withheld_ytd_cents: 0,
          direct_payments_cents: 0,
          taxes_paid_ytd_cents: 0,
          projected_remaining_withholding_cents: 0,
          projected_tax_payments_cents: 0,
          projected_tax_liability_cents: 0,
          projected_balance_due_cents: 0,
          income_share_pct: '0.00',
        },
      },
    },
  } as unknown as Parameters<typeof resolveEarnerOverpaymentSummary>[0];

  const summary = resolveEarnerOverpaymentSummary(earnerBreakdown)!;
  const userStanding = summary.earners.find((e) => e.scope === 'user')!;
  const spouseStanding = summary.earners.find((e) => e.scope === 'spouse')!;
  assert.equal(userStanding.federal.income_share_pct, '75.00');
  assert.equal(userStanding.states.NY!.income_share_pct, '100.00');
  assert.equal(spouseStanding.federal.income_share_pct, '25.00');
  assert.equal(spouseStanding.states.NY!.income_share_pct, '0.00');
  assert.equal(spouseStanding.states.NY!.status, 'settled');
  assert.equal(spouseStanding.states.NY!.underpaid_cents, 0);
});

test('buildAnnualPenaltyOverview aggregates potential underpayment penalty across active jurisdictions', () => {
  assert.equal(buildAnnualPenaltyOverview(null), null);

  const quarterly = {
    tax_year: 2026,
    as_of_date: '2026-11-30',
    active_states: ['CA'],
    jurisdictions: {
      federal: {
        jurisdiction: 'federal',
        state_code: null,
        state_name: 'Federal',
        safe_harbor: { annual_remaining_shortfall_cents: 425000, quarters: [] },
        penalty_estimate: {
          annual_rate: '0.07',
          filing_due_date: '2027-04-15',
          de_minimis_threshold_cents: 100000,
          is_exempt: false,
          exempt_reason: null,
          safe_harbor_met: false,
          remaining_shortfall_cents: 425000,
          penalty_saved_by_paying_dues_cents: 7336,
          penalty_accrued_to_date_cents: 4679,
          penalty_if_unpaid_until_filing_cents: 12015,
          already_avoided_by_payments_cents: 18500,
        },
      },
      california: {
        jurisdiction: 'california',
        state_code: 'CA',
        state_name: 'California',
        safe_harbor: { annual_remaining_shortfall_cents: 0, quarters: [] },
        penalty_estimate: {
          annual_rate: '0.07',
          filing_due_date: '2027-04-15',
          de_minimis_threshold_cents: 50000,
          is_exempt: true,
          exempt_reason: 'Below $500 de minimis',
          safe_harbor_met: true,
          remaining_shortfall_cents: 0,
          penalty_saved_by_paying_dues_cents: 0,
          penalty_accrued_to_date_cents: 0,
          penalty_if_unpaid_until_filing_cents: 0,
          already_avoided_by_payments_cents: 0,
        },
      },
    },
    penalty_summary: {
      basis: 'safe_harbor',
      filing_due_date: '2027-04-15',
      total_remaining_shortfall_cents: 425000,
      jurisdictions_at_risk: ['federal'],
      total_penalty_saved_cents: 7336,
      total_penalty_accrued_cents: 4679,
      total_penalty_if_unpaid_cents: 12015,
      total_already_avoided_cents: 18500,
    },
  } as unknown as Parameters<typeof buildAnnualPenaltyOverview>[0];

  const overview = buildAnnualPenaltyOverview(quarterly)!;
  assert.equal(overview.hasPenaltyRisk, true);
  assert.equal(overview.isTaxYearStillOpen, true);
  assert.equal(overview.totalPotentialPenaltyCents, 12015);
  assert.equal(overview.totalAccruedCents, 4679);
  assert.equal(overview.totalAvoidableCents, 7336);
  assert.equal(overview.totalRemainingShortfallCents, 425000);
  assert.equal(overview.rows.length, 2);
  assert.equal(overview.rows[0]!.label, 'Federal');
  assert.equal(overview.rows[0]!.potentialPenaltyCents, 12015);
  assert.equal(overview.rows[1]!.label, 'California');
  assert.equal(overview.rows[1]!.isExempt, true);
});

function makeGuidedSummaryFixture(overrides?: {
  nyDirectPaid?: number;
  fedWithheld?: number;
  q2Mode?: boolean;
  scheduleAi?: boolean;
  omitOptionalFields?: boolean;
}) {
  const nyDirect = overrides?.nyDirectPaid ?? 0;
  const fedWithheld = overrides?.fedWithheld ?? 8820000;
  const q2Mode = Boolean(overrides?.q2Mode);
  const scheduleAi = Boolean(overrides?.scheduleAi);

  const annual = {
    tax_year: 2026,
    filing_status: 'mfj',
    active_states: ['CA', 'NY'],
    resident_state: 'CA',
    federal: {
      agi_cents: 45000000,
      total_tax_cents: 9240000,
      withheld_cents: fedWithheld,
      excess_oasdi_credit_cents: 0,
      balance_due_cents: 9240000 - fedWithheld,
    },
    california: {
      state_code: 'CA',
      state_name: 'California',
      role: 'resident',
      has_income_tax: true,
      needs_configuration: false,
      agi_cents: 45420000,
      total_tax_cents: 3410000,
      withheld_cents: 3290000,
      balance_due_cents: 120000,
    },
    new_york: {
      state_code: 'NY',
      state_name: 'New York',
      role: 'non_resident',
      has_income_tax: true,
      needs_configuration: false,
      agi_cents: 45000000,
      ny_sourced_wages_cents: 1500000,
      total_tax_cents: 99828,
      withheld_cents: 10000,
      balance_due_cents: 89828,
    },
    states: {},
    payroll: { excess_oasdi_withheld_cents: 0 },
    combined: {
      total_income_tax_cents: 9240000 + 3410000 + 99828,
      total_withheld_cents: fedWithheld + 3290000 + 10000,
      total_balance_due_cents: 9240000 - fedWithheld + 120000 + 89828,
    },
  };
  (annual.states as Record<string, unknown>).CA = annual.california;
  (annual.states as Record<string, unknown>).NY = annual.new_york;

  const projectedAnnual = structuredClone(annual);
  projectedAnnual.new_york.total_tax_cents = 99983;
  projectedAnnual.new_york.balance_due_cents = 89983;
  (projectedAnnual.states as Record<string, unknown>).NY = projectedAnnual.new_york;
  projectedAnnual.combined.total_income_tax_cents += 155;
  projectedAnnual.combined.total_balance_due_cents += 155;

  const nyShTarget = 89845;
  const nyAnnualShortfall = Math.max(0, nyShTarget - 10000 - nyDirect);
  const nyCatchup = q2Mode ? Math.round(nyAnnualShortfall / 2) : nyAnnualShortfall;
  const nyNextQ = q2Mode ? 2 : 4;
  const nyDueDate = q2Mode ? '2026-06-15' : '2027-01-15';

  const quarterly = {
    tax_year: 2026,
    as_of_date: q2Mode ? '2026-06-01' : '2026-12-28',
    prior_year_missing: false,
    ca_high_income_rule_applied: false,
    schedule_ai_enabled: scheduleAi,
    active_states: ['CA', 'NY'],
    jurisdictions: {
      federal: {
        jurisdiction: 'federal',
        state_code: null,
        state_name: 'Federal',
        current_total_tax_cents: 9240000,
        prior_total_tax_cents: 8000000,
        withheld_cents: fedWithheld,
        direct_payments_total_cents: 0,
        quarterly_weights: ['0.25', '0.25', '0.25', '0.25'],
        safe_harbor: {
          annual_target_cents: 8800000,
          rule_used: '110pct_prior',
          annual_remaining_shortfall_cents: 0,
          next_unpaid_quarter: nyNextQ,
          cumulative_catchup_cents: 0,
          remaining_quarters: q2Mode ? [2, 3, 4] : [4],
          even_remaining_split_cents: 0,
          quarters: [
            {
              quarter: 1,
              due_date: '2026-04-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
            {
              quarter: 2,
              due_date: '2026-06-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
            {
              quarter: 3,
              due_date: '2026-09-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
            {
              quarter: 4,
              due_date: '2027-01-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
          ],
        },
        projected_actual: {
          annual_target_cents: 9240000,
          rule_used: '100pct_current',
          quarters: [],
        },
        schedule_ai: null,
        penalty_estimate: {
          annual_rate: '0.07',
          filing_due_date: '2027-04-15',
          de_minimis_threshold_cents: 100000,
          is_exempt: false,
          exempt_reason: null,
          safe_harbor_met: true,
          remaining_shortfall_cents: 0,
          penalty_saved_by_paying_dues_cents: 0,
          penalty_accrued_to_date_cents: 0,
          penalty_if_unpaid_until_filing_cents: 0,
          already_avoided_by_payments_cents: 0,
        },
      },
      california: {
        jurisdiction: 'california',
        state_code: 'CA',
        state_name: 'California',
        current_total_tax_cents: 3410000,
        prior_total_tax_cents: 2954545,
        withheld_cents: 3290000,
        direct_payments_total_cents: 0,
        quarterly_weights: ['0.30', '0.40', '0.00', '0.30'],
        safe_harbor: {
          annual_target_cents: 3250000,
          rule_used: '110pct_prior',
          annual_remaining_shortfall_cents: 0,
          next_unpaid_quarter: nyNextQ,
          cumulative_catchup_cents: 0,
          remaining_quarters: q2Mode ? [2, 3, 4] : [4],
          even_remaining_split_cents: 0,
          quarters: [
            {
              quarter: 1,
              due_date: '2026-04-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
            {
              quarter: 2,
              due_date: '2026-06-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
            {
              quarter: 3,
              due_date: '2026-09-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
            {
              quarter: 4,
              due_date: '2027-01-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
          ],
        },
        projected_actual: {
          annual_target_cents: 3410000,
          rule_used: '100pct_current',
          quarters: [],
        },
        schedule_ai: null,
        penalty_estimate: {
          annual_rate: '0.07',
          filing_due_date: '2027-04-15',
          de_minimis_threshold_cents: 50000,
          is_exempt: false,
          exempt_reason: null,
          safe_harbor_met: true,
          remaining_shortfall_cents: 0,
          penalty_saved_by_paying_dues_cents: 0,
          penalty_accrued_to_date_cents: 0,
          penalty_if_unpaid_until_filing_cents: 0,
          already_avoided_by_payments_cents: 0,
        },
      },
      new_york: {
        jurisdiction: 'new_york',
        state_code: 'NY',
        state_name: 'New York',
        current_total_tax_cents: 99828,
        prior_total_tax_cents: null,
        withheld_cents: 10000,
        direct_payments_total_cents: nyDirect,
        quarterly_weights: ['0.25', '0.25', '0.25', '0.25'],
        safe_harbor: {
          annual_target_cents: nyShTarget,
          rule_used: '90pct_current',
          annual_remaining_shortfall_cents: nyAnnualShortfall,
          next_unpaid_quarter: nyNextQ,
          cumulative_catchup_cents: nyCatchup,
          remaining_quarters: q2Mode ? [2, 3, 4] : [4],
          even_remaining_split_cents: nyCatchup,
          quarters: [
            {
              quarter: 1,
              due_date: '2026-04-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
            {
              quarter: 2,
              due_date: '2026-06-15',
              cumulative_shortfall_cents: q2Mode ? nyCatchup : 0,
              status: q2Mode && nyCatchup > 0 ? 'upcoming' : 'covered',
            },
            {
              quarter: 3,
              due_date: '2026-09-15',
              cumulative_shortfall_cents: 0,
              status: 'covered',
            },
            {
              quarter: 4,
              due_date: nyDueDate,
              cumulative_shortfall_cents: nyAnnualShortfall,
              status: nyAnnualShortfall > 0 ? 'upcoming' : 'covered',
            },
          ],
        },
        projected_actual: { annual_target_cents: 99828, rule_used: '100pct_current', quarters: [] },
        schedule_ai: scheduleAi
          ? {
              has_dated_events: true,
              quarters: [
                { quarter: 1, effective_cumulative_cents: 10000, cumulative_shortfall_cents: 0 },
                { quarter: 2, effective_cumulative_cents: 20000, cumulative_shortfall_cents: 0 },
                { quarter: 3, effective_cumulative_cents: 30000, cumulative_shortfall_cents: 0 },
                { quarter: 4, effective_cumulative_cents: 50000, cumulative_shortfall_cents: 0 },
              ],
            }
          : null,
        penalty_estimate: {
          annual_rate: '0.075',
          filing_due_date: '2027-04-15',
          de_minimis_threshold_cents: 30000,
          is_exempt: false,
          exempt_reason: null,
          safe_harbor_met: scheduleAi ? true : nyAnnualShortfall === 0,
          remaining_shortfall_cents: scheduleAi ? 0 : nyAnnualShortfall,
          penalty_saved_by_paying_dues_cents: scheduleAi || nyAnnualShortfall === 0 ? 0 : 1500,
          penalty_accrued_to_date_cents: scheduleAi || nyAnnualShortfall === 0 ? 0 : 600,
          penalty_if_unpaid_until_filing_cents: scheduleAi || nyAnnualShortfall === 0 ? 0 : 2100,
          already_avoided_by_payments_cents: 0,
        },
      },
    },
    states: {},
    penalty_summary: {
      basis: scheduleAi ? 'schedule_ai' : 'safe_harbor',
      filing_due_date: '2027-04-15',
      total_remaining_shortfall_cents: scheduleAi ? 0 : nyAnnualShortfall,
      jurisdictions_at_risk: scheduleAi || nyAnnualShortfall === 0 ? [] : ['new_york'],
      total_penalty_saved_cents: scheduleAi || nyAnnualShortfall === 0 ? 0 : 1500,
      total_penalty_accrued_cents: scheduleAi || nyAnnualShortfall === 0 ? 0 : 600,
      total_penalty_if_unpaid_cents: scheduleAi || nyAnnualShortfall === 0 ? 0 : 2100,
      total_already_avoided_cents: 0,
    },
  };

  const projectedQuarterly = structuredClone(quarterly);
  projectedQuarterly.schedule_ai_enabled = false;
  projectedQuarterly.jurisdictions.new_york.current_total_tax_cents = 99983;
  projectedQuarterly.jurisdictions.new_york.safe_harbor.annual_target_cents = 89985;
  const projNyShortfall = Math.max(0, 89985 - 10000 - nyDirect);
  projectedQuarterly.jurisdictions.new_york.safe_harbor.annual_remaining_shortfall_cents =
    projNyShortfall;
  projectedQuarterly.jurisdictions.new_york.safe_harbor.cumulative_catchup_cents = projNyShortfall;
  projectedQuarterly.jurisdictions.new_york.penalty_estimate.remaining_shortfall_cents =
    projNyShortfall;
  projectedQuarterly.jurisdictions.new_york.penalty_estimate.safe_harbor_met =
    projNyShortfall === 0;

  const earnerBreakdown = {
    as_of_date: quarterly.as_of_date,
    active_states: ['CA', 'NY'],
    joint_investment_income_cents: 0,
    joint_direct_payments_cents: nyDirect,
    both: { remaining_paychecks: 1, has_w2: false },
    user: { remaining_paychecks: 1, has_w2: false },
    spouse: { remaining_paychecks: 0, has_w2: false },
  };
  const currentEarnerBreakdown = {
    ...structuredClone(earnerBreakdown),
    both: { remaining_paychecks: 0, has_w2: false },
    user: { remaining_paychecks: 0, has_w2: false },
  };

  const base: Record<string, unknown> = {
    tax_year: 2026,
    annual,
    quarterly,
    rsu_projection: { projected_gross_cents: 0 },
    earner_breakdown: earnerBreakdown,
    estimated_payments:
      nyDirect > 0
        ? [{ id: 1, jurisdiction: 'new_york', amount_cents: nyDirect, payment_date: '2026-09-15' }]
        : [],
  };

  if (!overrides?.omitOptionalFields) {
    base.projected_annual = projectedAnnual;
    base.projected_quarterly = projectedQuarterly;
    base.current_earner_breakdown = currentEarnerBreakdown;
  }

  return base as unknown as Parameters<typeof buildGuidedOverviewModel>[0];
}

test('formatPlainBalance and formatPlainSafeHarborRule return beginner-friendly copy', () => {
  assert.deepEqual(formatPlainBalance(89828), {
    label: 'You owe',
    amountText: '$898.28',
    tone: 'warning',
  });
  assert.deepEqual(formatPlainBalance(-500000), {
    label: 'Expected refund',
    amountText: '$5,000.00',
    tone: 'success',
  });
  assert.deepEqual(formatPlainBalance(0), {
    label: 'All paid',
    amountText: '$0.00',
    tone: 'success',
  });
  assert.equal(formatPlainSafeHarborRule('110pct_prior'), '110% of last year’s tax');
  assert.equal(formatPlainSafeHarborRule('90pct_current'), '90% of this year’s tax');
});

test('buildGuidedOverviewModel defaults to current basis ($898.28 NY) and switches cleanly to projected ($899.83 NY) while subtracting direct payments', () => {
  const summary = makeGuidedSummaryFixture({ nyDirectPaid: 50000 });

  const current = buildGuidedOverviewModel(summary, 'current');
  assert.equal(current.basis, 'current');
  assert.equal(current.hasYearEndEstimate, true);
  assert.equal(current.remainingPaychecks, 1);
  assert.equal(current.nyProjectedDeltaCents, 155);

  const nyCur = current.agencies.find((a) => a.key === 'new_york')!;
  assert.equal(nyCur.totalTaxCents, 99828);
  assert.equal(nyCur.withheldCents, 10000);
  assert.equal(nyCur.directPaidCents, 50000);
  assert.equal(nyCur.alreadyPaidCents, 60000);
  assert.equal(nyCur.netDueCents, 39828); // $898.28 - $500.00 direct = $398.28
  assert.equal(nyCur.safeHarborCutoffPct, 90);
  assert.equal(nyCur.step1PayNowCents, 29845); // $898.45 - $600.00
  assert.equal(nyCur.step2AprilDueCents, 9983); // $398.28 - $298.45
  assert.equal(current.actionPlan.step1DeadlineLabel, 'Jan 15, 2027');
  assert.equal(current.actionPlan.step1SingleAgency?.key, 'new_york');

  const projected = buildGuidedOverviewModel(summary, 'projected');
  const nyProj = projected.agencies.find((a) => a.key === 'new_york')!;
  assert.equal(nyProj.totalTaxCents, 99983);
  assert.equal(nyProj.netDueCents, 39983); // $899.83 - $500.00 direct = $399.83
  assert.equal(nyProj.step1PayNowCents, 29985);
});

test('buildGuidedOverviewModel uses next-deadline catch-up in Q2 and tracks later quarterly Safe Harbor separately', () => {
  const summary = makeGuidedSummaryFixture({ q2Mode: true });
  const model = buildGuidedOverviewModel(summary, 'current');
  const ny = model.agencies.find((a) => a.key === 'new_york')!;

  assert.equal(ny.annualSafeHarborShortfallCents, 79845);
  assert.equal(ny.step1PayNowCents, 39923); // Q2 catch-up only, not full-year
  assert.equal(ny.laterQuartersSafeHarborCents, 79845 - 39923);
  assert.equal(ny.nextActionQuarter, 2);
  assert.equal(model.actionPlan.step1DeadlineLabel, 'Jun 15, 2026');
  assert.equal(model.actionPlan.laterQuartersSafeHarborCents, 79845 - 39923);
});

test('buildGuidedOverviewModel keeps mixed agency refunds separate from state cash due in Verdict and Step 2', () => {
  // Federal overpaid by $5,000 (refund), CA owes $1,200, NY owes $898.28 with $798.45 Step 1
  const summary = makeGuidedSummaryFixture({ fedWithheld: 9740000 });
  const model = buildGuidedOverviewModel(summary, 'current');

  assert.equal(model.actionPlan.totalExpectedRefundsCents, 500000);
  assert.equal(model.actionPlan.totalOwedToAgenciesCents, 120000 + 89828);
  assert.equal(model.actionPlan.step1PayNowCents, 79845);
  // Step 2 must still show $1,200 (CA) + $99.83 (NY) = $1,299.83 cash due — NEVER zeroed out by Fed refund!
  assert.equal(model.actionPlan.step2CashDueCents, 120000 + 9983);
  assert.equal(model.actionPlan.refundAgencyItems.length, 1);
  assert.equal(model.actionPlan.refundAgencyItems[0]!.key, 'federal');
  assert.ok(model.actionPlan.verdictText.includes('You owe'));
  assert.ok(model.actionPlan.verdictText.includes('refund'));
});

test('buildGuidedOverviewModel aligns cutoff tick with Schedule AI on current basis and flags Schedule AI note on projected basis', () => {
  const summary = makeGuidedSummaryFixture({ scheduleAi: true });

  const current = buildGuidedOverviewModel(summary, 'current', { scheduleAi: true });
  const nyCur = current.agencies.find((a) => a.key === 'new_york')!;
  // Schedule AI Q4 effective cumulative is 50000 out of 99828 -> 50%
  assert.equal(nyCur.safeHarborTargetCents, 50000);
  assert.equal(nyCur.safeHarborCutoffPct, 50);
  assert.equal(nyCur.isPenaltyRisk, false);
  assert.equal(current.scheduleAiProjectedNote, false);

  const projected = buildGuidedOverviewModel(summary, 'projected', { scheduleAi: true });
  assert.equal(projected.scheduleAiProjectedNote, true);
});

test('buildGuidedOverviewModel falls back gracefully when optional projected/current fields are omitted', () => {
  const summary = makeGuidedSummaryFixture({ omitOptionalFields: true });
  const model = buildGuidedOverviewModel(summary, 'current');
  assert.equal(model.activeAnnual.new_york!.total_tax_cents, 99828);
  assert.ok(model.activeEarnerBreakdown);
  assert.equal(model.nyProjectedDeltaCents, 0);
});
