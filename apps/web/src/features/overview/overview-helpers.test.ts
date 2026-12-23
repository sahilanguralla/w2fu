import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeCoveragePercent,
  countNeedsConfirmationItems,
  countQuarterlyActionItems,
  formatBalanceBadge,
  getDefaultPaymentDate,
  hasActiveScenarioOverrides,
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
