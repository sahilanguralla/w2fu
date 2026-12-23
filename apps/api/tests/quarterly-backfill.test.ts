import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EstimatedPaymentRecord, PriorYearReturnRecord } from '@w2fu/shared';
import { computeAnnualTaxes, computeQuarterlyPlan, createTaxInput } from '../src/tax-engine.js';
import { getDefaultTaxConfig } from '../src/tax-tables.js';

function makePriorYear(partial: Partial<PriorYearReturnRecord>): PriorYearReturnRecord {
  return {
    tax_year: 2025,
    filing_status: 'mfj',
    fed_agi_cents: 10000000,
    fed_total_tax_cents: 4000000,
    ca_agi_cents: 10000000,
    ca_total_tax_cents: 2000000,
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
  id = 1,
): EstimatedPaymentRecord {
  return {
    id,
    tax_year: 2026,
    jurisdiction: partial.jurisdiction,
    payment_date: partial.payment_date,
    amount_cents: partial.amount_cents,
    quarter: null,
    notes: null,
    created_at: '2026-01-01T00:00:00Z',
  };
}

describe('QuarterlyShortfallBackfillTests', () => {
  it('full backfill: Q1 shortfall fully covered by Q2 excess direct payment', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 50000000,
        fed_withheld_cents: 2400000, // $6,000 per quarter
      }),
      cfg,
    );
    // 100% prior year safe harbor = $40,000 ($10,000 per quarter)
    const priorYear = makePriorYear({ fed_total_tax_cents: 4000000 });
    const directPayments = [
      // Q1: $0 direct -> $6k credit vs $10k req -> $4k shortfall
      // Q2: $8k direct -> $14k credit vs $10k req -> $4k excess backfills Q1
      makePayment({ jurisdiction: 'federal', payment_date: '2026-06-15', amount_cents: 800000 }, 1),
      makePayment({ jurisdiction: 'federal', payment_date: '2026-09-15', amount_cents: 400000 }, 2),
      makePayment({ jurisdiction: 'federal', payment_date: '2027-01-15', amount_cents: 400000 }, 3),
    ];

    const plan = computeQuarterlyPlan(annual, priorYear, directPayments, cfg, {
      asOfDate: '2026-07-01',
    });
    const fedSh = plan.jurisdictions.federal!.safe_harbor;
    const [q1, q2, q3, q4] = fedSh.quarters;

    assert.equal(fedSh.annual_target_cents, 4000000);
    assert.equal(fedSh.cumulative_catchup_cents, 0);

    assert.equal(q1!.raw_cumulative_shortfall_cents, 400000);
    assert.equal(q1!.cumulative_shortfall_cents, 0);
    assert.equal(q1!.backfilled_cents, 400000);
    assert.deepEqual(q1!.backfilled_by, [{ quarter: 2, amount_cents: 400000 }]);
    assert.equal(q1!.backfill_applied_to_prior_cents, 0);
    assert.equal(q1!.status, 'backfilled');

    assert.equal(q2!.raw_cumulative_shortfall_cents, 0);
    assert.equal(q2!.cumulative_shortfall_cents, 0);
    assert.equal(q2!.backfilled_cents, 0);
    assert.deepEqual(q2!.backfilled_by, []);
    assert.equal(q2!.backfill_applied_to_prior_cents, 400000);
    assert.equal(q2!.status, 'covered');

    assert.equal(q3!.status, 'covered');
    assert.equal(q3!.cumulative_shortfall_cents, 0);
    assert.equal(q3!.cumulative_catchup_cents, 0);
    assert.equal(q4!.status, 'covered');
    assert.equal(q4!.cumulative_shortfall_cents, 0);
  });

  it('partial backfill across multiple successive quarters with remaining surplus carried forward to Q4', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 50000000,
        fed_withheld_cents: 2400000, // $6,000 per quarter
      }),
      cfg,
    );
    const priorYear = makePriorYear({ fed_total_tax_cents: 4000000 }); // $10k/quarter
    const directPayments = [
      // Q1: short $4k ($6k vs $10k)
      // Q2: overpays $2.5k ($12.5k vs $10k) -> applies $2.5k to Q1
      makePayment({ jurisdiction: 'federal', payment_date: '2026-06-15', amount_cents: 650000 }, 1),
      // Q3: overpays $2k ($12k vs $10k) -> applies $1.5k to Q1, $0.5k carries forward to Q4
      makePayment({ jurisdiction: 'federal', payment_date: '2026-09-15', amount_cents: 600000 }, 2),
      // Q4: pays $3.5k direct + $6k WH = $9.5k + $0.5k carry-forward = $10k
      makePayment({ jurisdiction: 'federal', payment_date: '2027-01-15', amount_cents: 350000 }, 3),
    ];

    const plan = computeQuarterlyPlan(annual, priorYear, directPayments, cfg, {
      asOfDate: '2026-10-01',
    });
    const fedSh = plan.jurisdictions.federal!.safe_harbor;
    const [q1, q2, q3, q4] = fedSh.quarters;

    assert.equal(q1!.raw_cumulative_shortfall_cents, 400000);
    assert.equal(q1!.cumulative_shortfall_cents, 0);
    assert.equal(q1!.backfilled_cents, 400000);
    assert.deepEqual(q1!.backfilled_by, [
      { quarter: 2, amount_cents: 250000 },
      { quarter: 3, amount_cents: 150000 },
    ]);
    assert.equal(q1!.status, 'backfilled');

    assert.equal(q2!.raw_cumulative_shortfall_cents, 150000);
    assert.equal(q2!.cumulative_shortfall_cents, 0);
    assert.equal(q2!.backfilled_cents, 0);
    assert.deepEqual(q2!.backfilled_by, []);
    assert.equal(q2!.backfill_applied_to_prior_cents, 250000);
    assert.equal(q2!.status, 'backfilled');

    assert.equal(q3!.raw_cumulative_shortfall_cents, 0);
    assert.equal(q3!.cumulative_shortfall_cents, 0);
    assert.equal(q3!.backfilled_cents, 0);
    assert.equal(q3!.backfill_applied_to_prior_cents, 150000);
    assert.equal(q3!.status, 'covered');

    assert.equal(q4!.raw_cumulative_shortfall_cents, 0);
    assert.equal(q4!.cumulative_shortfall_cents, 0);
    assert.equal(q4!.backfilled_cents, 0);
    assert.equal(q4!.backfill_applied_to_prior_cents, 0);
    assert.equal(q4!.status, 'covered');
    assert.equal(fedSh.cumulative_catchup_cents, 0);
  });

  it('incomplete backfill leaves Q1 past_due_shortfall with partial backfilled_cents', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 50000000,
        fed_withheld_cents: 1600000, // $4,000 per quarter
      }),
      cfg,
    );
    const priorYear = makePriorYear({ fed_total_tax_cents: 4000000 }); // $10k/quarter
    const directPayments = [
      // Q1: short $6k
      // Q2: overpays $2k ($4k WH + $8k direct = $12k vs $10k)
      makePayment({ jurisdiction: 'federal', payment_date: '2026-06-15', amount_cents: 800000 }, 1),
      // Q3 & Q4: exact ($4k WH + $6k direct = $10k)
      makePayment({ jurisdiction: 'federal', payment_date: '2026-09-15', amount_cents: 600000 }, 2),
      makePayment({ jurisdiction: 'federal', payment_date: '2027-01-15', amount_cents: 600000 }, 3),
    ];

    const plan = computeQuarterlyPlan(annual, priorYear, directPayments, cfg, {
      asOfDate: '2026-07-01',
    });
    const fedSh = plan.jurisdictions.federal!.safe_harbor;
    const [q1, q2, q3, q4] = fedSh.quarters;

    assert.equal(q1!.raw_cumulative_shortfall_cents, 600000);
    assert.equal(q1!.backfilled_cents, 200000);
    assert.deepEqual(q1!.backfilled_by, [{ quarter: 2, amount_cents: 200000 }]);
    assert.equal(q1!.cumulative_shortfall_cents, 400000);
    assert.equal(q1!.status, 'past_due_shortfall');

    assert.equal(q2!.backfill_applied_to_prior_cents, 200000);
    assert.equal(q2!.cumulative_shortfall_cents, 400000);
    assert.equal(q2!.status, 'past_due_shortfall');

    assert.equal(q3!.cumulative_shortfall_cents, 400000);
    assert.equal(q3!.cumulative_catchup_cents, 400000);
    assert.equal(q3!.status, 'upcoming');
    assert.equal(q4!.cumulative_shortfall_cents, 400000);
    assert.equal(fedSh.cumulative_catchup_cents, 400000);
  });

  it('multi-quarter FIFO backfill clears Q1 first and partially backfills Q2', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 50000000,
        fed_withheld_cents: 0,
      }),
      cfg,
    );
    const priorYear = makePriorYear({ fed_total_tax_cents: 4000000 }); // $10k/quarter
    const directPayments = [
      // Q1 short $10k, Q2 short $10k
      // Q3 pays $25k ($10k req + $15k excess -> $10k to Q1, $5k to Q2)
      makePayment(
        { jurisdiction: 'federal', payment_date: '2026-09-15', amount_cents: 2500000 },
        1,
      ),
      // Q4 exact $10k
      makePayment(
        { jurisdiction: 'federal', payment_date: '2027-01-15', amount_cents: 1000000 },
        2,
      ),
    ];

    const plan = computeQuarterlyPlan(annual, priorYear, directPayments, cfg, {
      asOfDate: '2026-10-01',
    });
    const fedSh = plan.jurisdictions.federal!.safe_harbor;
    const [q1, q2, q3, q4] = fedSh.quarters;

    assert.equal(q1!.raw_cumulative_shortfall_cents, 1000000);
    assert.equal(q1!.backfilled_cents, 1000000);
    assert.deepEqual(q1!.backfilled_by, [{ quarter: 3, amount_cents: 1000000 }]);
    assert.equal(q1!.cumulative_shortfall_cents, 0);
    assert.equal(q1!.status, 'backfilled');

    assert.equal(q2!.raw_cumulative_shortfall_cents, 2000000);
    assert.equal(q2!.backfilled_cents, 500000);
    assert.deepEqual(q2!.backfilled_by, [{ quarter: 3, amount_cents: 500000 }]);
    assert.equal(q2!.cumulative_shortfall_cents, 500000);
    assert.equal(q2!.status, 'past_due_shortfall');

    assert.equal(q3!.backfill_applied_to_prior_cents, 1500000);
    assert.equal(q3!.cumulative_shortfall_cents, 500000);
    assert.equal(q3!.status, 'past_due_shortfall');

    assert.equal(q4!.cumulative_shortfall_cents, 500000);
    assert.equal(q4!.cumulative_catchup_cents, 500000);
    assert.equal(q4!.status, 'upcoming');
    assert.equal(fedSh.cumulative_catchup_cents, 500000);
  });

  it('California 30/40/0/30 weights: Q1 and Q2 shortfall backfilled by Q3 0%-weight withholding and direct payment', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 50000000,
        ca_withheld_cents: 1200000, // $3,000 per quarter
      }),
      cfg,
    );
    // CA 100% prior year safe harbor = $20,000 -> Q1 $6k, Q2 $8k, Q3 $0, Q4 $6k
    const priorYear = makePriorYear({ ca_total_tax_cents: 2000000 });
    const directPayments = [
      // Q1: $3k WH vs $6k req -> $3k shortfall
      // Q2: $3k WH vs $8k req -> $5k shortfall
      // Q3: $3k WH + $5k direct = $8k credit vs $0 req -> backfills Q1 ($3k) + Q2 ($5k)
      makePayment(
        { jurisdiction: 'california', payment_date: '2026-09-15', amount_cents: 500000 },
        1,
      ),
      // Q4: $3k WH + $3k direct = $6k vs $6k req
      makePayment(
        { jurisdiction: 'california', payment_date: '2027-01-15', amount_cents: 300000 },
        2,
      ),
    ];

    const plan = computeQuarterlyPlan(annual, priorYear, directPayments, cfg, {
      asOfDate: '2026-10-01',
    });
    const caSh = plan.jurisdictions.california!.safe_harbor;
    const [q1, q2, q3, q4] = caSh.quarters;

    assert.equal(caSh.annual_target_cents, 2000000);
    assert.equal(q1!.weight, '0.30');
    assert.equal(q1!.raw_cumulative_shortfall_cents, 300000);
    assert.equal(q1!.backfilled_cents, 300000);
    assert.deepEqual(q1!.backfilled_by, [{ quarter: 3, amount_cents: 300000 }]);
    assert.equal(q1!.cumulative_shortfall_cents, 0);
    assert.equal(q1!.status, 'backfilled');

    assert.equal(q2!.weight, '0.40');
    assert.equal(q2!.raw_cumulative_shortfall_cents, 800000);
    assert.equal(q2!.backfilled_cents, 500000);
    assert.deepEqual(q2!.backfilled_by, [{ quarter: 3, amount_cents: 500000 }]);
    assert.equal(q2!.cumulative_shortfall_cents, 0);
    assert.equal(q2!.status, 'backfilled');

    assert.equal(q3!.weight, '0.00');
    assert.equal(q3!.period_required_cents, 0);
    assert.equal(q3!.raw_cumulative_shortfall_cents, 0);
    assert.equal(q3!.cumulative_shortfall_cents, 0);
    assert.equal(q3!.backfill_applied_to_prior_cents, 800000);
    assert.equal(q3!.status, 'covered');

    assert.equal(q4!.weight, '0.30');
    assert.equal(q4!.cumulative_shortfall_cents, 0);
    assert.equal(q4!.status, 'covered');
    assert.equal(caSh.cumulative_catchup_cents, 0);
  });

  it('forward carry-over (Q1 overpays, Q2 underpays) stays covered with zero backfilled_cents', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2026,
        user_fed_wages_cents: 50000000,
        fed_withheld_cents: 2000000, // $5,000 per quarter
      }),
      cfg,
    );
    const priorYear = makePriorYear({ fed_total_tax_cents: 4000000 }); // $10k/quarter
    const directPayments = [
      // Q1: $5k WH + $10k direct = $15k ($5k surplus carries forward)
      makePayment(
        { jurisdiction: 'federal', payment_date: '2026-04-15', amount_cents: 1000000 },
        1,
      ),
      // Q2: $5k WH + $0 direct + $5k carry-forward = $10k
      makePayment({ jurisdiction: 'federal', payment_date: '2026-09-15', amount_cents: 500000 }, 2),
      makePayment({ jurisdiction: 'federal', payment_date: '2027-01-15', amount_cents: 500000 }, 3),
    ];

    const plan = computeQuarterlyPlan(annual, priorYear, directPayments, cfg, {
      asOfDate: '2026-07-01',
    });
    const fedSh = plan.jurisdictions.federal!.safe_harbor;
    const [q1, q2] = fedSh.quarters;

    assert.equal(q1!.status, 'covered');
    assert.equal(q1!.raw_cumulative_shortfall_cents, 0);
    assert.equal(q1!.cumulative_shortfall_cents, 0);
    assert.equal(q1!.backfilled_cents, 0);
    assert.deepEqual(q1!.backfilled_by, []);
    assert.equal(q1!.backfill_applied_to_prior_cents, 0);

    assert.equal(q2!.status, 'covered');
    assert.equal(q2!.raw_cumulative_shortfall_cents, 0);
    assert.equal(q2!.cumulative_shortfall_cents, 0);
    assert.equal(q2!.backfilled_cents, 0);
    assert.deepEqual(q2!.backfilled_by, []);
    assert.equal(q2!.backfill_applied_to_prior_cents, 0);
  });

  it('Schedule AI backfill: Q2 excess payment covers Q1 annualized shortfall', () => {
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
        fed_withheld_cents: 0,
      }),
      cfg,
    );

    // First run with no payments to confirm Q1 & Q2 effective cumulative requirements
    const baseline = computeQuarterlyPlan(annual, null, [], cfg, {
      asOfDate: '2026-07-01',
      scheduleAi: true,
      datedEvents,
    });
    const baseQ1 = baseline.jurisdictions.federal!.schedule_ai!.quarters[0]!;
    const baseQ2 = baseline.jurisdictions.federal!.schedule_ai!.quarters[1]!;
    assert.ok(baseQ1.effective_cumulative_cents > 0);
    assert.ok(baseQ2.effective_cumulative_cents > baseQ1.effective_cumulative_cents);

    // Pay the entire Q2 cumulative effective requirement in Q2 (nothing in Q1)
    const directPayments = [
      makePayment(
        {
          jurisdiction: 'federal',
          payment_date: '2026-06-15',
          amount_cents: baseQ2.effective_cumulative_cents,
        },
        1,
      ),
    ];

    const plan = computeQuarterlyPlan(annual, null, directPayments, cfg, {
      asOfDate: '2026-07-01',
      scheduleAi: true,
      datedEvents,
    });
    const [q1Ai, q2Ai] = plan.jurisdictions.federal!.schedule_ai!.quarters;

    assert.equal(q1Ai!.raw_cumulative_shortfall_cents, baseQ1.effective_cumulative_cents);
    assert.equal(q1Ai!.backfilled_cents, baseQ1.effective_cumulative_cents);
    assert.deepEqual(q1Ai!.backfilled_by, [
      { quarter: 2, amount_cents: baseQ1.effective_cumulative_cents },
    ]);
    assert.equal(q1Ai!.cumulative_shortfall_cents, 0);
    assert.equal(q1Ai!.backfill_applied_to_prior_cents, 0);

    assert.equal(q2Ai!.raw_cumulative_shortfall_cents, 0);
    assert.equal(q2Ai!.cumulative_shortfall_cents, 0);
    assert.equal(q2Ai!.backfilled_cents, 0);
    assert.deepEqual(q2Ai!.backfilled_by, []);
    assert.equal(q2Ai!.backfill_applied_to_prior_cents, baseQ1.effective_cumulative_cents);
  });
});
