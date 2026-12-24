import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EstimatedPaymentRecord, PriorYearReturnRecord } from '@w2fu/shared';
import { computeAnnualTaxes, computeQuarterlyPlan, createTaxInput } from '../src/tax-engine.js';
import { getDefaultTaxConfig } from '../src/tax-tables.js';

function makePriorYear(partial: Partial<PriorYearReturnRecord>): PriorYearReturnRecord {
  return {
    tax_year: 2025,
    filing_status: 'mfj',
    fed_agi_cents: 20000000,
    fed_total_tax_cents: 0,
    ca_agi_cents: 20000000,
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

function makePayment(
  partial: Pick<EstimatedPaymentRecord, 'jurisdiction' | 'payment_date' | 'amount_cents'>,
): EstimatedPaymentRecord {
  return {
    id: 1,
    tax_year: 2026,
    jurisdiction: partial.jurisdiction,
    payment_date: partial.payment_date,
    amount_cents: partial.amount_cents,
    quarter: null,
    notes: null,
    created_at: '2026-01-01T00:00:00Z',
  };
}

describe('QuarterlyPenaltySavingsTests', () => {
  it('calculates exact upcoming Q1-Q4 federal penalty savings at 7% annual rate', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 30000000,
        active_states: [],
      }),
      cfg,
    );
    // 110% of $36,363.64 -> safe harbor target = $40,000 ($10,000/qtr)
    const priorYear = makePriorYear({
      fed_agi_cents: 20000000,
      fed_total_tax_cents: 3636364,
    });
    const plan = computeQuarterlyPlan(annual, priorYear, [], cfg, {
      asOfDate: '2026-03-01',
    });

    const fed = plan.jurisdictions.federal!;
    assert.equal(fed.safe_harbor.annual_target_cents, 4000000);
    const est = fed.penalty_estimate!;
    assert.equal(est.is_exempt, false);
    assert.equal(est.annual_rate, '0.07');
    assert.equal(est.filing_due_date, '2027-04-15');
    assert.equal(est.penalty_accrued_to_date_cents, 0);

    const [q1, q2, q3, q4] = fed.safe_harbor.quarters;
    // Q1: 365 days -> $10,000 * 0.07 * 365 / 365 = $700.00 (70000 cents)
    assert.equal(q1!.penalty_days_saved, 365);
    assert.equal(q1!.penalty_saved_cents, 70000);
    // Q2: Jun 15 2026 -> Apr 15 2027 = 304 days -> $10,000 * 0.07 * 304 / 365 = $583.01 (58301 cents)
    assert.equal(q2!.penalty_days_saved, 304);
    assert.equal(q2!.penalty_saved_cents, 58301);
    // Q3: Sep 15 2026 -> Apr 15 2027 = 212 days -> $10,000 * 0.07 * 212 / 365 = $406.58 (40658 cents)
    assert.equal(q3!.penalty_days_saved, 212);
    assert.equal(q3!.penalty_saved_cents, 40658);
    // Q4: Jan 15 2027 -> Apr 15 2027 = 90 days -> $10,000 * 0.07 * 90 / 365 = $172.60 (17260 cents)
    assert.equal(q4!.penalty_days_saved, 90);
    assert.equal(q4!.penalty_saved_cents, 17260);

    const expectedTotal = 70000 + 58301 + 40658 + 17260;
    assert.equal(est.penalty_saved_by_paying_dues_cents, expectedTotal);
    assert.equal(est.penalty_if_unpaid_until_filing_cents, expectedTotal);
    assert.equal(plan.penalty_summary!.basis, 'safe_harbor');
    assert.equal(plan.penalty_summary!.total_penalty_saved_cents, expectedTotal);
  });

  it('splits past-due shortfall into accrued-to-date penalty and penalty saved by paying today', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 30000000,
        active_states: [],
      }),
      cfg,
    );
    const priorYear = makePriorYear({
      fed_agi_cents: 20000000,
      fed_total_tax_cents: 3636364, // $40k target -> $10k/qtr
    });
    // Pay Q1, Q3 on time; leave Q2 ($10k) unpaid as of 2026-12-22
    const payments = [
      makePayment({ jurisdiction: 'federal', payment_date: '2026-04-15', amount_cents: 1000000 }),
      makePayment({ jurisdiction: 'federal', payment_date: '2026-09-15', amount_cents: 1000000 }),
    ];
    const plan = computeQuarterlyPlan(annual, priorYear, payments, cfg, {
      asOfDate: '2026-12-22',
    });

    const fed = plan.jurisdictions.federal!;
    const [, q2, , q4] = fed.safe_harbor.quarters;
    // Q2 (Jun 15 -> Dec 22 = 190 days accrued; Dec 22 -> Apr 15 = 114 days saved; total = 304 days)
    assert.equal(q2!.penalty_days_saved, 114);
    assert.equal(q2!.penalty_accrued_cents, 36438);
    assert.equal(q2!.penalty_saved_cents, 21863);
    assert.equal(q2!.penalty_if_unpaid_cents, 36438 + 21863);

    // Q4 (Jan 15 -> Apr 15 = 90 days saved, 0 accrued)
    assert.equal(q4!.penalty_days_saved, 90);
    assert.equal(q4!.penalty_accrued_cents, 0);
    assert.equal(q4!.penalty_saved_cents, 17260);

    const est = fed.penalty_estimate!;
    assert.equal(est.penalty_accrued_to_date_cents, 36438);
    assert.equal(est.penalty_saved_by_paying_dues_cents, 21863 + 17260);
    assert.equal(
      est.penalty_if_unpaid_until_filing_cents,
      est.penalty_accrued_to_date_cents + est.penalty_saved_by_paying_dues_cents,
    );
    assert.ok(est.already_avoided_by_payments_cents > 0);
  });

  it('stops penalty accrual when a successive quarter backfills an earlier shortfall', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 30000000,
        active_states: [],
      }),
      cfg,
    );
    const priorYear = makePriorYear({
      fed_agi_cents: 20000000,
      fed_total_tax_cents: 3636364, // $40k target -> $10k/qtr
    });
    // Q1 short by $4k; Q2 overpays by $4k -> backfills Q1; Q3 & Q4 paid on time
    const payments = [
      makePayment({ jurisdiction: 'federal', payment_date: '2026-04-15', amount_cents: 600000 }),
      makePayment({ jurisdiction: 'federal', payment_date: '2026-06-15', amount_cents: 1400000 }),
      makePayment({ jurisdiction: 'federal', payment_date: '2026-09-15', amount_cents: 1000000 }),
      makePayment({ jurisdiction: 'federal', payment_date: '2027-01-15', amount_cents: 1000000 }),
    ];
    const plan = computeQuarterlyPlan(annual, priorYear, payments, cfg, {
      asOfDate: '2026-12-22',
    });

    const fed = plan.jurisdictions.federal!;
    const [q1] = fed.safe_harbor.quarters;
    assert.equal(q1!.status, 'backfilled');
    // Backfilled Q1 has $0 remaining due, so paying dues saves $0 more; only 61 late days (Apr 15 -> Jun 15) accrued
    // $4,000 * 0.07 * 61 / 365 = $46.79 (4679 cents)
    assert.equal(q1!.penalty_saved_cents, 0);
    assert.equal(q1!.penalty_accrued_cents, 4679);
    assert.equal(fed.penalty_estimate!.penalty_saved_by_paying_dues_cents, 0);
    assert.equal(fed.penalty_estimate!.penalty_accrued_to_date_cents, 4679);
    assert.ok(fed.penalty_estimate!.already_avoided_by_payments_cents > 0);
  });

  it('applies statutory de minimis exemptions ($1k Fed, $500 CA, $300 NY) and combines multi-state savings', () => {
    const cfg = getDefaultTaxConfig(2026);
    // Federal owed after withholding = $800 (< $1,000 -> exempt)
    // CA owed after withholding = $5,000 (>= $500 -> taxable at 7%)
    // NY owed after withholding = $2,000 (>= $300 -> taxable at 7.5%)
    const baseAnnual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 30000000,
        ny_sourced_wages_cents: 6000000,
        active_states: ['CA', 'NY'],
      }),
      cfg,
    );
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 30000000,
        ny_sourced_wages_cents: 6000000,
        fed_withheld_cents: baseAnnual.federal.total_tax_cents - 80000,
        ca_withheld_cents: baseAnnual.california!.total_tax_cents - 500000,
        ny_withheld_cents: baseAnnual.new_york!.total_tax_cents - 200000,
        active_states: ['CA', 'NY'],
      }),
      cfg,
    );
    const plan = computeQuarterlyPlan(annual, null, [], cfg, {
      asOfDate: '2026-03-01',
    });

    assert.equal(plan.jurisdictions.federal!.penalty_estimate!.is_exempt, true);
    assert.equal(
      plan.jurisdictions.federal!.penalty_estimate!.penalty_saved_by_paying_dues_cents,
      0,
    );

    const caEst = plan.jurisdictions.california!.penalty_estimate!;
    const nyEst = plan.jurisdictions.new_york!.penalty_estimate!;
    assert.equal(caEst.is_exempt, false);
    assert.equal(caEst.annual_rate, '0.07');
    assert.ok(caEst.penalty_saved_by_paying_dues_cents > 0);

    assert.equal(nyEst.is_exempt, false);
    assert.equal(nyEst.annual_rate, '0.075');
    assert.ok(nyEst.penalty_saved_by_paying_dues_cents > 0);

    assert.equal(
      plan.penalty_summary!.total_penalty_saved_cents,
      caEst.penalty_saved_by_paying_dues_cents + nyEst.penalty_saved_by_paying_dues_cents,
    );
  });

  it('uses Schedule AI basis for penalty summary when scheduleAi is enabled', () => {
    const cfg = getDefaultTaxConfig(2026);
    const datedEvents = [
      { event_date: '2026-03-15', category: 'wages', amount_cents: 5000000 },
      { event_date: '2026-05-15', category: 'wages', amount_cents: 3333333 },
      { event_date: '2026-08-15', category: 'wages', amount_cents: 5000000 },
      { event_date: '2026-11-15', category: 'wages', amount_cents: 6666667 },
      { event_date: '2026-11-15', category: 'rsu_income', amount_cents: 40000000 },
    ];
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 60000000,
        user_medicare_wages_cents: 60000000,
        active_states: [],
      }),
      cfg,
    );
    const planRegular = computeQuarterlyPlan(annual, null, [], cfg, {
      asOfDate: '2026-03-01',
      scheduleAi: false,
      datedEvents,
    });
    const planAi = computeQuarterlyPlan(annual, null, [], cfg, {
      asOfDate: '2026-03-01',
      scheduleAi: true,
      datedEvents,
    });

    assert.equal(planAi.penalty_summary!.basis, 'schedule_ai');
    // Because Q4 RSU spike shifts required installments later under Schedule AI, total penalty exposure is smaller
    assert.ok(
      planAi.penalty_summary!.total_penalty_saved_cents <
        planRegular.penalty_summary!.total_penalty_saved_cents,
    );
    assert.ok(planAi.jurisdictions.federal!.schedule_ai!.quarters[3]!.penalty_saved_cents! > 0);
  });

  it('reports remaining safe-harbor shortfall, safe_harbor_met, and jurisdictions_at_risk accurately', () => {
    const cfg = getDefaultTaxConfig(2026);
    const baseAnnual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 30_000_000,
        active_states: ['CA'],
      }),
      cfg,
    );
    // Federal fully meets 100% safe harbor via withholding; CA underwithholds by $6,000
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 30_000_000,
        fed_withheld_cents: baseAnnual.federal.total_tax_cents,
        ca_withheld_cents: Math.max(0, baseAnnual.california!.total_tax_cents - 600_000),
        active_states: ['CA'],
      }),
      cfg,
    );
    const plan = computeQuarterlyPlan(annual, null, [], cfg, {
      asOfDate: '2026-12-24',
    });

    const fedPen = plan.jurisdictions.federal!.penalty_estimate!;
    const caPen = plan.jurisdictions.california!.penalty_estimate!;
    assert.equal(fedPen.safe_harbor_met, true);
    assert.equal(fedPen.remaining_shortfall_cents, 0);

    assert.equal(caPen.safe_harbor_met, false);
    assert.ok((caPen.remaining_shortfall_cents ?? 0) > 0);
    assert.ok(caPen.penalty_if_unpaid_until_filing_cents > 0);

    assert.deepEqual(plan.penalty_summary!.jurisdictions_at_risk, ['california']);
    assert.equal(
      plan.penalty_summary!.total_remaining_shortfall_cents,
      caPen.remaining_shortfall_cents,
    );
  });
});
