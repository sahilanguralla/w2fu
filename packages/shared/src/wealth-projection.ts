import type {
  WealthExpenseMode,
  WealthProjectionRsuYearInput,
  WealthProjectionYearPoint,
} from './types.js';

export interface ComputeWealthProjectionInput {
  asOfDate: string;
  horizonYears: number;
  startingAccessibleCents: number;
  startingRetirementInvestableCents: number;
  startingRealEstateOtherNetCents: number;
  annualNetPaycheckCents: number;
  annualRetirementContribCents: number;
  rsuPriceMultiplierPct: number;
  expectedAnnualReturnPct: number;
  salaryGrowthPct: number;
  expenseMode: WealthExpenseMode;
  monthlyExpenseCents: number;
  rsuScheduleBase: readonly WealthProjectionRsuYearInput[];
  rsuBeyondHorizonAfterTaxCents: number;
}

export interface ComputeWealthProjectionResult {
  points: WealthProjectionYearPoint[];
  startingUnvestedRsuAfterTaxCents: number;
  hasCashFlowDeficit: boolean;
}

function safeInt(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n);
}

/**
 * Deterministic multi-year wealth projection math shared by backend API and React UI.
 * Uses integer-cent arithmetic with mid-year cash-flow compounding on positive investable bases,
 * holding real estate / long-term net debt flat so stock market returns never distort housing equity.
 */
export function computeWealthProjectionSeries(
  input: ComputeWealthProjectionInput,
): ComputeWealthProjectionResult {
  const horizonYears = Math.max(1, Math.min(10, Math.trunc(input.horizonYears || 4)));
  const rsuMult = Math.max(0.1, Math.min(5, (input.rsuPriceMultiplierPct ?? 100) / 100));
  const annualReturn = Math.max(-0.2, Math.min(0.25, (input.expectedAnnualReturnPct ?? 6) / 100));
  const salaryGrowth = Math.max(-0.2, Math.min(0.25, (input.salaryGrowthPct ?? 0) / 100));
  const annualExpensesCents =
    input.expenseMode === 'off' ? 0 : Math.max(0, safeInt(input.monthlyExpenseCents * 12));

  const scaledRsuByYear: {
    label: string;
    periodStart: string;
    periodEnd: string;
    grossCents: number;
    taxCents: number;
    afterTaxCents: number;
  }[] = [];

  for (let i = 0; i < horizonYears; i += 1) {
    const base = input.rsuScheduleBase[i];
    const grossCents = base ? Math.max(0, safeInt(base.gross_cents * rsuMult)) : 0;
    const taxCents = base ? Math.max(0, safeInt(base.estimated_tax_cents * rsuMult)) : 0;
    const afterTaxCents = Math.max(0, grossCents - taxCents);
    scaledRsuByYear.push({
      label: base?.label ?? `Year ${i + 1}`,
      periodStart: base?.period_start ?? input.asOfDate,
      periodEnd: base?.period_end ?? input.asOfDate,
      grossCents,
      taxCents,
      afterTaxCents,
    });
  }

  const scaledBeyondCents = Math.max(0, safeInt(input.rsuBeyondHorizonAfterTaxCents * rsuMult));
  const totalScheduledRsuAfterTax = scaledRsuByYear.reduce((s, r) => s + r.afterTaxCents, 0);
  const startingUnvestedRsuAfterTaxCents = totalScheduledRsuAfterTax + scaledBeyondCents;

  let accCents = safeInt(input.startingAccessibleCents);
  let retInvestableCents = safeInt(input.startingRetirementInvestableCents);
  const realEstateOtherCents = safeInt(input.startingRealEstateOtherNetCents);
  let remainingUnvestedCents = startingUnvestedRsuAfterTaxCents;
  let hasCashFlowDeficit = accCents < 0;

  const points: WealthProjectionYearPoint[] = [
    {
      year_index: 0,
      label: 'Now',
      period_start: input.asOfDate,
      period_end: input.asOfDate,
      net_paycheck_cents: 0,
      retirement_contrib_cents: 0,
      vested_rsu_gross_cents: 0,
      vested_rsu_tax_cents: 0,
      vested_rsu_after_tax_cents: 0,
      expenses_cents: 0,
      accessible_growth_cents: 0,
      retirement_growth_cents: 0,
      total_growth_cents: 0,
      accessible_end_cents: accCents,
      retirement_investable_end_cents: retInvestableCents,
      real_estate_other_end_cents: realEstateOtherCents,
      retirement_long_term_end_cents: retInvestableCents + realEstateOtherCents,
      total_end_cents: accCents + retInvestableCents + realEstateOtherCents,
      remaining_unvested_rsu_after_tax_cents: remainingUnvestedCents,
    },
  ];

  const basePaycheck = Math.max(0, safeInt(input.annualNetPaycheckCents));
  const baseRetContrib = Math.max(0, safeInt(input.annualRetirementContribCents));

  for (let idx = 0; idx < horizonYears; idx += 1) {
    const yearNum = idx + 1;
    const growthFactor = (1 + salaryGrowth) ** idx;
    const paycheckCents = Math.max(0, safeInt(basePaycheck * growthFactor));
    const retContribCents = baseRetContrib;
    const rsuYr = scaledRsuByYear[idx]!;

    const netAccessibleFlow = paycheckCents + rsuYr.afterTaxCents - annualExpensesCents;
    const accCompoundingBase = Math.max(0, accCents + safeInt(netAccessibleFlow * 0.5));
    const accGrowthCents = safeInt(accCompoundingBase * annualReturn);
    accCents = accCents + netAccessibleFlow + accGrowthCents;

    const retCompoundingBase = Math.max(0, retInvestableCents + safeInt(retContribCents * 0.5));
    const retGrowthCents = safeInt(retCompoundingBase * annualReturn);
    retInvestableCents = retInvestableCents + retContribCents + retGrowthCents;

    remainingUnvestedCents = Math.max(0, remainingUnvestedCents - rsuYr.afterTaxCents);

    if (accCents < 0) {
      hasCashFlowDeficit = true;
    }

    const retLongTermEnd = retInvestableCents + realEstateOtherCents;
    points.push({
      year_index: yearNum,
      label: rsuYr.label,
      period_start: rsuYr.periodStart,
      period_end: rsuYr.periodEnd,
      net_paycheck_cents: paycheckCents,
      retirement_contrib_cents: retContribCents,
      vested_rsu_gross_cents: rsuYr.grossCents,
      vested_rsu_tax_cents: rsuYr.taxCents,
      vested_rsu_after_tax_cents: rsuYr.afterTaxCents,
      expenses_cents: annualExpensesCents,
      accessible_growth_cents: accGrowthCents,
      retirement_growth_cents: retGrowthCents,
      total_growth_cents: accGrowthCents + retGrowthCents,
      accessible_end_cents: accCents,
      retirement_investable_end_cents: retInvestableCents,
      real_estate_other_end_cents: realEstateOtherCents,
      retirement_long_term_end_cents: retLongTermEnd,
      total_end_cents: accCents + retLongTermEnd,
      remaining_unvested_rsu_after_tax_cents: remainingUnvestedCents,
    });
  }

  return {
    points,
    startingUnvestedRsuAfterTaxCents,
    hasCashFlowDeficit,
  };
}
