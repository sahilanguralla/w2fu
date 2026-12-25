import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAnnualPenaltyOverview,
  computeCoveragePercent,
  countNeedsConfirmationItems,
  countQuarterlyActionItems,
  formatBalanceBadge,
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
