import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EstimatedPaymentRecord, PriorYearReturnRecord, TaxConfig } from '../shared/types.js';
import { computeAnnualTaxes, computeQuarterlyPlan, createTaxInput } from '../src/tax-engine.js';
import { getDefaultTaxConfig, validateTaxConfig } from '../src/tax-tables.js';

function makePriorYear(partial: Partial<PriorYearReturnRecord>): PriorYearReturnRecord {
  return {
    tax_year: 2025,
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

describe('TaxTablesTests', () => {
  it('test_2025_official_constants', () => {
    const cfg = getDefaultTaxConfig(2025);
    validateTaxConfig(cfg);

    assert.equal(cfg.tax_year, 2025);
    assert.equal(cfg.derived_from_year, null);
    assert.equal(cfg.fed_std_deduction_cents, 3150000);
    assert.equal(cfg.oasdi_wage_base_cents, 17610000);
    assert.equal(cfg.fed_niit_threshold_cents, 25000000);
    assert.equal(cfg.fed_niit_rate, '0.038');
    assert.equal(cfg.fed_addl_medicare_threshold_cents, 25000000);
    assert.equal(cfg.fed_addl_medicare_rate, '0.009');
    assert.deepEqual(cfg.fed_quarterly_weights, ['0.25', '0.25', '0.25', '0.25']);

    assert.equal(cfg.ca_std_deduction_cents, 1141200);
    assert.equal(cfg.ca_personal_exemption_credit_cents, 30600);
    assert.equal(cfg.ca_exemption_phaseout_agi_cents, 50441100);
    assert.equal(cfg.ca_sdi_rate, '0.012');
    assert.deepEqual(cfg.ca_quarterly_weights, ['0.30', '0.40', '0.00', '0.30']);
    assert.equal(cfg.ca_high_income_safe_harbor_agi_cents, 100000000);

    assert.equal(cfg.ny_std_deduction_cents, 1605000);
    assert.equal(cfg.ny_recapture_agi_threshold_cents, 10765000);
    assert.equal(cfg.ny_brackets[0]![1], '0.040');
    assert.deepEqual(cfg.ny_quarterly_weights, ['0.25', '0.25', '0.25', '0.25']);
  });

  it('test_2026_official_constants_and_uncertain_metadata', () => {
    const cfg = getDefaultTaxConfig(2026);
    validateTaxConfig(cfg);

    assert.equal(cfg.tax_year, 2026);
    assert.equal(cfg.derived_from_year, null);
    assert.equal(cfg.fed_std_deduction_cents, 3220000);
    assert.equal(cfg.oasdi_wage_base_cents, 18450000);
    assert.equal(cfg.ca_std_deduction_cents, 1180000);
    assert.equal(cfg.ca_personal_exemption_credit_cents, 31600);
    assert.equal(cfg.ca_exemption_phaseout_agi_cents, 52156100);
    assert.ok(cfg.uncertain_fields.includes('ca_exemption_phaseout_agi_cents'));
    assert.equal(cfg.ca_sdi_rate, '0.013');
    assert.equal(cfg.ny_std_deduction_cents, 1605000);
    assert.equal(cfg.ny_brackets[0]![1], '0.039');
    assert.equal(cfg.ny_brackets[4]![1], '0.059');
  });

  it('test_2027_derived_from_2026', () => {
    const cfg2026 = getDefaultTaxConfig(2026);
    const cfg2027 = getDefaultTaxConfig(2027);
    validateTaxConfig(cfg2027);

    assert.equal(cfg2027.tax_year, 2027);
    assert.equal(cfg2027.derived_from_year, 2026);
    assert.equal(cfg2027.fed_std_deduction_cents, cfg2026.fed_std_deduction_cents);
    assert.equal(cfg2027.ca_sdi_rate, cfg2026.ca_sdi_rate);

    assert.throws(() => getDefaultTaxConfig(2024));
  });

  it('test_validate_tax_config_rejects_invalid_inputs', () => {
    const base = getDefaultTaxConfig(2025);

    const badNeg = structuredClone(base);
    badNeg.fed_std_deduction_cents = -100;
    assert.throws(() => validateTaxConfig(badNeg));

    const badBool = structuredClone(base) as unknown as Record<string, unknown>;
    badBool.fed_std_deduction_cents = true;
    assert.throws(() => validateTaxConfig(badBool));

    const badBrackets = structuredClone(base);
    badBrackets.fed_ltcg_brackets = [
      [60005000, '0.00'],
      [9670000, '0.15'],
      [null, '0.20'],
    ];
    assert.throws(() => validateTaxConfig(badBrackets));

    const badTerminal = structuredClone(base);
    badTerminal.fed_ltcg_brackets = [
      [9670000, '0.00'],
      [60005000, '0.15'],
    ];
    assert.throws(() => validateTaxConfig(badTerminal));

    const badRate = structuredClone(base);
    badRate.fed_niit_rate = '1.25';
    assert.throws(() => validateTaxConfig(badRate));

    const badWeights = structuredClone(base);
    badWeights.ca_quarterly_weights = ['0.30', '0.40', '0.00', '0.20'];
    assert.throws(() => validateTaxConfig(badWeights));
  });
});

describe('AnnualTaxEngineTests', () => {
  it('test_federal_ordinary_ltcg_stacking_ftc_niit_and_addl_medicare', () => {
    const cfg = getDefaultTaxConfig(2025);
    const inp = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 22000000,
      spouse_fed_wages_cents: 10000000,
      user_medicare_wages_cents: 23000000,
      spouse_medicare_wages_cents: 10500000,
      ordinary_interest_cents: 500000,
      us_treasury_interest_cents: 300000,
      ordinary_dividends_cents: 1200000,
      qualified_dividends_cents: 1000000,
      short_term_cap_gain_cents: 400000,
      long_term_cap_gain_cents: 2000000,
      foreign_tax_credit_cents: 150000,
    });
    const res = computeAnnualTaxes(inp, cfg);
    const fed = res.federal;

    assert.equal(fed.agi_cents, 36400000);
    assert.equal(fed.taxable_income_cents, 33250000);
    assert.equal(fed.preferential_income_cents, 3000000);
    assert.equal(fed.ordinary_taxable_income_cents, 30250000);
    assert.equal(fed.ordinary_tax_cents, 5829400);
    assert.equal(fed.ltcg_tax_cents, 450000);
    assert.equal(fed.regular_tax_before_credits_cents, 6279400);
    assert.equal(fed.foreign_tax_credit_applied_cents, 150000);
    assert.equal(fed.income_tax_after_credits_cents, 6129400);
    assert.equal(fed.addl_medicare_tax_cents, 76500);
    assert.equal(fed.niit_tax_cents, 167200);
    assert.equal(fed.total_tax_cents, 6129400 + 76500 + 167200);
  });

  it('test_federal_ltcg_zero_percent_boundary_and_cap_loss_limit', () => {
    const cfg = getDefaultTaxConfig(2025);
    const inp = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 10000000,
      long_term_cap_gain_cents: 200000,
      fed_cap_loss_carryforward_cents: 1000000,
    });
    const res = computeAnnualTaxes(inp, cfg);
    const fed = res.federal;
    assert.equal(fed.net_cap_gain_in_agi_cents, -300000);
    assert.equal(fed.remaining_cap_loss_carryforward_cents, 500000);
    assert.equal(fed.agi_cents, 9700000);
    assert.equal(fed.preferential_income_cents, 0);

    const inp2 = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 10000000,
      long_term_cap_gain_cents: 3000000,
    });
    const res2 = computeAnnualTaxes(inp2, cfg);
    assert.equal(res2.federal.ltcg_tax_cents, 27000);
  });

  it('test_oasdi_cap_and_excess_oasdi_withholding', () => {
    const cfg = getDefaultTaxConfig(2025);
    const oasdiWithheld = Math.round(21000000 * 0.062) + Math.round(10000000 * 0.062);
    const inp = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 20000000,
      spouse_fed_wages_cents: 10000000,
      user_oasdi_wages_cents: 21000000,
      spouse_oasdi_wages_cents: 10000000,
      oasdi_withheld_cents: oasdiWithheld,
    });
    const res = computeAnnualTaxes(inp, cfg);
    const payroll = res.payroll;
    const expectedUserOasdi = Math.round(17610000 * 0.062);
    const expectedSpouseOasdi = Math.round(10000000 * 0.062);
    assert.equal(payroll.user_oasdi_tax_cents, expectedUserOasdi);
    assert.equal(payroll.spouse_oasdi_tax_cents, expectedSpouseOasdi);
    assert.ok(payroll.excess_oasdi_withheld_cents > 0);
    assert.equal(
      payroll.excess_oasdi_withheld_cents,
      oasdiWithheld - (expectedUserOasdi + expectedSpouseOasdi),
    );
    assert.equal(res.federal.excess_oasdi_credit_cents, payroll.excess_oasdi_withheld_cents);
  });

  it('test_ny_it203_recapture_bands_and_apportionment', () => {
    const cfg = getDefaultTaxConfig(2025);

    const inpLow = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 10765000,
      ny_sourced_wages_cents: 10765000,
    });
    const resLow = computeAnnualTaxes(inpLow, cfg);
    assert.equal(resLow.new_york!.recapture_tax_cents, 0);

    const inpMid = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 15765000,
      ny_sourced_wages_cents: 15765000,
    });
    const resMid = computeAnnualTaxes(inpMid, cfg);
    assert.equal(resMid.new_york!.base_taxable_income_cents, 14160000);
    assert.equal(resMid.new_york!.base_total_tax_cents, 778800);
    assert.ok(resMid.new_york!.recapture_tax_cents > 0);

    const inpHigh = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 39500000,
      us_treasury_interest_cents: 1000000,
      ny_sourced_wages_cents: 3950000,
    });
    const resHigh = computeAnnualTaxes(inpHigh, cfg);
    const ny = resHigh.new_york!;
    assert.equal(ny.agi_cents, 39500000);
    assert.equal(ny.base_taxable_income_cents, 37895000);
    // 37895000 * 0.0685 = 2595807.5 -> Python round half-to-even (quantize ROUND_HALF_EVEN default) = 2595808
    // Wait: let's check both roundCents (ROUND_HALF_UP -> 2595808) matches 2595808!
    const expectedBase = 2595808;
    assert.equal(ny.base_total_tax_cents, expectedBase);
    assert.equal(ny.total_tax_cents, Math.round(expectedBase * 0.1));
  });

  it('test_california_conformity_exemption_phaseout_ostc_mhst_and_casdi', () => {
    const cfg = getDefaultTaxConfig(2025);
    const inp = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 50000000,
      spouse_fed_wages_cents: 55000000,
      ny_sourced_wages_cents: 10000000,
      user_casdi_wages_cents: 50000000,
      spouse_casdi_wages_cents: 0,
      us_treasury_interest_cents: 500000,
      long_term_cap_gain_cents: 2000000,
      fed_cap_loss_carryforward_cents: 0,
      ca_cap_loss_carryforward_cents: 500000,
      hsa_fed_exempt_contrib_cents: 830000,
      hsa_earnings_cents: 120000,
      ca_commuter_addback_cents: 150000,
    });
    const res = computeAnnualTaxes(inp, cfg);
    const ca = res.california!;
    const ny = res.new_york!;

    assert.equal(res.federal.agi_cents, 107500000);
    assert.equal(ca.agi_cents, 107600000);
    assert.equal(ca.personal_exemption_credit_cents, 0);
    assert.equal(ca.taxable_income_cents, 106458800);
    assert.equal(ca.mental_health_tax_cents, 64588);
    assert.equal(ca.double_taxed_income_cents, 10000000);
    assert.ok(ca.ostc_cents > 0);
    assert.ok(ca.ostc_cents <= ny.total_tax_cents);
    assert.equal(ca.total_tax_cents, ca.tax_before_ostc_cents - ca.ostc_cents);
    assert.equal(ca.casdi_tax_cents, 600000);
  });

  it('test_california_partial_exemption_phaseout', () => {
    const cfg = getDefaultTaxConfig(2025);
    const inp = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 50691200,
    });
    const res = computeAnnualTaxes(inp, cfg);
    assert.equal(res.california!.personal_exemption_credit_cents, 28200);
  });

  it('test_2026_tables_produce_different_taxes_than_2025', () => {
    const inp25 = createTaxInput({
      tax_year: 2025,
      user_fed_wages_cents: 25000000,
      user_casdi_wages_cents: 25000000,
      ny_sourced_wages_cents: 5000000,
    });
    const inp26 = createTaxInput({
      tax_year: 2026,
      user_fed_wages_cents: 25000000,
      user_casdi_wages_cents: 25000000,
      ny_sourced_wages_cents: 5000000,
    });
    const res25 = computeAnnualTaxes(inp25, getDefaultTaxConfig(2025));
    const res26 = computeAnnualTaxes(inp26, getDefaultTaxConfig(2026));
    assert.ok(res26.federal.total_tax_cents < res25.federal.total_tax_cents);
    assert.ok(res26.new_york!.total_tax_cents < res25.new_york!.total_tax_cents);
    assert.ok(res26.california!.casdi_tax_cents > res25.california!.casdi_tax_cents);
  });
});

describe('QuarterlyPlanTests', () => {
  it('test_safe_harbor_prior_year_110_vs_90_and_ca_30_40_0_30', () => {
    const cfg = getDefaultTaxConfig(2026);
    const inp = createTaxInput({
      tax_year: 2026,
      user_fed_wages_cents: 40000000,
      ny_sourced_wages_cents: 5000000,
      fed_withheld_cents: 4000000,
      ca_withheld_cents: 1200000,
      ny_withheld_cents: 200000,
    });
    const annual = computeAnnualTaxes(inp, cfg);
    const priorYear = makePriorYear({
      tax_year: 2025,
      confirmed: true,
      fed_agi_cents: 20000000,
      fed_total_tax_cents: 4000000,
      ca_agi_cents: 20000000,
      ca_total_tax_cents: 1500000,
      ny_agi_cents: 20000000,
      ny_total_tax_cents: 250000,
    });
    const directPayments = [
      makePayment({ jurisdiction: 'federal', payment_date: '2026-04-14', amount_cents: 100000 }),
      makePayment({ jurisdiction: 'california', payment_date: '2026-06-15', amount_cents: 250000 }),
    ];
    const plan = computeQuarterlyPlan(annual, priorYear, directPayments, cfg, {
      asOfDate: '2026-07-01',
    });
    assert.equal(plan.prior_year_missing, false);
    assert.equal(plan.ca_high_income_rule_applied, false);

    const fedSh = plan.jurisdictions.federal!.safe_harbor;
    assert.equal(fedSh.annual_target_cents, 4400000);
    assert.equal(fedSh.next_unpaid_quarter, 3);
    assert.deepEqual(fedSh.remaining_quarters, [3, 4]);
    assert.equal(fedSh.cumulative_catchup_cents, 200000);
    assert.equal(fedSh.even_remaining_split_cents, 150000);

    const caSh = plan.jurisdictions.california!.safe_harbor;
    assert.equal(caSh.annual_target_cents, 1650000);
    const caQs = caSh.quarters;
    assert.deepEqual(
      caQs.map((q) => q.weight),
      ['0.30', '0.40', '0.00', '0.30'],
    );
    assert.equal(caQs[2]!.period_required_cents, 0);
    assert.equal(caQs[1]!.direct_payments_period_cents, 250000);
  });

  it('test_missing_or_unconfirmed_prior_year_defaults_to_90_percent', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({ tax_year: 2026, user_fed_wages_cents: 30000000 }),
      cfg,
    );

    const planNone = computeQuarterlyPlan(annual, null, [], cfg, { asOfDate: '2026-03-01' });
    assert.equal(planNone.prior_year_missing, true);
    const fedSh = planNone.jurisdictions.federal!.safe_harbor;
    assert.equal(fedSh.annual_target_cents, Math.round(annual.federal.total_tax_cents * 0.9));

    const planUnconfirmed = computeQuarterlyPlan(
      annual,
      makePriorYear({
        tax_year: 2025,
        confirmed: false,
        fed_agi_cents: 10000000,
        fed_total_tax_cents: 1000000,
      }),
      [],
      cfg,
      { asOfDate: '2026-03-01' },
    );
    assert.equal(planUnconfirmed.prior_year_missing, true);
  });

  it('test_california_1m_high_income_safe_harbor_override', () => {
    const cfg = getDefaultTaxConfig(2026);
    const annual = computeAnnualTaxes(
      createTaxInput({ tax_year: 2026, user_fed_wages_cents: 110000000 }),
      cfg,
    );
    const priorYear = makePriorYear({
      tax_year: 2025,
      confirmed: true,
      fed_agi_cents: 20000000,
      fed_total_tax_cents: 3000000,
      ca_agi_cents: 20000000,
      ca_total_tax_cents: 1000000,
      ny_agi_cents: 0,
      ny_total_tax_cents: 0,
    });
    const plan = computeQuarterlyPlan(annual, priorYear, [], cfg, { asOfDate: '2026-04-01' });
    assert.equal(plan.ca_high_income_rule_applied, true);
    const caSh = plan.jurisdictions.california!.safe_harbor;
    assert.equal(caSh.rule_used, 'ca_1m_90pct_current');
    assert.equal(caSh.annual_target_cents, Math.round(annual.california!.total_tax_cents * 0.9));
  });

  it('test_schedule_ai_annualized_installment_with_q4_rsu_spike', () => {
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
      }),
      cfg,
    );
    const plan = computeQuarterlyPlan(annual, null, [], cfg, {
      asOfDate: '2026-04-01',
      scheduleAi: true,
      datedEvents,
    });
    assert.equal(plan.schedule_ai_enabled, true);
    const fedAi = plan.jurisdictions.federal!.schedule_ai!;
    assert.equal(fedAi.has_dated_events, true);
    const [q1Ai, q2Ai, q3Ai, q4Ai] = fedAi.quarters;

    assert.equal(q1Ai!.annualization_factor, '4');
    assert.equal(q2Ai!.annualization_factor, '2.4');
    assert.equal(q3Ai!.annualization_factor, '1.5');
    assert.equal(q4Ai!.annualization_factor, '1.0');

    assert.equal(q1Ai!.annualized_agi_cents, 20000000);
    assert.equal(q4Ai!.annualized_agi_cents, 60000000);

    const fedShQ1 = plan.jurisdictions.federal!.safe_harbor.quarters[0]!.required_cumulative_cents;
    assert.ok(q1Ai!.annualized_cumulative_cents < fedShQ1);
  });

  it('test_json_roundtrip_config_and_100pct_prior_year_and_post_q4_date', () => {
    const cfg = JSON.parse(JSON.stringify(getDefaultTaxConfig(2025))) as TaxConfig;
    validateTaxConfig(cfg);

    const annual = computeAnnualTaxes(
      createTaxInput({
        tax_year: 2025,
        user_fed_wages_cents: 25000000,
        fed_withheld_cents: 1000000,
      }),
      cfg,
    );
    const priorYear = makePriorYear({
      tax_year: 2024,
      confirmed: true,
      fed_agi_cents: 14000000,
      fed_total_tax_cents: 1800000,
      ca_agi_cents: 14000000,
      ca_total_tax_cents: 500000,
      ny_agi_cents: 0,
      ny_total_tax_cents: 0,
    });
    const plan = computeQuarterlyPlan(annual, priorYear, [], cfg, {
      asOfDate: new Date(Date.UTC(2026, 1, 1)),
    });
    const fedSh = plan.jurisdictions.federal!.safe_harbor;
    assert.equal(fedSh.rule_used, '100pct_prior');
    assert.equal(fedSh.annual_target_cents, 1800000);
    assert.deepEqual(fedSh.remaining_quarters, []);
    assert.equal(fedSh.next_unpaid_quarter, null);
    assert.equal(fedSh.even_remaining_split_cents, 0);
    assert.equal(fedSh.annual_remaining_shortfall_cents, 800000);
  });
});
