import type {
  AnnualTaxesResult,
  AnyStateTaxResult,
  CaliforniaTaxResult,
  CustomStateConfig,
  EstimatedPaymentRecord,
  GenericStateTaxResult,
  JurisdictionPenaltyEstimate,
  JurisdictionQuarterlyPlan,
  NewYorkTaxResult,
  PriorYearReturnRecord,
  QuarterBackfillAllocation,
  QuarterStatus,
  QuarterlyInstallmentRow,
  QuarterlyModePlan,
  QuarterlyPenaltySummary,
  QuarterlyPlanResult,
  ScheduleAIQuarterRow,
  ScheduleAIResult,
  StateRole,
  TaxBracketPair,
  TaxConfig,
} from '@w2fu/shared';
import { Decimal, DecimalValue, HUNDRED, ONE, ZERO, roundCents } from './decimal.js';
import {
  computeGenericStateTax,
  jurisdictionToStateCode,
  legacyKeyForState,
  normalizeStateCode,
  stateName,
} from './state-registry.js';
import { validateTaxConfig } from './tax-tables.js';

const HIGH_INCOME_AGI_THRESHOLD_CENTS = 15000000;
const NY_RECAPTURE_PHASEIN_WIDTH_CENTS = 5000000;

const WAGE_EVENT_CATEGORIES: ReadonlySet<string> = new Set([
  'wages',
  'wage_regular',
  'wage_imputed',
  'rsu',
  'rsu_income',
  'bonus',
  'ordinary_income',
]);

interface ScheduleAIPeriodSpec {
  quarter: number;
  startMonth: number;
  startDay: number;
  endMonth: number;
  endDay: number;
  factor: DecimalValue;
  factorLabel: string;
}

const SCHEDULE_AI_PERIODS: readonly ScheduleAIPeriodSpec[] = [
  {
    quarter: 1,
    startMonth: 1,
    startDay: 1,
    endMonth: 3,
    endDay: 31,
    factor: new Decimal('4'),
    factorLabel: '4',
  },
  {
    quarter: 2,
    startMonth: 1,
    startDay: 1,
    endMonth: 5,
    endDay: 31,
    factor: new Decimal('2.4'),
    factorLabel: '2.4',
  },
  {
    quarter: 3,
    startMonth: 1,
    startDay: 1,
    endMonth: 8,
    endDay: 31,
    factor: new Decimal('1.5'),
    factorLabel: '1.5',
  },
  {
    quarter: 4,
    startMonth: 1,
    startDay: 1,
    endMonth: 12,
    endDay: 31,
    factor: new Decimal('1.0'),
    factorLabel: '1.0',
  },
];

export interface TaxInput {
  tax_year: number;
  user_fed_wages_cents?: number;
  spouse_fed_wages_cents?: number;
  user_ca_wages_cents?: number;
  spouse_ca_wages_cents?: number;
  ny_sourced_wages_cents?: number;
  user_oasdi_wages_cents?: number;
  spouse_oasdi_wages_cents?: number;
  user_medicare_wages_cents?: number;
  spouse_medicare_wages_cents?: number;
  user_casdi_wages_cents?: number;
  spouse_casdi_wages_cents?: number;
  ordinary_interest_cents?: number;
  us_treasury_interest_cents?: number;
  tax_exempt_interest_cents?: number;
  ordinary_dividends_cents?: number;
  qualified_dividends_cents?: number;
  short_term_cap_gain_cents?: number;
  long_term_cap_gain_cents?: number;
  fed_cap_loss_carryforward_cents?: number;
  ca_cap_loss_carryforward_cents?: number;
  hsa_fed_exempt_contrib_cents?: number;
  hsa_earnings_cents?: number;
  ca_commuter_addback_cents?: number;
  foreign_tax_credit_cents?: number;
  manual_fed_adjustment_cents?: number;
  manual_ca_adjustment_cents?: number;
  fed_withheld_cents?: number;
  ca_withheld_cents?: number;
  ny_withheld_cents?: number;
  oasdi_withheld_cents?: number;
  medicare_withheld_cents?: number;
  casdi_withheld_cents?: number;
  active_states?: string[] | null;
  resident_state?: string | null;
  custom_state_configs?: Record<string, CustomStateConfig | Record<string, unknown>> | null;
  state_wages_cents?: Record<string, number> | null;
  state_withheld_cents?: Record<string, number> | null;
}

export interface ResolvedTaxInput {
  tax_year: number;
  user_fed_wages_cents: number;
  spouse_fed_wages_cents: number;
  user_ca_wages_cents: number;
  spouse_ca_wages_cents: number;
  ny_sourced_wages_cents: number;
  user_oasdi_wages_cents: number;
  spouse_oasdi_wages_cents: number;
  user_medicare_wages_cents: number;
  spouse_medicare_wages_cents: number;
  user_casdi_wages_cents: number;
  spouse_casdi_wages_cents: number;
  ordinary_interest_cents: number;
  us_treasury_interest_cents: number;
  tax_exempt_interest_cents: number;
  ordinary_dividends_cents: number;
  qualified_dividends_cents: number;
  short_term_cap_gain_cents: number;
  long_term_cap_gain_cents: number;
  fed_cap_loss_carryforward_cents: number;
  ca_cap_loss_carryforward_cents: number;
  hsa_fed_exempt_contrib_cents: number;
  hsa_earnings_cents: number;
  ca_commuter_addback_cents: number;
  foreign_tax_credit_cents: number;
  manual_fed_adjustment_cents: number;
  manual_ca_adjustment_cents: number;
  fed_withheld_cents: number;
  ca_withheld_cents: number;
  ny_withheld_cents: number;
  oasdi_withheld_cents: number;
  medicare_withheld_cents: number;
  casdi_withheld_cents: number;
  active_states: string[] | null;
  resident_state: string | null;
  custom_state_configs: Record<string, CustomStateConfig | Record<string, unknown>> | null;
  state_wages_cents: Record<string, number> | null;
  state_withheld_cents: Record<string, number> | null;
}

export function createTaxInput(partial: TaxInput): ResolvedTaxInput {
  return {
    tax_year: partial.tax_year,
    user_fed_wages_cents: partial.user_fed_wages_cents ?? 0,
    spouse_fed_wages_cents: partial.spouse_fed_wages_cents ?? 0,
    user_ca_wages_cents: partial.user_ca_wages_cents ?? 0,
    spouse_ca_wages_cents: partial.spouse_ca_wages_cents ?? 0,
    ny_sourced_wages_cents: partial.ny_sourced_wages_cents ?? 0,
    user_oasdi_wages_cents: partial.user_oasdi_wages_cents ?? 0,
    spouse_oasdi_wages_cents: partial.spouse_oasdi_wages_cents ?? 0,
    user_medicare_wages_cents: partial.user_medicare_wages_cents ?? 0,
    spouse_medicare_wages_cents: partial.spouse_medicare_wages_cents ?? 0,
    user_casdi_wages_cents: partial.user_casdi_wages_cents ?? 0,
    spouse_casdi_wages_cents: partial.spouse_casdi_wages_cents ?? 0,
    ordinary_interest_cents: partial.ordinary_interest_cents ?? 0,
    us_treasury_interest_cents: partial.us_treasury_interest_cents ?? 0,
    tax_exempt_interest_cents: partial.tax_exempt_interest_cents ?? 0,
    ordinary_dividends_cents: partial.ordinary_dividends_cents ?? 0,
    qualified_dividends_cents: partial.qualified_dividends_cents ?? 0,
    short_term_cap_gain_cents: partial.short_term_cap_gain_cents ?? 0,
    long_term_cap_gain_cents: partial.long_term_cap_gain_cents ?? 0,
    fed_cap_loss_carryforward_cents: partial.fed_cap_loss_carryforward_cents ?? 0,
    ca_cap_loss_carryforward_cents: partial.ca_cap_loss_carryforward_cents ?? 0,
    hsa_fed_exempt_contrib_cents: partial.hsa_fed_exempt_contrib_cents ?? 0,
    hsa_earnings_cents: partial.hsa_earnings_cents ?? 0,
    ca_commuter_addback_cents: partial.ca_commuter_addback_cents ?? 0,
    foreign_tax_credit_cents: partial.foreign_tax_credit_cents ?? 0,
    manual_fed_adjustment_cents: partial.manual_fed_adjustment_cents ?? 0,
    manual_ca_adjustment_cents: partial.manual_ca_adjustment_cents ?? 0,
    fed_withheld_cents: partial.fed_withheld_cents ?? 0,
    ca_withheld_cents: partial.ca_withheld_cents ?? 0,
    ny_withheld_cents: partial.ny_withheld_cents ?? 0,
    oasdi_withheld_cents: partial.oasdi_withheld_cents ?? 0,
    medicare_withheld_cents: partial.medicare_withheld_cents ?? 0,
    casdi_withheld_cents: partial.casdi_withheld_cents ?? 0,
    active_states: partial.active_states ?? null,
    resident_state: partial.resident_state ?? null,
    custom_state_configs: partial.custom_state_configs ?? null,
    state_wages_cents: partial.state_wages_cents ?? null,
    state_withheld_cents: partial.state_withheld_cents ?? null,
  };
}

function applyBrackets(
  endCents: number,
  brackets: readonly TaxBracketPair[],
  startOffsetCents = 0,
): DecimalValue {
  if (endCents <= startOffsetCents) {
    return ZERO;
  }
  let tax = ZERO;
  let prevUpper = 0;
  for (const [upper, rate] of brackets) {
    const bandStart = Math.max(prevUpper, startOffsetCents);
    const bandEnd = upper === null ? endCents : Math.min(upper, endCents);
    if (bandEnd > bandStart) {
      tax = tax.plus(new Decimal(bandEnd - bandStart).times(new Decimal(String(rate))));
    }
    if (upper === null || endCents <= upper) {
      break;
    }
    prevUpper = upper;
  }
  return tax;
}

function computeCapitalGains(
  shortTermCents: number,
  longTermCents: number,
  carryforwardCents: number,
  annualLossLimitCents: number,
): [number, number, number] {
  const rawNet = shortTermCents + longTermCents - Math.max(0, carryforwardCents);
  if (rawNet < 0) {
    const loss = Math.abs(rawNet);
    const deductibleLoss = Math.min(loss, annualLossLimitCents);
    return [-deductibleLoss, loss - deductibleLoss, 0];
  }
  const preferentialLtcg = rawNet > 0 ? Math.min(Math.max(0, longTermCents), rawNet) : 0;
  return [rawNet, 0, preferentialLtcg];
}

function computeNyRecapture(
  nyAgiCents: number,
  nyBaseTaxableCents: number,
  nyBrackets: readonly TaxBracketPair[],
  recaptureAgiThresholdCents: number,
): DecimalValue {
  if (nyAgiCents <= recaptureAgiThresholdCents || nyBaseTaxableCents <= 0) {
    return ZERO;
  }

  let baseIdx = 0;
  let prevUpper = 0;
  for (let idx = 0; idx < nyBrackets.length; idx++) {
    const upper = nyBrackets[idx]![0];
    if (upper === null || recaptureAgiThresholdCents < upper) {
      baseIdx = idx;
      break;
    }
    prevUpper = upper;
  }

  let recapture = ZERO;
  const bandWidth = new Decimal(NY_RECAPTURE_PHASEIN_WIDTH_CENTS);

  if (baseIdx > 0) {
    const baseRate = new Decimal(String(nyBrackets[baseIdx]![1]));
    const cappedT = Math.min(nyBaseTaxableCents, prevUpper);
    const maxSavings = new Decimal(cappedT)
      .times(baseRate)
      .minus(applyBrackets(cappedT, nyBrackets));
    if (maxSavings.gt(ZERO)) {
      const frac = Decimal.min(
        ONE,
        new Decimal(nyAgiCents - recaptureAgiThresholdCents).div(bandWidth),
      );
      recapture = recapture.plus(maxSavings.times(frac));
    }
  }

  for (let idx = baseIdx + 1; idx < nyBrackets.length; idx++) {
    const tierThreshold = nyBrackets[idx - 1]![0]!;
    if (nyAgiCents <= tierThreshold) {
      break;
    }
    const prevRate = new Decimal(String(nyBrackets[idx - 1]![1]));
    const currRate = new Decimal(String(nyBrackets[idx]![1]));
    const cappedT = Math.min(nyBaseTaxableCents, tierThreshold);
    const frac = Decimal.min(ONE, new Decimal(nyAgiCents - tierThreshold).div(bandWidth));
    recapture = recapture.plus(new Decimal(cappedT).times(currRate.minus(prevRate)).times(frac));
  }

  return Decimal.max(ZERO, recapture);
}

/**
 * Compute annual MFJ Federal, NY Non-Resident, CA Resident, generic state, and payroll taxes.
 */
export function computeAnnualTaxes(rawInp: TaxInput, rawCfg: TaxConfig): AnnualTaxesResult {
  const cfg = validateTaxConfig(rawCfg);
  const inp = createTaxInput(rawInp);

  // --- Federal Income & Payroll ---
  const fedWages = inp.user_fed_wages_cents + inp.spouse_fed_wages_cents;
  const taxableInterest = inp.ordinary_interest_cents + inp.us_treasury_interest_cents;
  const totalDividends = Math.max(inp.ordinary_dividends_cents, inp.qualified_dividends_cents);
  const qualifiedDividends = Math.max(0, inp.qualified_dividends_cents);
  const nonQualifiedDividends = Math.max(0, totalDividends - qualifiedDividends);

  const capLossLimit = Number(cfg.fed_cap_loss_limit_cents ?? 300000);
  const [fedNetCapAgi, fedRemCf, fedPrefLtcg] = computeCapitalGains(
    inp.short_term_cap_gain_cents,
    inp.long_term_cap_gain_cents,
    inp.fed_cap_loss_carryforward_cents,
    capLossLimit,
  );

  const fedAgi =
    fedWages + taxableInterest + totalDividends + fedNetCapAgi + inp.manual_fed_adjustment_cents;
  const fedStdDed = cfg.fed_std_deduction_cents;
  const fedTaxable = Math.max(0, fedAgi - fedStdDed);
  const fedPreferential = Math.min(fedTaxable, qualifiedDividends + fedPrefLtcg);
  const fedOrdinaryTaxable = fedTaxable - fedPreferential;

  const fedOrdinaryTax = roundCents(applyBrackets(fedOrdinaryTaxable, cfg.fed_ordinary_brackets));
  const fedLtcgTax = roundCents(
    applyBrackets(fedTaxable, cfg.fed_ltcg_brackets, fedOrdinaryTaxable),
  );
  const fedRegularTax = fedOrdinaryTax + fedLtcgTax;
  const fedFtc = Math.min(Math.max(0, inp.foreign_tax_credit_cents), fedRegularTax);
  const fedIncomeTaxAfterCredits = fedRegularTax - fedFtc;

  const combinedMedicareWages =
    Math.max(0, inp.user_medicare_wages_cents) + Math.max(0, inp.spouse_medicare_wages_cents);
  const addlMedicareBase = Math.max(
    0,
    combinedMedicareWages - cfg.fed_addl_medicare_threshold_cents,
  );
  const addlMedicareTax = roundCents(
    new Decimal(addlMedicareBase).times(new Decimal(String(cfg.fed_addl_medicare_rate))),
  );

  const nii = Math.max(0, taxableInterest + totalDividends + fedNetCapAgi);
  const magiExcess = Math.max(0, fedAgi - cfg.fed_niit_threshold_cents);
  const niitBase = Math.min(nii, magiExcess);
  const niitTax = roundCents(new Decimal(niitBase).times(new Decimal(String(cfg.fed_niit_rate))));

  const fedTotalTax = fedIncomeTaxAfterCredits + addlMedicareTax + niitTax;

  const oasdiCap = cfg.oasdi_wage_base_cents;
  const oasdiRate = new Decimal(String(cfg.oasdi_rate));
  const userOasdiTax = roundCents(
    new Decimal(Math.min(Math.max(0, inp.user_oasdi_wages_cents), oasdiCap)).times(oasdiRate),
  );
  const spouseOasdiTax = roundCents(
    new Decimal(Math.min(Math.max(0, inp.spouse_oasdi_wages_cents), oasdiCap)).times(oasdiRate),
  );
  const totalOasdiTax = userOasdiTax + spouseOasdiTax;
  const excessOasdi = Math.max(0, inp.oasdi_withheld_cents - totalOasdiTax);

  const medicareRate = new Decimal(String(cfg.medicare_rate));
  const baseMedicareTax = roundCents(new Decimal(combinedMedicareWages).times(medicareRate));
  const totalMedicareTax = baseMedicareTax + addlMedicareTax;

  const fedBalanceDue = fedTotalTax - inp.fed_withheld_cents - excessOasdi;

  let evalStates: string[];
  if (inp.active_states === null) {
    evalStates = ['CA', 'NY'];
  } else {
    const seen = new Set<string>();
    evalStates = [];
    for (const raw of inp.active_states) {
      const code = normalizeStateCode(raw);
      if (code !== null && !seen.has(code)) {
        seen.add(code);
        evalStates.push(code);
      }
    }
  }

  let effectiveResident = normalizeStateCode(inp.resident_state);
  if (effectiveResident === null && evalStates.length === 1) {
    effectiveResident = evalStates[0] ?? null;
  } else if (effectiveResident === null && evalStates.includes('CA')) {
    effectiveResident = 'CA';
  }

  const nyActive = evalStates.includes('NY');
  const caActive = evalStates.includes('CA');
  const customCfgs = inp.custom_state_configs ?? {};
  const stWagesMap = { ...(inp.state_wages_cents ?? {}) };
  const stWhMap = { ...(inp.state_withheld_cents ?? {}) };

  // --- New York (IT-203 Non-Resident) ---
  const nyAgi = fedAgi - inp.us_treasury_interest_cents;
  const nyStdDed = cfg.ny_std_deduction_cents;
  const nyBaseTaxable = nyAgi > 0 ? Math.max(0, nyAgi - nyStdDed) : 0;
  const nyProgTaxDec = nyActive ? applyBrackets(nyBaseTaxable, cfg.ny_brackets) : ZERO;
  const nyRecaptureDec = nyActive
    ? computeNyRecapture(
        nyAgi,
        nyBaseTaxable,
        cfg.ny_brackets,
        cfg.ny_recapture_agi_threshold_cents,
      )
    : ZERO;
  const nyProgTax = roundCents(nyProgTaxDec);
  const nyRecaptureTax = roundCents(nyRecaptureDec);
  const nyBaseTotalTaxDec = nyProgTaxDec.plus(nyRecaptureDec);
  const nyBaseTotalTax = roundCents(nyBaseTotalTaxDec);

  let nyIncomePct: DecimalValue;
  if (nyActive && nyAgi > 0 && inp.ny_sourced_wages_cents > 0) {
    nyIncomePct = Decimal.min(
      ONE,
      Decimal.max(ZERO, new Decimal(inp.ny_sourced_wages_cents).div(new Decimal(nyAgi))),
    );
  } else {
    nyIncomePct = ZERO;
  }
  const nyTotalTax = nyActive ? roundCents(nyBaseTotalTaxDec.times(nyIncomePct)) : 0;
  const nyWhEffective = nyActive ? inp.ny_withheld_cents : 0;
  const nyBalanceDue = nyTotalTax - nyWhEffective;

  // --- California (Resident + Schedule S OSTC + CASDI) ---
  const caCapLimit = Number(cfg.ca_cap_loss_limit_cents ?? capLossLimit);
  const [caNetCapAgi, caRemCf] = computeCapitalGains(
    inp.short_term_cap_gain_cents,
    inp.long_term_cap_gain_cents,
    inp.ca_cap_loss_carryforward_cents,
    caCapLimit,
  );
  const capGainDiff = caNetCapAgi - fedNetCapAgi;
  const hsaAddback = inp.hsa_fed_exempt_contrib_cents + inp.hsa_earnings_cents;
  const caAgi =
    fedAgi -
    inp.us_treasury_interest_cents +
    inp.tax_exempt_interest_cents +
    hsaAddback +
    inp.ca_commuter_addback_cents +
    capGainDiff +
    inp.manual_ca_adjustment_cents;
  const caStdDed = cfg.ca_std_deduction_cents;
  const caTaxable = caActive ? Math.max(0, caAgi - caStdDed) : 0;
  const caScheduleYTax = caActive ? roundCents(applyBrackets(caTaxable, cfg.ca_brackets)) : 0;

  const baseExemption = cfg.ca_personal_exemption_credit_cents;
  const phaseoutAgi = cfg.ca_exemption_phaseout_agi_cents;
  const stepCents = cfg.ca_exemption_step_cents;
  const reductionPerStep = cfg.ca_exemption_reduction_per_step_cents;
  let caExemptionCredit: number;
  if (fedAgi > phaseoutAgi) {
    const steps = Math.floor((fedAgi - phaseoutAgi + stepCents - 1) / stepCents);
    caExemptionCredit = Math.max(0, baseExemption - steps * reductionPerStep);
  } else {
    caExemptionCredit = baseExemption;
  }

  const caRegularAfterExemption = caActive ? Math.max(0, caScheduleYTax - caExemptionCredit) : 0;
  const mhstBase = caActive ? Math.max(0, caTaxable - cfg.ca_mental_health_threshold_cents) : 0;
  const caMhst = caActive
    ? roundCents(new Decimal(mhstBase).times(new Decimal(String(cfg.ca_mental_health_rate))))
    : 0;
  const caTaxBeforeOstc = caRegularAfterExemption + caMhst;

  const doubleTaxed =
    caActive && nyActive
      ? Math.min(Math.max(0, inp.ny_sourced_wages_cents), Math.max(0, caAgi))
      : 0;
  let nyTaxOnDoubleTaxed = 0;
  let caPropTax = 0;
  let caOstc = 0;
  if (doubleTaxed > 0 && caAgi > 0 && nyTotalTax > 0 && inp.ny_sourced_wages_cents > 0) {
    const nyTaxOnDoubleTaxedDec = new Decimal(nyTotalTax)
      .times(new Decimal(doubleTaxed))
      .div(new Decimal(inp.ny_sourced_wages_cents));
    const caPropTaxDec = new Decimal(caTaxBeforeOstc)
      .times(new Decimal(doubleTaxed))
      .div(new Decimal(caAgi));
    nyTaxOnDoubleTaxed = roundCents(nyTaxOnDoubleTaxedDec);
    caPropTax = roundCents(caPropTaxDec);
    caOstc = Math.min(
      roundCents(Decimal.min(nyTaxOnDoubleTaxedDec, caPropTaxDec)),
      caTaxBeforeOstc,
    );
  }

  const caTotalTax = caActive ? Math.max(0, caTaxBeforeOstc - caOstc) : 0;
  const caWhEffective = caActive ? inp.ca_withheld_cents : 0;
  const caBalanceDue = caTotalTax - caWhEffective;

  const casdiRate = new Decimal(String(cfg.ca_sdi_rate));
  const userCasdiTax = caActive
    ? roundCents(new Decimal(Math.max(0, inp.user_casdi_wages_cents)).times(casdiRate))
    : 0;
  const spouseCasdiTax = caActive
    ? roundCents(new Decimal(Math.max(0, inp.spouse_casdi_wages_cents)).times(casdiRate))
    : 0;
  const totalCasdiTax = userCasdiTax + spouseCasdiTax;
  const casdiWhEffective = caActive ? inp.casdi_withheld_cents : 0;

  const nyPayload: NewYorkTaxResult = {
    state_code: 'NY',
    state_name: 'New York',
    role: effectiveResident === 'NY' ? 'resident' : 'non_resident',
    engine_type: 'built_in',
    has_income_tax: true,
    needs_configuration: false,
    agi_cents: nyAgi,
    ny_sourced_wages_cents: inp.ny_sourced_wages_cents,
    std_deduction_cents: nyStdDed,
    taxable_income_cents: nyBaseTaxable,
    base_taxable_income_cents: nyBaseTaxable,
    progressive_tax_cents: nyProgTax,
    recapture_tax_cents: nyRecaptureTax,
    base_total_tax_cents: nyBaseTotalTax,
    ny_income_pct: nyIncomePct.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6),
    total_tax_cents: nyTotalTax,
    withheld_cents: nyWhEffective,
    balance_due_cents: nyBalanceDue,
    notes: 'Built-in New York Form IT-203 progressive engine',
  };

  const caPayload: CaliforniaTaxResult = {
    state_code: 'CA',
    state_name: 'California',
    role: effectiveResident === 'CA' ? 'resident' : 'non_resident',
    engine_type: 'built_in',
    has_income_tax: true,
    needs_configuration: false,
    agi_cents: caAgi,
    cap_gain_in_agi_cents: caNetCapAgi,
    cap_loss_diff_cents: capGainDiff,
    remaining_cap_loss_carryforward_cents: caRemCf,
    hsa_addback_cents: hsaAddback,
    ca_commuter_addback_cents: inp.ca_commuter_addback_cents,
    std_deduction_cents: caStdDed,
    taxable_income_cents: caTaxable,
    schedule_y_tax_cents: caScheduleYTax,
    personal_exemption_base_cents: baseExemption,
    personal_exemption_credit_cents: caExemptionCredit,
    regular_tax_after_exemption_cents: caRegularAfterExemption,
    mental_health_tax_cents: caMhst,
    tax_before_ostc_cents: caTaxBeforeOstc,
    double_taxed_income_cents: doubleTaxed,
    ostc_ny_tax_on_double_taxed_cents: nyTaxOnDoubleTaxed,
    ostc_ca_proportional_tax_cents: caPropTax,
    ostc_cents: caOstc,
    total_tax_cents: caTotalTax,
    casdi_tax_cents: totalCasdiTax,
    casdi_withheld_cents: casdiWhEffective,
    withheld_cents: caWhEffective,
    balance_due_cents: caBalanceDue,
    notes: 'Built-in California Form 540 + Schedule S OSTC engine',
  };

  const statesOut: Record<string, AnyStateTaxResult> = {};
  const filingStatusStr = String(cfg.filing_status || 'mfj');
  for (const st of evalStates) {
    if (st === 'CA') {
      statesOut.CA = caPayload;
    } else if (st === 'NY') {
      statesOut.NY = nyPayload;
    } else {
      const stRole: StateRole = st === effectiveResident ? 'resident' : 'non_resident';
      let stAgiCents: number;
      if (stRole === 'resident') {
        stAgiCents =
          fedAgi > 0
            ? Math.max(0, fedAgi - inp.us_treasury_interest_cents)
            : Math.max(0, Math.trunc(stWagesMap[st] ?? 0));
      } else {
        stAgiCents = Math.max(0, Math.trunc(stWagesMap[st] ?? 0));
      }
      const sdiWagesCents = Math.max(0, Math.trunc(stWagesMap[st] ?? stAgiCents));
      const generic = computeGenericStateTax(
        stAgiCents / 100,
        filingStatusStr,
        st,
        customCfgs[st],
        { sdiWages: sdiWagesCents / 100 },
      );
      const stTotalTaxCents = roundCents(new Decimal(String(generic.total_tax)).times(HUNDRED));
      const stIncTaxCents = roundCents(new Decimal(String(generic.income_tax)).times(HUNDRED));
      const stSdiCents = roundCents(new Decimal(String(generic.sdi_tax)).times(HUNDRED));
      const stStdDedCents = roundCents(
        new Decimal(String(generic.standard_deduction)).times(HUNDRED),
      );
      const stTaxableCents = roundCents(new Decimal(String(generic.taxable_income)).times(HUNDRED));
      const stWhCents = Math.max(0, Math.trunc(stWhMap[st] ?? 0));
      const genericPayload: GenericStateTaxResult = {
        state_code: st,
        state_name: generic.state_name,
        role: stRole,
        engine_type: generic.engine_type,
        has_income_tax: generic.has_income_tax,
        needs_configuration: generic.needs_configuration,
        agi_cents: stAgiCents,
        std_deduction_cents: stStdDedCents,
        taxable_income_cents: stTaxableCents,
        income_tax_cents: stIncTaxCents,
        sdi_tax_cents: stSdiCents,
        total_tax_cents: stTotalTaxCents,
        withheld_cents: stWhCents,
        balance_due_cents: stTotalTaxCents - stWhCents,
        effective_rate: generic.effective_rate,
        marginal_rate: generic.marginal_rate,
        notes: generic.notes,
      };
      statesOut[st] = genericPayload;
    }
  }

  let statesTaxSum = 0;
  let statesWithheldSum = 0;
  for (const s of Object.values(statesOut)) {
    statesTaxSum += s.total_tax_cents;
    statesWithheldSum += s.withheld_cents;
  }

  const totalIncomeTax = fedTotalTax + statesTaxSum;
  const totalWithheld = inp.fed_withheld_cents + excessOasdi + statesWithheldSum;

  const out: AnnualTaxesResult = {
    tax_year: inp.tax_year,
    filing_status: filingStatusStr,
    active_states: evalStates,
    resident_state: effectiveResident,
    federal: {
      wages_cents: fedWages,
      taxable_interest_cents: taxableInterest,
      us_treasury_interest_cents: inp.us_treasury_interest_cents,
      tax_exempt_interest_cents: inp.tax_exempt_interest_cents,
      ordinary_dividends_cents: totalDividends,
      qualified_dividends_cents: qualifiedDividends,
      non_qualified_dividends_cents: nonQualifiedDividends,
      short_term_cap_gain_cents: inp.short_term_cap_gain_cents,
      long_term_cap_gain_cents: inp.long_term_cap_gain_cents,
      cap_loss_carryforward_used_cents: Math.max(0, inp.fed_cap_loss_carryforward_cents),
      net_cap_gain_in_agi_cents: fedNetCapAgi,
      remaining_cap_loss_carryforward_cents: fedRemCf,
      agi_cents: fedAgi,
      std_deduction_cents: fedStdDed,
      taxable_income_cents: fedTaxable,
      ordinary_taxable_income_cents: fedOrdinaryTaxable,
      preferential_income_cents: fedPreferential,
      ordinary_tax_cents: fedOrdinaryTax,
      ltcg_tax_cents: fedLtcgTax,
      regular_tax_before_credits_cents: fedRegularTax,
      foreign_tax_credit_applied_cents: fedFtc,
      income_tax_after_credits_cents: fedIncomeTaxAfterCredits,
      addl_medicare_wages_cents: combinedMedicareWages,
      addl_medicare_tax_cents: addlMedicareTax,
      nii_cents: nii,
      niit_base_cents: niitBase,
      niit_tax_cents: niitTax,
      total_tax_cents: fedTotalTax,
      withheld_cents: inp.fed_withheld_cents,
      excess_oasdi_credit_cents: excessOasdi,
      balance_due_cents: fedBalanceDue,
    },
    payroll: {
      oasdi_wage_base_cents: oasdiCap,
      user_oasdi_wages_cents: inp.user_oasdi_wages_cents,
      spouse_oasdi_wages_cents: inp.spouse_oasdi_wages_cents,
      user_oasdi_tax_cents: userOasdiTax,
      spouse_oasdi_tax_cents: spouseOasdiTax,
      total_oasdi_tax_cents: totalOasdiTax,
      oasdi_withheld_cents: inp.oasdi_withheld_cents,
      excess_oasdi_withheld_cents: excessOasdi,
      user_medicare_wages_cents: inp.user_medicare_wages_cents,
      spouse_medicare_wages_cents: inp.spouse_medicare_wages_cents,
      combined_medicare_wages_cents: combinedMedicareWages,
      base_medicare_tax_cents: baseMedicareTax,
      addl_medicare_tax_cents: addlMedicareTax,
      total_medicare_tax_cents: totalMedicareTax,
      medicare_withheld_cents: inp.medicare_withheld_cents,
      medicare_withholding_diff_cents: inp.medicare_withheld_cents - totalMedicareTax,
      user_casdi_wages_cents: caActive ? inp.user_casdi_wages_cents : 0,
      spouse_casdi_wages_cents: caActive ? inp.spouse_casdi_wages_cents : 0,
      user_casdi_tax_cents: userCasdiTax,
      spouse_casdi_tax_cents: spouseCasdiTax,
      total_casdi_tax_cents: totalCasdiTax,
      casdi_withheld_cents: casdiWhEffective,
      casdi_withholding_diff_cents: casdiWhEffective - totalCasdiTax,
    },
    states: statesOut,
    combined: {
      total_income_tax_cents: totalIncomeTax,
      total_withheld_cents: totalWithheld,
      total_balance_due_cents: totalIncomeTax - totalWithheld,
    },
  };

  if (caActive) {
    out.california = caPayload;
  }
  if (nyActive) {
    out.new_york = nyPayload;
  }
  return out;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

function parseDateIso(val: unknown): string | null {
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  }
  if (typeof val === 'string' && val.length >= 10) {
    const head = val.slice(0, 10);
    if (!ISO_DATE_RE.test(head)) return null;
    const [y, m, d] = head.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m! - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return head;
  }
  return null;
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function quarterlyDueDates(taxYear: number): [string, string, string, string] {
  return [
    isoDate(taxYear, 4, 15),
    isoDate(taxYear, 6, 15),
    isoDate(taxYear, 9, 15),
    isoDate(taxYear + 1, 1, 15),
  ];
}

function paymentQuarter(
  paymentDateIso: string,
  dueDates: readonly [string, string, string, string],
): number {
  for (let idx = 0; idx < 4; idx++) {
    if (paymentDateIso <= dueDates[idx]!) {
      return idx + 1;
    }
  }
  return 4;
}

interface QuarterBackfillInput {
  quarter: number;
  periodRequiredCents: number;
  requiredCumulativeCents: number;
  periodCreditCents: number;
  creditedCumulativeCents: number;
}

interface QuarterBackfillPassResult {
  rawCumulativeShortfalls: Record<number, number>;
  postBackfillCumulativeShortfalls: Record<number, number>;
  remainingPeriodDeficits: Record<number, number>;
  backfilledCents: Record<number, number>;
  backfilledBy: Record<number, QuarterBackfillAllocation[]>;
  backfillAppliedToPriorCents: Record<number, number>;
}

function runQuarterlyBackfillPass(
  rows: readonly QuarterBackfillInput[],
): QuarterBackfillPassResult {
  const rawCumulativeShortfalls: Record<number, number> = {};
  const backfilledCents: Record<number, number> = {};
  const backfilledBy: Record<number, QuarterBackfillAllocation[]> = {};
  const backfillAppliedToPriorCents: Record<number, number> = {};

  for (const row of rows) {
    rawCumulativeShortfalls[row.quarter] = Math.max(
      0,
      row.requiredCumulativeCents - row.creditedCumulativeCents,
    );
    backfilledCents[row.quarter] = 0;
    backfilledBy[row.quarter] = [];
    backfillAppliedToPriorCents[row.quarter] = 0;
  }

  let surplusCarry = 0;
  let openDeficits: { quarter: number; remaining: number }[] = [];

  for (const row of rows) {
    const q = row.quarter;
    const periodReq = row.periodRequiredCents;
    const available = surplusCarry + row.periodCreditCents;

    if (available >= periodReq) {
      let leftover = available - periodReq;
      surplusCarry = 0;

      for (const def of openDeficits) {
        if (leftover <= 0) break;
        if (def.remaining <= 0) continue;
        const applied = Math.min(leftover, def.remaining);
        if (applied > 0) {
          def.remaining -= applied;
          leftover -= applied;
          backfilledCents[def.quarter] = (backfilledCents[def.quarter] ?? 0) + applied;
          backfilledBy[def.quarter]!.push({ quarter: q, amount_cents: applied });
          backfillAppliedToPriorCents[q] = (backfillAppliedToPriorCents[q] ?? 0) + applied;
        }
      }

      openDeficits = openDeficits.filter((def) => def.remaining > 0);
      surplusCarry = leftover;
    } else {
      const deficit = periodReq - available;
      surplusCarry = 0;
      openDeficits.push({ quarter: q, remaining: deficit });
    }
  }

  const postBackfillCumulativeShortfalls: Record<number, number> = {};
  const remainingPeriodDeficits: Record<number, number> = {};
  for (const row of rows) {
    remainingPeriodDeficits[row.quarter] = 0;
  }
  for (const def of openDeficits) {
    remainingPeriodDeficits[def.quarter] =
      (remainingPeriodDeficits[def.quarter] ?? 0) + def.remaining;
  }
  for (const row of rows) {
    let remainingSum = 0;
    for (const def of openDeficits) {
      if (def.quarter <= row.quarter) {
        remainingSum += def.remaining;
      }
    }
    postBackfillCumulativeShortfalls[row.quarter] = remainingSum;
  }

  return {
    rawCumulativeShortfalls,
    postBackfillCumulativeShortfalls,
    remainingPeriodDeficits,
    backfilledCents,
    backfilledBy,
    backfillAppliedToPriorCents,
  };
}

function diffDaysIso(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split('-').map(Number);
  const [ty, tm, td] = toIso.split('-').map(Number);
  const fromMs = Date.UTC(fy!, fm! - 1, fd);
  const toMs = Date.UTC(ty!, tm! - 1, td);
  return Math.round((toMs - fromMs) / 86_400_000);
}

function calcDailyPenaltyCents(
  amountCents: number,
  annualRate: DecimalValue,
  days: number,
  daysInYear: number,
): number {
  if (amountCents <= 0 || days <= 0 || annualRate.lte(ZERO)) {
    return 0;
  }
  return roundCents(
    new Decimal(amountCents)
      .times(annualRate)
      .times(new Decimal(days))
      .div(new Decimal(daysInYear)),
  );
}

function getJurisdictionPenaltyRule(
  jur: string,
  cfg: TaxConfig,
): { rateStr: string; deMinimisCents: number; label: string } {
  if (jur === 'federal') {
    return {
      rateStr: String(cfg.fed_underpayment_penalty_rate ?? '0.07'),
      deMinimisCents: 100000,
      label: 'Federal ($1,000)',
    };
  }
  if (jur === 'california') {
    return {
      rateStr: String(cfg.ca_underpayment_penalty_rate ?? '0.07'),
      deMinimisCents: 50000,
      label: 'California ($500)',
    };
  }
  if (jur === 'new_york') {
    return {
      rateStr: String(cfg.ny_underpayment_penalty_rate ?? '0.075'),
      deMinimisCents: 30000,
      label: 'New York ($300)',
    };
  }
  return {
    rateStr: String(cfg.default_state_underpayment_penalty_rate ?? '0.07'),
    deMinimisCents: 50000,
    label: `${jur} ($500)`,
  };
}

interface PenaltyPerQuarterResult {
  penalty_saved_cents: number;
  penalty_accrued_cents: number;
  penalty_if_unpaid_cents: number;
  penalty_days_saved: number;
}

function computePenaltyMetricsForSchedule(opts: {
  taxYear: number;
  dueDates: readonly [string, string, string, string];
  asOfDateIso: string;
  annualRateStr: string;
  isExempt: boolean;
  backfill: QuarterBackfillPassResult;
}): {
  byQuarter: Record<number, PenaltyPerQuarterResult>;
  totalSavedCents: number;
  totalAccruedCents: number;
  totalIfUnpaidCents: number;
} {
  const { taxYear, dueDates, asOfDateIso, annualRateStr, isExempt, backfill } = opts;
  const filingDueDate = isoDate(taxYear + 1, 4, 15);
  const daysInYear = Math.max(365, diffDaysIso(dueDates[0], filingDueDate));
  const rateDec = new Decimal(annualRateStr);

  const byQuarter: Record<number, PenaltyPerQuarterResult> = {};
  let totalSavedCents = 0;
  let totalAccruedCents = 0;
  let totalIfUnpaidCents = 0;

  for (let q = 1; q <= 4; q++) {
    if (isExempt) {
      byQuarter[q] = {
        penalty_saved_cents: 0,
        penalty_accrued_cents: 0,
        penalty_if_unpaid_cents: 0,
        penalty_days_saved: 0,
      };
      continue;
    }

    const due = dueDates[q - 1]!;
    const openDeficit = backfill.remainingPeriodDeficits[q] ?? 0;
    const effectivePayDate = due >= asOfDateIso ? due : asOfDateIso;
    const daysSaved =
      openDeficit > 0 ? Math.max(0, diffDaysIso(effectivePayDate, filingDueDate)) : 0;
    const cappedAsOf = asOfDateIso < filingDueDate ? asOfDateIso : filingDueDate;
    const daysAccruedOnOpen =
      openDeficit > 0 && due < asOfDateIso ? Math.max(0, diffDaysIso(due, cappedAsOf)) : 0;

    const penaltySaved = calcDailyPenaltyCents(openDeficit, rateDec, daysSaved, daysInYear);
    let penaltyAccrued = calcDailyPenaltyCents(openDeficit, rateDec, daysAccruedOnOpen, daysInYear);

    const allocations = backfill.backfilledBy[q] ?? [];
    for (const alloc of allocations) {
      const cureDue = dueDates[alloc.quarter - 1]!;
      const cappedCureDue = cureDue < filingDueDate ? cureDue : filingDueDate;
      const lateDays = Math.max(0, diffDaysIso(due, cappedCureDue));
      penaltyAccrued += calcDailyPenaltyCents(alloc.amount_cents, rateDec, lateDays, daysInYear);
    }

    const penaltyIfUnpaid = penaltyAccrued + penaltySaved;
    byQuarter[q] = {
      penalty_saved_cents: penaltySaved,
      penalty_accrued_cents: penaltyAccrued,
      penalty_if_unpaid_cents: penaltyIfUnpaid,
      penalty_days_saved: daysSaved,
    };
    totalSavedCents += penaltySaved;
    totalAccruedCents += penaltyAccrued;
    totalIfUnpaidCents += penaltyIfUnpaid;
  }

  return {
    byQuarter,
    totalSavedCents,
    totalAccruedCents,
    totalIfUnpaidCents,
  };
}

function buildModePlan(opts: {
  annualTargetCents: number;
  ruleUsed: string;
  weights: readonly string[];
  dueDates: readonly [string, string, string, string];
  totalWithheldCents: number;
  directByQuarter: Record<number, number>;
  asOfDateIso: string;
  taxYear?: number;
  penaltyRateStr?: string;
  penaltyExempt?: boolean;
}): { plan: QuarterlyModePlan; backfill: QuarterBackfillPassResult } {
  const {
    annualTargetCents,
    ruleUsed,
    weights,
    dueDates,
    totalWithheldCents,
    directByQuarter,
    asOfDateIso,
    taxYear,
    penaltyRateStr,
    penaltyExempt,
  } = opts;

  const remainingQuarters: number[] = [];
  for (let idx = 0; idx < 4; idx++) {
    if (dueDates[idx]! >= asOfDateIso) {
      remainingQuarters.push(idx + 1);
    }
  }
  const nextUnpaidQuarter = remainingQuarters.length > 0 ? remainingQuarters[0]! : null;

  let totalDirectPaid = 0;
  for (const val of Object.values(directByQuarter)) {
    totalDirectPaid += val;
  }
  const annualRemainingShortfall = Math.max(
    0,
    annualTargetCents - (totalWithheldCents + totalDirectPaid),
  );
  const evenSplit =
    remainingQuarters.length > 0
      ? roundCents(new Decimal(annualRemainingShortfall).div(new Decimal(remainingQuarters.length)))
      : 0;

  interface BaseQuarterData {
    quarter: number;
    due_date: string;
    weight: string;
    is_past_due: boolean;
    is_remaining: boolean;
    period_required_cents: number;
    required_cumulative_cents: number;
    withholding_period_cents: number;
    withholding_cumulative_cents: number;
    direct_payments_period_cents: number;
    direct_payments_cumulative_cents: number;
    credited_cumulative_cents: number;
    cumulative_overpayment_cents: number;
  }

  const baseQuarters: BaseQuarterData[] = [];
  const backfillInputs: QuarterBackfillInput[] = [];
  let cumWeight = ZERO;
  let prevReqCum = 0;
  let prevWhCum = 0;
  let cumDirect = 0;

  for (let idx = 1; idx <= 4; idx++) {
    const weightStr = String(weights[idx - 1]);
    const weightDec = new Decimal(weightStr);
    cumWeight = cumWeight.plus(weightDec);
    const reqCum = roundCents(new Decimal(annualTargetCents).times(cumWeight));
    const periodReq = reqCum - prevReqCum;
    prevReqCum = reqCum;

    const whCum = roundCents(
      new Decimal(totalWithheldCents).times(new Decimal(idx)).div(new Decimal(4)),
    );
    const whPeriod = whCum - prevWhCum;
    prevWhCum = whCum;

    const directPeriod = directByQuarter[idx] ?? 0;
    cumDirect += directPeriod;
    const creditedCum = whCum + cumDirect;

    const overpaymentCum = Math.max(0, creditedCum - reqCum);
    const due = dueDates[idx - 1]!;
    const isPastDue = due < asOfDateIso;
    const isRemaining = due >= asOfDateIso;

    baseQuarters.push({
      quarter: idx,
      due_date: due,
      weight: weightStr,
      is_past_due: isPastDue,
      is_remaining: isRemaining,
      period_required_cents: periodReq,
      required_cumulative_cents: reqCum,
      withholding_period_cents: whPeriod,
      withholding_cumulative_cents: whCum,
      direct_payments_period_cents: directPeriod,
      direct_payments_cumulative_cents: cumDirect,
      credited_cumulative_cents: creditedCum,
      cumulative_overpayment_cents: overpaymentCum,
    });

    backfillInputs.push({
      quarter: idx,
      periodRequiredCents: periodReq,
      requiredCumulativeCents: reqCum,
      periodCreditCents: whPeriod + directPeriod,
      creditedCumulativeCents: creditedCum,
    });
  }

  const backfill = runQuarterlyBackfillPass(backfillInputs);
  const penaltyCalc =
    taxYear !== undefined && penaltyRateStr !== undefined
      ? computePenaltyMetricsForSchedule({
          taxYear,
          dueDates,
          asOfDateIso,
          annualRateStr: penaltyRateStr,
          isExempt: Boolean(penaltyExempt),
          backfill,
        })
      : null;

  const quarters: QuarterlyInstallmentRow[] = [];
  let nextCatchup = 0;

  for (const base of baseQuarters) {
    const q = base.quarter;
    const rawShortfall = backfill.rawCumulativeShortfalls[q]!;
    const postShortfall = backfill.postBackfillCumulativeShortfalls[q]!;

    let status: QuarterStatus;
    if (rawShortfall === 0) {
      status = 'covered';
    } else if (postShortfall === 0) {
      status = 'backfilled';
    } else if (base.is_past_due) {
      status = 'past_due_shortfall';
    } else {
      status = 'upcoming';
    }

    if (q === nextUnpaidQuarter) {
      nextCatchup = postShortfall;
    }

    const qPen = penaltyCalc?.byQuarter[q];

    quarters.push({
      quarter: base.quarter,
      due_date: base.due_date,
      weight: base.weight,
      is_past_due: base.is_past_due,
      is_remaining: base.is_remaining,
      period_required_cents: base.period_required_cents,
      required_cumulative_cents: base.required_cumulative_cents,
      withholding_period_cents: base.withholding_period_cents,
      withholding_cumulative_cents: base.withholding_cumulative_cents,
      direct_payments_period_cents: base.direct_payments_period_cents,
      direct_payments_cumulative_cents: base.direct_payments_cumulative_cents,
      credited_cumulative_cents: base.credited_cumulative_cents,
      cumulative_shortfall_cents: postShortfall,
      raw_cumulative_shortfall_cents: rawShortfall,
      backfilled_cents: backfill.backfilledCents[q]!,
      backfilled_by: backfill.backfilledBy[q]!,
      backfill_applied_to_prior_cents: backfill.backfillAppliedToPriorCents[q]!,
      cumulative_overpayment_cents: base.cumulative_overpayment_cents,
      cumulative_catchup_cents: base.is_remaining ? postShortfall : 0,
      even_remaining_split_cents: base.is_remaining ? evenSplit : 0,
      ...(qPen
        ? {
            penalty_saved_cents: qPen.penalty_saved_cents,
            penalty_accrued_cents: qPen.penalty_accrued_cents,
            penalty_if_unpaid_cents: qPen.penalty_if_unpaid_cents,
            penalty_days_saved: qPen.penalty_days_saved,
          }
        : {}),
      status,
    });
  }

  return {
    plan: {
      annual_target_cents: annualTargetCents,
      rule_used: ruleUsed,
      annual_remaining_shortfall_cents: annualRemainingShortfall,
      next_unpaid_quarter: nextUnpaidQuarter,
      cumulative_catchup_cents: nextCatchup,
      remaining_quarters: remainingQuarters,
      even_remaining_split_cents: evenSplit,
      quarters,
    },
    backfill,
  };
}

function annualizeEventsToTaxInput(
  taxYear: number,
  events: readonly Record<string, unknown>[],
  periodEndIso: string,
  factor: DecimalValue,
): TaxInput {
  const totals = {
    user_fed_wages_cents: 0,
    spouse_fed_wages_cents: 0,
    user_medicare_wages_cents: 0,
    spouse_medicare_wages_cents: 0,
    user_casdi_wages_cents: 0,
    spouse_casdi_wages_cents: 0,
    ny_sourced_wages_cents: 0,
    ordinary_interest_cents: 0,
    us_treasury_interest_cents: 0,
    tax_exempt_interest_cents: 0,
    ordinary_dividends_cents: 0,
    qualified_dividends_cents: 0,
    short_term_cap_gain_cents: 0,
    long_term_cap_gain_cents: 0,
    hsa_fed_exempt_contrib_cents: 0,
    hsa_earnings_cents: 0,
    ca_commuter_addback_cents: 0,
  };
  const periodStartIso = isoDate(taxYear, 1, 1);

  for (const ev of events) {
    const evDateIso = parseDateIso(ev.event_date ?? ev.date);
    if (evDateIso === null || evDateIso < periodStartIso || evDateIso > periodEndIso) {
      continue;
    }
    const amt = Number(ev.amount_cents || 0);
    const cat = String(ev.category || ev.income_type || 'wages').toLowerCase();
    const owner = String(ev.owner || 'user').toLowerCase();

    if (WAGE_EVENT_CATEGORIES.has(cat)) {
      const taxableFica = ev.taxable_fica === undefined ? true : Boolean(ev.taxable_fica);
      const taxableCasdi = ev.taxable_casdi === undefined ? false : Boolean(ev.taxable_casdi);
      if (owner === 'spouse') {
        totals.spouse_fed_wages_cents += amt;
        if (taxableFica) totals.spouse_medicare_wages_cents += amt;
        if (taxableCasdi) totals.spouse_casdi_wages_cents += amt;
      } else {
        totals.user_fed_wages_cents += amt;
        if (taxableFica) totals.user_medicare_wages_cents += amt;
        if (taxableCasdi) totals.user_casdi_wages_cents += amt;
      }

      if (ev.ny_sourced_cents !== undefined && ev.ny_sourced_cents !== null) {
        totals.ny_sourced_wages_cents += Number(ev.ny_sourced_cents);
      } else if (ev.ny_allocation_pct !== undefined && ev.ny_allocation_pct !== null) {
        totals.ny_sourced_wages_cents += roundCents(
          new Decimal(amt).times(new Decimal(String(ev.ny_allocation_pct))),
        );
      } else if (ev.taxable_ny) {
        totals.ny_sourced_wages_cents += amt;
      }
    } else if (cat === 'interest' || cat === 'ordinary_interest') {
      totals.ordinary_interest_cents += amt;
    } else if (cat === 'us_treasury_interest') {
      totals.us_treasury_interest_cents += amt;
    } else if (cat === 'tax_exempt_interest') {
      totals.tax_exempt_interest_cents += amt;
    } else if (cat === 'ordinary_dividends') {
      totals.ordinary_dividends_cents += amt;
    } else if (cat === 'qualified_dividends') {
      totals.qualified_dividends_cents += amt;
      totals.ordinary_dividends_cents += amt;
    } else if (cat === 'short_term_cap_gain') {
      totals.short_term_cap_gain_cents += amt;
    } else if (cat === 'long_term_cap_gain') {
      totals.long_term_cap_gain_cents += amt;
    } else if (cat === 'hsa_addback') {
      totals.hsa_fed_exempt_contrib_cents += amt;
    } else if (cat === 'hsa_earnings') {
      totals.hsa_earnings_cents += amt;
    } else if (cat === 'ca_commuter_addback') {
      totals.ca_commuter_addback_cents += amt;
    }
  }

  return {
    tax_year: taxYear,
    user_fed_wages_cents: roundCents(new Decimal(totals.user_fed_wages_cents).times(factor)),
    spouse_fed_wages_cents: roundCents(new Decimal(totals.spouse_fed_wages_cents).times(factor)),
    user_medicare_wages_cents: roundCents(
      new Decimal(totals.user_medicare_wages_cents).times(factor),
    ),
    spouse_medicare_wages_cents: roundCents(
      new Decimal(totals.spouse_medicare_wages_cents).times(factor),
    ),
    user_casdi_wages_cents: roundCents(new Decimal(totals.user_casdi_wages_cents).times(factor)),
    spouse_casdi_wages_cents: roundCents(
      new Decimal(totals.spouse_casdi_wages_cents).times(factor),
    ),
    ny_sourced_wages_cents: roundCents(new Decimal(totals.ny_sourced_wages_cents).times(factor)),
    ordinary_interest_cents: roundCents(new Decimal(totals.ordinary_interest_cents).times(factor)),
    us_treasury_interest_cents: roundCents(
      new Decimal(totals.us_treasury_interest_cents).times(factor),
    ),
    tax_exempt_interest_cents: roundCents(
      new Decimal(totals.tax_exempt_interest_cents).times(factor),
    ),
    ordinary_dividends_cents: roundCents(
      new Decimal(totals.ordinary_dividends_cents).times(factor),
    ),
    qualified_dividends_cents: roundCents(
      new Decimal(totals.qualified_dividends_cents).times(factor),
    ),
    short_term_cap_gain_cents: roundCents(
      new Decimal(totals.short_term_cap_gain_cents).times(factor),
    ),
    long_term_cap_gain_cents: roundCents(
      new Decimal(totals.long_term_cap_gain_cents).times(factor),
    ),
    hsa_fed_exempt_contrib_cents: roundCents(
      new Decimal(totals.hsa_fed_exempt_contrib_cents).times(factor),
    ),
    hsa_earnings_cents: roundCents(new Decimal(totals.hsa_earnings_cents).times(factor)),
    ca_commuter_addback_cents: roundCents(
      new Decimal(totals.ca_commuter_addback_cents).times(factor),
    ),
  };
}

function buildScheduleAi(opts: {
  taxYear: number;
  jurisdiction: 'federal' | 'california' | 'new_york';
  weights: readonly string[];
  dueDates: readonly [string, string, string, string];
  asOfDateIso: string;
  penaltyRateStr: string;
  penaltyExempt: boolean;
  safeHarborQuarters: readonly QuarterlyInstallmentRow[];
  datedEvents: readonly Record<string, unknown>[] | null | undefined;
  cfg: TaxConfig;
}): { result: ScheduleAIResult; backfill: QuarterBackfillPassResult } {
  const {
    taxYear,
    jurisdiction,
    weights,
    dueDates,
    asOfDateIso,
    penaltyRateStr,
    penaltyExempt,
    safeHarborQuarters,
    datedEvents,
    cfg,
  } = opts;
  const hasEvents = Boolean(datedEvents && datedEvents.length > 0);
  const baseRows: {
    quarter: number;
    period_start: string;
    period_end: string;
    annualization_factor: string;
    annualized_agi_cents: number;
    annualized_total_tax_cents: number;
    cumulative_pct: string;
    annualized_cumulative_cents: number;
    effective_cumulative_cents: number;
    credited_cumulative_cents: number;
  }[] = [];
  const backfillInputs: QuarterBackfillInput[] = [];
  let cumWeight = ZERO;
  let prevEffectiveCum = 0;
  let prevCreditedCum = 0;

  for (const period of SCHEDULE_AI_PERIODS) {
    const qIdx = period.quarter;
    const periodStart = isoDate(taxYear, period.startMonth, period.startDay);
    const periodEnd = isoDate(taxYear, period.endMonth, period.endDay);
    cumWeight = cumWeight.plus(new Decimal(String(weights[qIdx - 1])));
    const cumPct = new Decimal('0.90').times(cumWeight);

    const shQ = safeHarborQuarters[qIdx - 1]!;
    let annAgi = 0;
    let annTax = 0;
    let annCum: number;

    if (hasEvents && datedEvents) {
      const annInp = annualizeEventsToTaxInput(taxYear, datedEvents, periodEnd, period.factor);
      const annRes = computeAnnualTaxes(annInp, cfg);
      const jurRes = annRes[jurisdiction]!;
      annAgi = jurRes.agi_cents;
      annTax = jurRes.total_tax_cents;
      annCum = roundCents(new Decimal(annTax).times(cumPct));
    } else {
      annCum = shQ.required_cumulative_cents;
    }

    const effectiveCum = Math.min(annCum, shQ.required_cumulative_cents);
    const creditedCum = shQ.credited_cumulative_cents;
    const periodEffectiveReq = effectiveCum - prevEffectiveCum;
    prevEffectiveCum = effectiveCum;
    const periodCredit = creditedCum - prevCreditedCum;
    prevCreditedCum = creditedCum;

    baseRows.push({
      quarter: qIdx,
      period_start: periodStart,
      period_end: periodEnd,
      annualization_factor: period.factorLabel,
      annualized_agi_cents: annAgi,
      annualized_total_tax_cents: annTax,
      cumulative_pct: cumPct.toFixed(4),
      annualized_cumulative_cents: annCum,
      effective_cumulative_cents: effectiveCum,
      credited_cumulative_cents: creditedCum,
    });

    backfillInputs.push({
      quarter: qIdx,
      periodRequiredCents: periodEffectiveReq,
      requiredCumulativeCents: effectiveCum,
      periodCreditCents: periodCredit,
      creditedCumulativeCents: creditedCum,
    });
  }

  const backfill = runQuarterlyBackfillPass(backfillInputs);
  const penaltyCalc = computePenaltyMetricsForSchedule({
    taxYear,
    dueDates,
    asOfDateIso,
    annualRateStr: penaltyRateStr,
    isExempt: penaltyExempt,
    backfill,
  });
  const quartersOut: ScheduleAIQuarterRow[] = baseRows.map((row) => {
    const qPen = penaltyCalc.byQuarter[row.quarter]!;
    return {
      ...row,
      cumulative_shortfall_cents: backfill.postBackfillCumulativeShortfalls[row.quarter]!,
      raw_cumulative_shortfall_cents: backfill.rawCumulativeShortfalls[row.quarter]!,
      backfilled_cents: backfill.backfilledCents[row.quarter]!,
      backfilled_by: backfill.backfilledBy[row.quarter]!,
      backfill_applied_to_prior_cents: backfill.backfillAppliedToPriorCents[row.quarter]!,
      penalty_saved_cents: qPen.penalty_saved_cents,
      penalty_accrued_cents: qPen.penalty_accrued_cents,
      penalty_if_unpaid_cents: qPen.penalty_if_unpaid_cents,
      penalty_days_saved: qPen.penalty_days_saved,
    };
  });

  return {
    result: {
      has_dated_events: hasEvents,
      quarters: quartersOut,
    },
    backfill,
  };
}

/**
 * Compute side-by-side Safe Harbor vs Projected Actual quarterly plans for Fed, CA, NY, and generic states.
 */
export function computeQuarterlyPlan(
  annualResult: AnnualTaxesResult,
  priorYear: PriorYearReturnRecord | Partial<PriorYearReturnRecord> | null,
  directPayments: readonly (EstimatedPaymentRecord | Partial<EstimatedPaymentRecord>)[],
  rawCfg: TaxConfig,
  opts: {
    asOfDate: string | Date;
    scheduleAi?: boolean;
    datedEvents?: Record<string, unknown>[] | null;
  },
): QuarterlyPlanResult {
  const cfg = validateTaxConfig(rawCfg);
  const asOfDateIso = parseDateIso(opts.asOfDate);
  if (asOfDateIso === null) {
    throw new Error(`Invalid asOfDate: ${String(opts.asOfDate)}`);
  }
  const scheduleAi = Boolean(opts.scheduleAi);
  const datedEvents = opts.datedEvents ?? null;

  const taxYear = Number(annualResult.tax_year);
  const dueDates = quarterlyDueDates(taxYear);

  const priorConfirmed = priorYear !== null && Boolean(priorYear.confirmed ?? true);
  const priorYearMissing = !priorConfirmed;
  const priorFedAgi = priorConfirmed && priorYear ? Number(priorYear.fed_agi_cents || 0) : 0;
  const hiThreshold = Number(
    cfg.prior_year_high_income_agi_cents ?? HIGH_INCOME_AGI_THRESHOLD_CENTS,
  );
  const hiPct = new Decimal(String(cfg.safe_harbor_high_income_pct ?? '1.10'));
  const priorPct = priorFedAgi > hiThreshold ? hiPct : new Decimal('1.00');

  const caAgi = Number(annualResult.california?.agi_cents ?? 0);
  const caHighIncomeThreshold = Number(cfg.ca_high_income_safe_harbor_agi_cents ?? 100000000);

  let activeStates: string[];
  if (Array.isArray(annualResult.active_states)) {
    activeStates = [];
    for (const entry of annualResult.active_states) {
      const code = normalizeStateCode(entry);
      if (code !== null) {
        activeStates.push(code);
      }
    }
  } else {
    activeStates = [];
    if (annualResult.california) activeStates.push('CA');
    if (annualResult.new_york) activeStates.push('NY');
  }

  const caHighIncomeRuleApplied = activeStates.includes('CA') && caAgi >= caHighIncomeThreshold;

  const directMap: Record<string, Record<number, number>> = {
    federal: { 1: 0, 2: 0, 3: 0, 4: 0 },
  };
  for (const st of activeStates) {
    directMap[legacyKeyForState(st)] = { 1: 0, 2: 0, 3: 0, 4: 0 };
  }

  for (const payment of directPayments) {
    const rawJur = String(payment.jurisdiction || '').trim();
    let jur: string;
    if (rawJur.toLowerCase() === 'federal') {
      jur = 'federal';
    } else {
      const stCode = jurisdictionToStateCode(rawJur);
      jur = stCode ? legacyKeyForState(stCode) : rawJur.toLowerCase();
    }
    const targetQuarters = directMap[jur];
    if (!targetQuarters) continue;
    const amount = Number(payment.amount_cents || 0);
    const pDate = parseDateIso(payment.payment_date);
    let q: number;
    if (pDate !== null) {
      q = paymentQuarter(pDate, dueDates);
    } else if (
      payment.quarter === 1 ||
      payment.quarter === 2 ||
      payment.quarter === 3 ||
      payment.quarter === 4
    ) {
      q = payment.quarter;
    } else {
      q = 4;
    }
    targetQuarters[q] = (targetQuarters[q] ?? 0) + amount;
  }

  const defaultStateWeights: readonly string[] = ['0.25', '0.25', '0.25', '0.25'];
  interface JurisdictionSpec {
    jur: string;
    stCode: string | null;
    priorTaxKey: string | null;
    weights: readonly string[];
    totalTaxCents: number;
    withheldCents: number;
  }

  const jurisdictionSpecs: JurisdictionSpec[] = [
    {
      jur: 'federal',
      stCode: null,
      priorTaxKey: 'fed_total_tax_cents',
      weights: cfg.fed_quarterly_weights,
      totalTaxCents: annualResult.federal.total_tax_cents,
      withheldCents:
        annualResult.federal.withheld_cents + (annualResult.federal.excess_oasdi_credit_cents ?? 0),
    },
  ];

  const statesMap = annualResult.states ?? {};
  const annualRecord = annualResult as unknown as Record<string, AnyStateTaxResult | undefined>;
  for (const st of activeStates) {
    const legKey = legacyKeyForState(st);
    const stData = statesMap[st] ?? annualRecord[legKey];
    let weights: readonly string[];
    let priorCol: string | null;
    if (st === 'CA') {
      weights = cfg.ca_quarterly_weights;
      priorCol = 'ca_total_tax_cents';
    } else if (st === 'NY') {
      weights = cfg.ny_quarterly_weights;
      priorCol = 'ny_total_tax_cents';
    } else {
      weights = defaultStateWeights;
      priorCol = null;
    }
    jurisdictionSpecs.push({
      jur: legKey,
      stCode: st,
      priorTaxKey: priorCol,
      weights,
      totalTaxCents: Number(stData?.total_tax_cents ?? 0),
      withheldCents: Number(stData?.withheld_cents ?? 0),
    });
  }

  const jurisdictionsOut: Record<string, JurisdictionQuarterlyPlan> = {};
  const statesQuarterlyOut: Record<string, JurisdictionQuarterlyPlan> = {};
  const stateReturnsJson =
    priorConfirmed && priorYear && priorYear.state_returns_json ? priorYear.state_returns_json : {};
  const priorRecord = priorYear as Record<string, unknown> | null;
  const filingDueDate = isoDate(taxYear + 1, 4, 15);
  let totalPenaltySavedCents = 0;
  let totalPenaltyAccruedCents = 0;
  let totalPenaltyIfUnpaidCents = 0;
  let totalAlreadyAvoidedCents = 0;
  let totalRemainingShortfallCents = 0;
  const jurisdictionsAtRisk: string[] = [];

  for (const spec of jurisdictionSpecs) {
    const {
      jur,
      stCode,
      priorTaxKey,
      weights,
      totalTaxCents: currTax,
      withheldCents: withheld,
    } = spec;
    const curr90 = roundCents(new Decimal(currTax).times(new Decimal('0.90')));

    let priorTax: number | null = null;
    if (priorConfirmed && priorRecord) {
      if (priorTaxKey && priorTaxKey in priorRecord && priorRecord[priorTaxKey] !== undefined) {
        priorTax = Number(priorRecord[priorTaxKey] || 0);
      } else if (stCode && stateReturnsJson && stCode in stateReturnsJson) {
        priorTax = Number(stateReturnsJson[stCode]?.total_tax_cents || 0);
      }
    }

    let shTarget: number;
    let shRule: string;
    if (jur === 'california' && caHighIncomeRuleApplied) {
      shTarget = curr90;
      shRule = 'ca_1m_90pct_current';
    } else if (priorYearMissing || priorTax === null) {
      shTarget = curr90;
      shRule = '90pct_current';
    } else {
      const priorTarget = roundCents(new Decimal(priorTax).times(priorPct));
      if (priorTarget <= curr90) {
        shTarget = priorTarget;
        shRule = priorPct.equals(new Decimal('1.10')) ? '110pct_prior' : '100pct_prior';
      } else {
        shTarget = curr90;
        shRule = '90pct_current';
      }
    }

    const penRule = getJurisdictionPenaltyRule(jur, cfg);
    const taxAfterWithholding = Math.max(0, currTax - withheld);
    const isExempt = currTax <= 0 || taxAfterWithholding < penRule.deMinimisCents;
    const exemptReason =
      currTax <= 0
        ? 'No tax due for jurisdiction'
        : isExempt
          ? `Balance due after withholding is below ${penRule.label} de minimis threshold`
          : null;

    const { plan: shPlan, backfill: shBackfill } = buildModePlan({
      annualTargetCents: shTarget,
      ruleUsed: shRule,
      weights,
      dueDates,
      totalWithheldCents: withheld,
      directByQuarter: directMap[jur]!,
      asOfDateIso,
      taxYear,
      penaltyRateStr: penRule.rateStr,
      penaltyExempt: isExempt,
    });
    const { plan: projPlan } = buildModePlan({
      annualTargetCents: currTax,
      ruleUsed: '100pct_current',
      weights,
      dueDates,
      totalWithheldCents: withheld,
      directByQuarter: directMap[jur]!,
      asOfDateIso,
    });

    const schedAiBuilt =
      scheduleAi && (jur === 'federal' || jur === 'california' || jur === 'new_york')
        ? buildScheduleAi({
            taxYear,
            jurisdiction: jur,
            weights,
            dueDates,
            asOfDateIso,
            penaltyRateStr: penRule.rateStr,
            penaltyExempt: isExempt,
            safeHarborQuarters: shPlan.quarters,
            datedEvents,
            cfg,
          })
        : null;
    const schedAiData = schedAiBuilt?.result ?? null;

    const activeBackfill = schedAiBuilt ? schedAiBuilt.backfill : shBackfill;
    const activePenalty = computePenaltyMetricsForSchedule({
      taxYear,
      dueDates,
      asOfDateIso,
      annualRateStr: penRule.rateStr,
      isExempt,
      backfill: activeBackfill,
    });

    let directTotal = 0;
    for (const val of Object.values(directMap[jur]!)) {
      directTotal += val;
    }

    let alreadyAvoidedCents = 0;
    if (!isExempt && directTotal > 0) {
      const zeroDirect = { 1: 0, 2: 0, 3: 0, 4: 0 };
      const { plan: baselineShPlan, backfill: baselineShBackfill } = buildModePlan({
        annualTargetCents: shTarget,
        ruleUsed: shRule,
        weights,
        dueDates,
        totalWithheldCents: withheld,
        directByQuarter: zeroDirect,
        asOfDateIso,
      });
      const baselineBackfill =
        schedAiBuilt && (jur === 'federal' || jur === 'california' || jur === 'new_york')
          ? buildScheduleAi({
              taxYear,
              jurisdiction: jur,
              weights,
              dueDates,
              asOfDateIso,
              penaltyRateStr: penRule.rateStr,
              penaltyExempt: isExempt,
              safeHarborQuarters: baselineShPlan.quarters,
              datedEvents,
              cfg,
            }).backfill
          : baselineShBackfill;
      const baselinePenalty = computePenaltyMetricsForSchedule({
        taxYear,
        dueDates,
        asOfDateIso,
        annualRateStr: penRule.rateStr,
        isExempt: false,
        backfill: baselineBackfill,
      });
      alreadyAvoidedCents = Math.max(
        0,
        baselinePenalty.totalIfUnpaidCents - activePenalty.totalIfUnpaidCents,
      );
    }

    const rawRemainingShortfallCents = [1, 2, 3, 4].reduce(
      (sum, q) => sum + (activeBackfill.remainingPeriodDeficits[q] ?? 0),
      0,
    );
    const remainingShortfallCents = isExempt ? 0 : rawRemainingShortfallCents;
    const safeHarborMet =
      isExempt || (remainingShortfallCents === 0 && activePenalty.totalIfUnpaidCents === 0);

    const penaltyEstimate: JurisdictionPenaltyEstimate = {
      annual_rate: penRule.rateStr,
      filing_due_date: filingDueDate,
      de_minimis_threshold_cents: penRule.deMinimisCents,
      is_exempt: isExempt,
      exempt_reason: exemptReason,
      safe_harbor_met: safeHarborMet,
      remaining_shortfall_cents: remainingShortfallCents,
      penalty_saved_by_paying_dues_cents: activePenalty.totalSavedCents,
      penalty_accrued_to_date_cents: activePenalty.totalAccruedCents,
      penalty_if_unpaid_until_filing_cents: activePenalty.totalIfUnpaidCents,
      already_avoided_by_payments_cents: alreadyAvoidedCents,
    };

    totalPenaltySavedCents += penaltyEstimate.penalty_saved_by_paying_dues_cents;
    totalPenaltyAccruedCents += penaltyEstimate.penalty_accrued_to_date_cents;
    totalPenaltyIfUnpaidCents += penaltyEstimate.penalty_if_unpaid_until_filing_cents;
    totalAlreadyAvoidedCents += penaltyEstimate.already_avoided_by_payments_cents;
    totalRemainingShortfallCents += remainingShortfallCents;
    if (!isExempt && activePenalty.totalIfUnpaidCents > 0) {
      jurisdictionsAtRisk.push(jur);
    }

    const entry: JurisdictionQuarterlyPlan = {
      jurisdiction: jur,
      state_code: stCode,
      state_name: stCode ? stateName(stCode) : 'Federal',
      current_total_tax_cents: currTax,
      prior_total_tax_cents: priorTax,
      withheld_cents: withheld,
      direct_payments_total_cents: directTotal,
      quarterly_weights: weights.map((w) => String(w)),
      safe_harbor: shPlan,
      projected_actual: projPlan,
      schedule_ai: schedAiData,
      penalty_estimate: penaltyEstimate,
    };

    jurisdictionsOut[jur] = entry;
    if (stCode) {
      statesQuarterlyOut[stCode] = entry;
    }
  }

  const penaltySummary: QuarterlyPenaltySummary = {
    basis: scheduleAi ? 'schedule_ai' : 'safe_harbor',
    filing_due_date: filingDueDate,
    total_remaining_shortfall_cents: totalRemainingShortfallCents,
    jurisdictions_at_risk: jurisdictionsAtRisk,
    total_penalty_saved_cents: totalPenaltySavedCents,
    total_penalty_accrued_cents: totalPenaltyAccruedCents,
    total_penalty_if_unpaid_cents: totalPenaltyIfUnpaidCents,
    total_already_avoided_cents: totalAlreadyAvoidedCents,
  };

  return {
    tax_year: taxYear,
    as_of_date: asOfDateIso,
    prior_year_missing: priorYearMissing,
    ca_high_income_rule_applied: caHighIncomeRuleApplied,
    schedule_ai_enabled: scheduleAi,
    active_states: activeStates,
    jurisdictions: jurisdictionsOut,
    states: statesQuarterlyOut,
    penalty_summary: penaltySummary,
  };
}
