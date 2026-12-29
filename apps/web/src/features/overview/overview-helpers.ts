import type {
  AnnualTaxesResult,
  AnyStateTaxResult,
  EarnerBreakdownSummary,
  EarnerJurisdictionMetrics,
  EarnerJurisdictionStanding,
  EarnerOverpaymentSummary,
  EarnerPaymentStanding,
  EarnerPaymentStatus,
  EarnerViewSummary,
  EstimatedPaymentRecord,
  JurisdictionQuarterlyPlan,
  QuarterlyPlanResult,
  TaxSummaryResponse,
  TaxWaterfallResponse,
} from '@w2fu/shared';

export interface ScenarioControlState {
  appliedPriceCents: number | null;
  rsuFedRate: string;
  includeProjectedRsus: boolean;
  scheduleAi: boolean;
}

export function hasActiveScenarioOverrides(state: ScenarioControlState): boolean {
  return (
    state.appliedPriceCents !== null ||
    state.rsuFedRate !== '0.22' ||
    !state.includeProjectedRsus ||
    state.scheduleAi
  );
}

export function countNeedsConfirmationItems(waterfall: TaxWaterfallResponse | null): number {
  const stages = Array.isArray(waterfall?.stages) ? waterfall.stages : [];
  let count = 0;
  for (const stage of stages) {
    const items = Array.isArray(stage?.items) ? stage.items : [];
    for (const item of items) {
      if (item?.confidence_status === 'needs_confirmation') {
        count += 1;
      }
    }
  }
  return count;
}

export function countQuarterlyActionItems(
  quarterly: QuarterlyPlanResult | null,
  scheduleAi: boolean,
): number {
  const jurisdictions = quarterly?.jurisdictions;
  if (!jurisdictions || typeof jurisdictions !== 'object') {
    return 0;
  }
  let count = 0;
  for (const jur of Object.values(jurisdictions)) {
    if (!jur) {
      continue;
    }
    if (scheduleAi && Array.isArray(jur.schedule_ai?.quarters)) {
      for (const q of jur.schedule_ai.quarters) {
        if (Number(q?.cumulative_shortfall_cents || 0) > 0) {
          count += 1;
        }
      }
      continue;
    }
    const quarters = Array.isArray(jur.safe_harbor?.quarters) ? jur.safe_harbor.quarters : [];
    for (const q of quarters) {
      const shortfall = Number(q?.cumulative_shortfall_cents || 0);
      if (shortfall > 0 && (q?.status === 'past_due_shortfall' || q?.status === 'upcoming')) {
        count += 1;
      }
    }
  }
  return count;
}

export function computeCoveragePercent(
  withheldCents: number | null | undefined,
  totalTaxCents: number | null | undefined,
): number {
  const withheld = Number(withheldCents) || 0;
  const tax = Number(totalTaxCents) || 0;
  if (tax <= 0) {
    return withheld > 0 ? 100 : 0;
  }
  return Math.min(100, Math.max(0, Math.round((withheld / tax) * 100)));
}

export function getDefaultPaymentDate(taxYear: number, now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const formatted = `${year}-${month}-${day}`;
  const minDate = `${taxYear}-01-01`;
  const maxDate = `${taxYear + 1}-01-31`;
  if (formatted >= minDate && formatted <= maxDate) {
    return formatted;
  }
  return `${taxYear}-04-15`;
}

export interface BalanceBadgeInfo {
  text: string;
  className: string;
}

export function formatBalanceBadge(
  balanceDueCents: number | string | null | undefined,
): BalanceBadgeInfo {
  const cents = Number(balanceDueCents) || 0;
  const absFormatted = (Math.abs(cents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (cents < 0) {
    return { text: `Refund: $${absFormatted}`, className: 'badge badge-extracted' };
  }
  if (cents === 0) {
    return { text: 'Settled: $0.00', className: 'badge badge-extracted' };
  }
  return { text: `Due: $${absFormatted}`, className: 'badge badge-scanned' };
}

function classifyPaymentStatus(balanceDueCents: number): EarnerPaymentStatus {
  if (balanceDueCents < 0) {
    return 'overpaid';
  }
  if (balanceDueCents > 0) {
    return 'underpaid';
  }
  return 'settled';
}

function toJurisdictionStanding(metric: EarnerJurisdictionMetrics): EarnerJurisdictionStanding {
  const due = Number(metric.projected_balance_due_cents || 0);
  return {
    jurisdiction: metric.jurisdiction,
    label: metric.label,
    status: metric.payment_status ?? classifyPaymentStatus(due),
    projected_balance_due_cents: due,
    overpaid_cents: Math.max(0, -due),
    underpaid_cents: Math.max(0, due),
    ...(metric.income_share_pct !== undefined ? { income_share_pct: metric.income_share_pct } : {}),
  };
}

function buildStandingFromView(
  scope: 'user' | 'spouse',
  view: EarnerViewSummary,
  activeStates: readonly string[],
): EarnerPaymentStanding {
  const due = Number(view.total?.projected_balance_due_cents || 0);
  const isActive =
    Boolean(view.has_w2) ||
    Number(view.wages_ytd_cents || 0) > 0 ||
    Number(view.projected_income_cents || 0) > 0 ||
    Number(view.total?.taxes_paid_ytd_cents || 0) > 0 ||
    Number(view.investment_income_ytd_cents || 0) !== 0;
  const states: Record<string, EarnerJurisdictionStanding> = {};
  for (const st of activeStates) {
    const row = view.states?.[st];
    if (row) {
      states[st] = toJurisdictionStanding(row);
    }
  }
  return {
    scope,
    display_name: view.display_name || (scope === 'user' ? 'Primary' : 'Spouse'),
    is_active: isActive,
    income_share_pct: view.income_share_pct || '0.00',
    status: view.total?.payment_status ?? classifyPaymentStatus(due),
    projected_tax_payments_cents: Number(view.total?.projected_tax_payments_cents || 0),
    projected_tax_liability_cents: Number(view.total?.projected_tax_liability_cents || 0),
    projected_balance_due_cents: due,
    overpaid_cents: Math.max(0, -due),
    underpaid_cents: Math.max(0, due),
    federal: toJurisdictionStanding(view.federal),
    states,
  };
}

export function resolveEarnerOverpaymentSummary(
  earnerBreakdown: EarnerBreakdownSummary | null | undefined,
): EarnerOverpaymentSummary | null {
  if (!earnerBreakdown) {
    return null;
  }
  if (earnerBreakdown.overpayment_summary) {
    return earnerBreakdown.overpayment_summary;
  }
  const activeStates = Array.isArray(earnerBreakdown.active_states)
    ? earnerBreakdown.active_states
    : [];
  const earners: EarnerPaymentStanding[] = [
    buildStandingFromView('user', earnerBreakdown.user, activeStates),
    buildStandingFromView('spouse', earnerBreakdown.spouse, activeStates),
  ];
  const activeEarners = earners.filter((e) => e.is_active);
  const overpaidEarners = activeEarners.filter((e) => e.status === 'overpaid').map((e) => e.scope);
  const underpaidEarners = activeEarners
    .filter((e) => e.status === 'underpaid')
    .map((e) => e.scope);
  const settledEarners = activeEarners.filter((e) => e.status === 'settled').map((e) => e.scope);
  const totalOverpaid = activeEarners.reduce((sum, e) => sum + e.overpaid_cents, 0);
  const totalUnderpaid = activeEarners.reduce((sum, e) => sum + e.underpaid_cents, 0);
  const householdDue = Number(earnerBreakdown.both?.total?.projected_balance_due_cents || 0);

  return {
    earners,
    overpaid_earners: overpaidEarners,
    underpaid_earners: underpaidEarners,
    settled_earners: settledEarners,
    cross_earner_offset_cents: Math.min(totalOverpaid, totalUnderpaid),
    household_status: classifyPaymentStatus(householdDue),
    household_net_balance_due_cents: householdDue,
    joint_direct_payments_cents: Number(earnerBreakdown.joint_direct_payments_cents || 0),
  };
}

export interface AnnualPenaltyJurisdictionRow {
  key: string;
  label: string;
  annualRate: string;
  isExempt: boolean;
  exemptReason: string | null;
  safeHarborMet: boolean;
  remainingShortfallCents: number;
  accruedCents: number;
  avoidableCents: number;
  potentialPenaltyCents: number;
}

export interface AnnualPenaltyOverview {
  basis: 'safe_harbor' | 'schedule_ai';
  filingDueDate: string;
  asOfDate: string;
  hasPenaltyRisk: boolean;
  isTaxYearStillOpen: boolean;
  totalPotentialPenaltyCents: number;
  totalAccruedCents: number;
  totalAvoidableCents: number;
  totalAlreadyAvoidedCents: number;
  totalRemainingShortfallCents: number;
  rows: AnnualPenaltyJurisdictionRow[];
}

export function buildAnnualPenaltyOverview(
  quarterly: QuarterlyPlanResult | null | undefined,
): AnnualPenaltyOverview | null {
  if (!quarterly) {
    return null;
  }
  const jurs = quarterly.jurisdictions || {};
  const orderedKeys: string[] = [];
  if (jurs.federal) {
    orderedKeys.push('federal');
  }
  for (const key of Object.keys(jurs)) {
    if (key !== 'federal') {
      orderedKeys.push(key);
    }
  }

  const rows: AnnualPenaltyJurisdictionRow[] = [];
  for (const key of orderedKeys) {
    const jur = jurs[key];
    const est = jur?.penalty_estimate;
    if (!jur || !est) {
      continue;
    }
    const label =
      key === 'federal'
        ? 'Federal'
        : key === 'california'
          ? 'California'
          : key === 'new_york'
            ? 'New York'
            : jur.state_name || key;
    const isExempt = Boolean(est.is_exempt);
    const remainingShortfallCents =
      typeof est.remaining_shortfall_cents === 'number'
        ? est.remaining_shortfall_cents
        : isExempt
          ? 0
          : Number(jur.safe_harbor?.annual_remaining_shortfall_cents || 0);
    const potentialPenaltyCents = Number(est.penalty_if_unpaid_until_filing_cents || 0);
    const safeHarborMet =
      typeof est.safe_harbor_met === 'boolean'
        ? est.safe_harbor_met
        : isExempt || (remainingShortfallCents === 0 && potentialPenaltyCents === 0);

    rows.push({
      key,
      label,
      annualRate: String(est.annual_rate || '0.07'),
      isExempt,
      exemptReason: est.exempt_reason || null,
      safeHarborMet,
      remainingShortfallCents,
      accruedCents: Number(est.penalty_accrued_to_date_cents || 0),
      avoidableCents: Number(est.penalty_saved_by_paying_dues_cents || 0),
      potentialPenaltyCents,
    });
  }

  const summary = quarterly.penalty_summary;
  if (!summary && rows.length === 0) {
    return null;
  }

  const totalPotentialPenaltyCents = summary
    ? Number(summary.total_penalty_if_unpaid_cents || 0)
    : rows.reduce((sum, r) => sum + r.potentialPenaltyCents, 0);
  const totalAccruedCents = summary
    ? Number(summary.total_penalty_accrued_cents || 0)
    : rows.reduce((sum, r) => sum + r.accruedCents, 0);
  const totalAvoidableCents = summary
    ? Number(summary.total_penalty_saved_cents || 0)
    : rows.reduce((sum, r) => sum + r.avoidableCents, 0);
  const totalAlreadyAvoidedCents = summary ? Number(summary.total_already_avoided_cents || 0) : 0;
  const totalRemainingShortfallCents =
    typeof summary?.total_remaining_shortfall_cents === 'number'
      ? summary.total_remaining_shortfall_cents
      : rows.reduce((sum, r) => sum + r.remainingShortfallCents, 0);

  const filingDueDate =
    summary?.filing_due_date ||
    (rows[0]?.key && jurs[rows[0].key]?.penalty_estimate?.filing_due_date) ||
    `${Number(quarterly.tax_year || new Date().getFullYear()) + 1}-04-15`;
  const asOfDate = String(quarterly.as_of_date || '');
  const taxYear = Number(quarterly.tax_year || 0);
  const isTaxYearStillOpen = Boolean(taxYear > 0 && asOfDate && asOfDate <= `${taxYear}-12-31`);

  return {
    basis: summary?.basis || (quarterly.schedule_ai_enabled ? 'schedule_ai' : 'safe_harbor'),
    filingDueDate,
    asOfDate,
    hasPenaltyRisk: totalPotentialPenaltyCents > 0,
    isTaxYearStillOpen,
    totalPotentialPenaltyCents,
    totalAccruedCents,
    totalAvoidableCents,
    totalAlreadyAvoidedCents,
    totalRemainingShortfallCents,
    rows,
  };
}

export type OverviewBasis = 'current' | 'projected';

export interface PlainBalanceInfo {
  label: 'You owe' | 'Expected refund' | 'All paid';
  amountText: string;
  tone: 'warning' | 'success';
}

function formatUsdAbs(cents: number): string {
  return `$${(Math.abs(cents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatPlainBalance(
  balanceDueCents: number | string | null | undefined,
): PlainBalanceInfo {
  const cents = Number(balanceDueCents) || 0;
  if (cents > 0) {
    return { label: 'You owe', amountText: formatUsdAbs(cents), tone: 'warning' };
  }
  if (cents < 0) {
    return { label: 'Expected refund', amountText: formatUsdAbs(cents), tone: 'success' };
  }
  return { label: 'All paid', amountText: '$0.00', tone: 'success' };
}

const PLAIN_SAFE_HARBOR_LABELS: Record<string, string> = {
  '110pct_prior': '110% of last year’s tax',
  '100pct_prior': '100% of last year’s tax',
  '90pct_current': '90% of this year’s tax',
  ca_1m_90pct_current: '90% of this year’s CA tax ($1M+ rule)',
  '100pct_current': '100% of this year’s tax',
};

export function formatPlainSafeHarborRule(ruleUsed: string | null | undefined): string {
  if (!ruleUsed) {
    return 'Safe Harbor minimum';
  }
  return PLAIN_SAFE_HARBOR_LABELS[ruleUsed] || ruleUsed;
}

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

function formatIsoMonthDayYear(isoDate: string | null | undefined): string | null {
  if (!isoDate || isoDate.length < 10) {
    return null;
  }
  const parts = isoDate.slice(0, 10).split('-').map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day || month < 1 || month > 12) {
    return null;
  }
  return `${MONTH_SHORT_NAMES[month - 1]} ${day}, ${year}`;
}

function normalizePaymentJurKey(rawJur: string | null | undefined): string {
  const cleaned = String(rawJur || '')
    .trim()
    .toLowerCase();
  if (cleaned === 'federal' || cleaned === 'fed') {
    return 'federal';
  }
  if (cleaned === 'california' || cleaned === 'ca') {
    return 'california';
  }
  if (cleaned === 'new_york' || cleaned === 'new york' || cleaned === 'ny') {
    return 'new_york';
  }
  return cleaned.toUpperCase();
}

function legacyKeyFromStateCode(code: string): string {
  if (code === 'CA') {
    return 'california';
  }
  if (code === 'NY') {
    return 'new_york';
  }
  return code;
}

function sumDirectPaymentsByJurisdiction(
  payments: readonly EstimatedPaymentRecord[] | undefined,
): Record<string, number> {
  const totals: Record<string, number> = {};
  if (!Array.isArray(payments)) {
    return totals;
  }
  for (const p of payments) {
    const key = normalizePaymentJurKey(p?.jurisdiction);
    if (!key) {
      continue;
    }
    totals[key] = (totals[key] ?? 0) + Number(p?.amount_cents || 0);
  }
  return totals;
}

export interface GuidedAgencyRowModel {
  key: string;
  stateCode: string | null;
  name: string;
  roleLabel: string;
  formLabel: string;
  hasIncomeTax: boolean;
  needsConfiguration: boolean;
  totalTaxCents: number;
  withheldCents: number;
  rawWithheldCents: number;
  excessOasdiCreditCents: number;
  directPaidCents: number;
  alreadyPaidCents: number;
  netDueCents: number;
  balanceInfo: PlainBalanceInfo;
  withheldPct: number;
  directPaidPct: number;
  totalPaidPct: number;
  safeHarborRuleLabel: string;
  safeHarborTargetCents: number;
  safeHarborCutoffPct: number | null;
  annualSafeHarborShortfallCents: number;
  step1PayNowCents: number;
  laterQuartersSafeHarborCents: number;
  step2AprilDueCents: number;
  expectedRefundCents: number;
  nextActionQuarter: number | null;
  nextActionDueDate: string | null;
  isExempt: boolean;
  exemptReason: string | null;
  safeHarborMet: boolean;
  isPenaltyRisk: boolean;
  penaltyRateStr: string;
  penaltyIfUnpaidCents: number;
  penaltyAvoidableCents: number;
  penaltyAccruedCents: number;
  guidanceText: string;
}

export interface GuidedActionPlanModel {
  taxYear: number;
  filingDueDate: string;
  filingDueDateLabel: string;
  totalTaxCents: number;
  totalWithheldAndCreditsCents: number;
  totalDirectPaidCents: number;
  totalPaidCents: number;
  totalOwedToAgenciesCents: number;
  totalExpectedRefundsCents: number;
  verdictText: string;
  step1PayNowCents: number;
  laterQuartersSafeHarborCents: number;
  step1DeadlineLabel: string;
  step1AtRiskAgencies: GuidedAgencyRowModel[];
  step1SingleAgency: GuidedAgencyRowModel | null;
  step1SummaryText: string;
  step2CashDueCents: number;
  step2AgencyItems: { key: string; name: string; amountCents: number }[];
  refundAgencyItems: { key: string; name: string; amountCents: number }[];
  totalPenaltyIfUnpaidCents: number;
  totalPenaltyAvoidableCents: number;
  totalPenaltyAccruedCents: number;
  hasPenaltyRisk: boolean;
}

export interface GuidedOverviewModel {
  basis: OverviewBasis;
  remainingPaychecks: number;
  hasYearEndEstimate: boolean;
  hasScheduledRsus: boolean;
  activeAnnual: AnnualTaxesResult;
  activeQuarterly: QuarterlyPlanResult | null;
  activeEarnerBreakdown: EarnerBreakdownSummary | null;
  actionPlan: GuidedActionPlanModel;
  agencies: GuidedAgencyRowModel[];
  nyProjectedDeltaCents: number;
  totalProjectedTaxDeltaCents: number;
  scheduleAiProjectedNote: boolean;
}

function buildAgencyRow(params: {
  key: string;
  stateCode: string | null;
  name: string;
  roleLabel: string;
  formLabel: string;
  hasIncomeTax: boolean;
  needsConfiguration: boolean;
  totalTaxCents: number;
  rawWithheldCents: number;
  excessOasdiCreditCents: number;
  directPaidFallbackCents: number;
  jurPlan: JurisdictionQuarterlyPlan | undefined;
  scheduleAiActive: boolean;
  taxYear: number;
}): GuidedAgencyRowModel {
  const {
    key,
    stateCode,
    name,
    roleLabel,
    formLabel,
    hasIncomeTax,
    needsConfiguration,
    totalTaxCents,
    rawWithheldCents,
    excessOasdiCreditCents,
    directPaidFallbackCents,
    jurPlan,
    scheduleAiActive,
    taxYear,
  } = params;

  const withheldCents = rawWithheldCents + excessOasdiCreditCents;
  const directPaidCents =
    jurPlan !== undefined
      ? Number(jurPlan.direct_payments_total_cents || 0)
      : directPaidFallbackCents;
  const alreadyPaidCents = withheldCents + directPaidCents;
  const netDueCents = totalTaxCents - alreadyPaidCents;
  const balanceInfo = formatPlainBalance(netDueCents);

  let withheldPct = 0;
  let directPaidPct = 0;
  let totalPaidPct = 0;
  if (totalTaxCents > 0) {
    totalPaidPct = Math.min(100, Math.max(0, Math.round((alreadyPaidCents / totalTaxCents) * 100)));
    withheldPct = Math.min(100, Math.max(0, Math.round((withheldCents / totalTaxCents) * 100)));
    directPaidPct = Math.max(0, Math.min(100 - withheldPct, totalPaidPct - withheldPct));
  } else if (alreadyPaidCents > 0) {
    totalPaidPct = 100;
    withheldPct = withheldCents > 0 ? 100 : 0;
    directPaidPct = withheldPct === 100 ? 0 : 100;
  }

  const est = jurPlan?.penalty_estimate;
  const isExempt = !hasIncomeTax || Boolean(est?.is_exempt);
  const exemptReason = est?.exempt_reason || null;
  const safeHarborPlan = jurPlan?.safe_harbor;
  const schedAiQuarters =
    scheduleAiActive && Array.isArray(jurPlan?.schedule_ai?.quarters)
      ? jurPlan.schedule_ai.quarters
      : [];

  let safeHarborTargetCents = Number(safeHarborPlan?.annual_target_cents || 0);
  if (scheduleAiActive && schedAiQuarters.length > 0) {
    const q4Row = schedAiQuarters[schedAiQuarters.length - 1];
    if (q4Row && typeof q4Row.effective_cumulative_cents === 'number') {
      safeHarborTargetCents = q4Row.effective_cumulative_cents;
    }
  }

  const safeHarborCutoffPct =
    hasIncomeTax && totalTaxCents > 0 && safeHarborTargetCents > 0
      ? Math.min(100, Math.max(0, Math.round((safeHarborTargetCents / totalTaxCents) * 100)))
      : null;

  const safeHarborRuleLabel =
    scheduleAiActive && schedAiQuarters.length > 0
      ? 'Schedule AI annualized minimum'
      : formatPlainSafeHarborRule(safeHarborPlan?.rule_used);

  const rawAnnualShortfall =
    typeof est?.remaining_shortfall_cents === 'number'
      ? Number(est.remaining_shortfall_cents)
      : Number(safeHarborPlan?.annual_remaining_shortfall_cents || 0);
  const annualSafeHarborShortfallCents = isExempt ? 0 : Math.max(0, rawAnnualShortfall);

  const nextUnpaidQuarter = safeHarborPlan?.next_unpaid_quarter ?? null;
  let step1PayNowCents = 0;
  if (!isExempt && annualSafeHarborShortfallCents > 0) {
    if (scheduleAiActive && schedAiQuarters.length > 0) {
      if (nextUnpaidQuarter !== null) {
        const matchQ = schedAiQuarters.find((q) => q.quarter === nextUnpaidQuarter);
        step1PayNowCents = Math.max(
          0,
          Math.min(annualSafeHarborShortfallCents, Number(matchQ?.cumulative_shortfall_cents || 0)),
        );
      } else {
        step1PayNowCents = annualSafeHarborShortfallCents;
      }
    } else if (nextUnpaidQuarter !== null) {
      step1PayNowCents = Math.max(
        0,
        Math.min(
          annualSafeHarborShortfallCents,
          Number(safeHarborPlan?.cumulative_catchup_cents ?? annualSafeHarborShortfallCents),
        ),
      );
    } else {
      step1PayNowCents = annualSafeHarborShortfallCents;
    }
  }

  const laterQuartersSafeHarborCents = Math.max(
    0,
    annualSafeHarborShortfallCents - step1PayNowCents,
  );
  const step2AprilDueCents = Math.max(0, netDueCents - step1PayNowCents);
  const expectedRefundCents = Math.max(0, -netDueCents);

  let nextActionDueDate: string | null = null;
  if (nextUnpaidQuarter !== null && Array.isArray(safeHarborPlan?.quarters)) {
    const qRow = safeHarborPlan.quarters.find((q) => q.quarter === nextUnpaidQuarter);
    nextActionDueDate = qRow?.due_date || null;
  }

  const penaltyIfUnpaidCents = isExempt
    ? 0
    : Number(est?.penalty_if_unpaid_until_filing_cents || 0);
  const penaltyAvoidableCents = isExempt ? 0 : Number(est?.penalty_saved_by_paying_dues_cents || 0);
  const penaltyAccruedCents = isExempt ? 0 : Number(est?.penalty_accrued_to_date_cents || 0);
  const penaltyRateStr = String(est?.annual_rate || '0.07');
  const safeHarborMet =
    typeof est?.safe_harbor_met === 'boolean'
      ? est.safe_harbor_met
      : isExempt || (annualSafeHarborShortfallCents === 0 && penaltyIfUnpaidCents === 0);
  const isPenaltyRisk =
    hasIncomeTax && !isExempt && (step1PayNowCents > 0 || annualSafeHarborShortfallCents > 0);

  let guidanceText: string;
  if (!hasIncomeTax) {
    guidanceText = 'No state income tax.';
  } else if (step1PayNowCents > 0) {
    const cutoffLabel = safeHarborCutoffPct !== null ? ` (${safeHarborCutoffPct}%)` : '';
    const penaltySuffix =
      penaltyAvoidableCents > 0
        ? ` to avoid ~${formatUsdAbs(penaltyAvoidableCents)} in penalties`
        : ' to avoid underpayment penalties';
    guidanceText = `Reach the cutoff line${cutoffLabel}: pay ${formatUsdAbs(step1PayNowCents)} now${penaltySuffix} (${safeHarborRuleLabel}).`;
  } else if (laterQuartersSafeHarborCents > 0) {
    guidanceText = `Current deadline covered — ${formatUsdAbs(laterQuartersSafeHarborCents)} in later quarterly installments remain (${safeHarborRuleLabel}).`;
  } else if (isExempt && netDueCents > 0) {
    guidanceText = `${exemptReason || 'Below statutory penalty threshold'} — pay ${formatUsdAbs(netDueCents)} by April 15, ${taxYear + 1}.`;
  } else if (netDueCents > 0) {
    guidanceText = `Past the cutoff line (${safeHarborRuleLabel}) — no penalty if you wait until April 15, ${taxYear + 1}.`;
  } else if (netDueCents < 0) {
    guidanceText = `Fully covered — on track for a ${formatUsdAbs(netDueCents)} refund.`;
  } else {
    guidanceText = 'Fully paid — $0.00 remaining.';
  }

  return {
    key,
    stateCode,
    name,
    roleLabel,
    formLabel,
    hasIncomeTax,
    needsConfiguration,
    totalTaxCents,
    withheldCents,
    rawWithheldCents,
    excessOasdiCreditCents,
    directPaidCents,
    alreadyPaidCents,
    netDueCents,
    balanceInfo,
    withheldPct,
    directPaidPct,
    totalPaidPct,
    safeHarborRuleLabel,
    safeHarborTargetCents,
    safeHarborCutoffPct,
    annualSafeHarborShortfallCents,
    step1PayNowCents,
    laterQuartersSafeHarborCents,
    step2AprilDueCents,
    expectedRefundCents,
    nextActionQuarter: nextUnpaidQuarter,
    nextActionDueDate,
    isExempt,
    exemptReason,
    safeHarborMet,
    isPenaltyRisk,
    penaltyRateStr,
    penaltyIfUnpaidCents,
    penaltyAvoidableCents,
    penaltyAccruedCents,
    guidanceText,
  };
}

export function buildGuidedOverviewModel(
  summary: TaxSummaryResponse,
  requestedBasis: OverviewBasis,
  opts?: { scheduleAi?: boolean },
): GuidedOverviewModel {
  const fullEarner = summary.earner_breakdown ?? null;
  const remainingPaychecks = Number(fullEarner?.both?.remaining_paychecks || 0);
  const hasYearEndEstimate =
    remainingPaychecks > 0 && Boolean(summary.projected_annual || summary.earner_breakdown);
  const basis: OverviewBasis =
    requestedBasis === 'projected' && hasYearEndEstimate ? 'projected' : 'current';

  const activeAnnual: AnnualTaxesResult =
    basis === 'projected' && summary.projected_annual ? summary.projected_annual : summary.annual;
  const activeQuarterly: QuarterlyPlanResult | null =
    basis === 'projected' && summary.projected_quarterly
      ? summary.projected_quarterly
      : (summary.quarterly ?? null);
  const activeEarnerBreakdown: EarnerBreakdownSummary | null =
    basis === 'projected' ? fullEarner : (summary.current_earner_breakdown ?? fullEarner);

  const scheduleAiChecked = Boolean(opts?.scheduleAi);
  const scheduleAiActive =
    basis === 'current' && Boolean(activeQuarterly?.schedule_ai_enabled || scheduleAiChecked);
  const scheduleAiProjectedNote = basis === 'projected' && scheduleAiChecked;

  const directFallbackByJur = sumDirectPaymentsByJurisdiction(summary.estimated_payments);
  const taxYear = Number(activeAnnual.tax_year || summary.tax_year || new Date().getFullYear());
  const filingDueDate = activeQuarterly?.penalty_summary?.filing_due_date || `${taxYear + 1}-04-15`;
  const filingDueDateLabel = formatIsoMonthDayYear(filingDueDate) || `Apr 15, ${taxYear + 1}`;

  const agencies: GuidedAgencyRowModel[] = [];

  // Federal row
  agencies.push(
    buildAgencyRow({
      key: 'federal',
      stateCode: null,
      name: 'Federal',
      roleLabel: 'US Income Tax',
      formLabel: 'Form 1040',
      hasIncomeTax: true,
      needsConfiguration: false,
      totalTaxCents: Number(activeAnnual.federal?.total_tax_cents || 0),
      rawWithheldCents: Number(activeAnnual.federal?.withheld_cents || 0),
      excessOasdiCreditCents: Number(activeAnnual.federal?.excess_oasdi_credit_cents || 0),
      directPaidFallbackCents: directFallbackByJur.federal ?? 0,
      jurPlan: activeQuarterly?.jurisdictions?.federal,
      scheduleAiActive,
      taxYear,
    }),
  );

  // Active state rows
  const activeStates = Array.isArray(activeAnnual.active_states)
    ? activeAnnual.active_states
    : [...(activeAnnual.california ? ['CA'] : []), ...(activeAnnual.new_york ? ['NY'] : [])];
  const statesMap = activeAnnual.states || {};

  for (const stCode of activeStates) {
    const key = legacyKeyFromStateCode(stCode);
    let stData: AnyStateTaxResult | undefined = statesMap[stCode];
    if (!stData && stCode === 'CA') {
      stData = activeAnnual.california;
    } else if (!stData && stCode === 'NY') {
      stData = activeAnnual.new_york;
    }
    if (!stData) {
      continue;
    }
    const roleLabel = stData.role === 'resident' ? 'Resident State' : 'Non-Resident State';
    let formLabel = `${stCode} State Return`;
    if (stCode === 'CA') {
      formLabel = 'Form 540';
    } else if (stCode === 'NY') {
      formLabel = 'Form IT-203';
    }
    agencies.push(
      buildAgencyRow({
        key,
        stateCode: stCode,
        name: stData.state_name || stCode,
        roleLabel,
        formLabel,
        hasIncomeTax: Boolean(stData.has_income_tax),
        needsConfiguration: Boolean(stData.needs_configuration),
        totalTaxCents: Number(stData.total_tax_cents || 0),
        rawWithheldCents: Number(stData.withheld_cents || 0),
        excessOasdiCreditCents: 0,
        directPaidFallbackCents: directFallbackByJur[key] ?? 0,
        jurPlan: activeQuarterly?.jurisdictions?.[key],
        scheduleAiActive,
        taxYear,
      }),
    );
  }

  let totalTaxCents = 0;
  let totalWithheldAndCreditsCents = 0;
  let totalDirectPaidCents = 0;
  let totalOwedToAgenciesCents = 0;
  let totalExpectedRefundsCents = 0;
  let step1PayNowCents = 0;
  let laterQuartersSafeHarborCents = 0;
  let step2CashDueCents = 0;
  let totalPenaltyIfUnpaidCents = 0;
  let totalPenaltyAvoidableCents = 0;
  let totalPenaltyAccruedCents = 0;

  const step1AtRiskAgencies: GuidedAgencyRowModel[] = [];
  const step2AgencyItems: { key: string; name: string; amountCents: number }[] = [];
  const refundAgencyItems: { key: string; name: string; amountCents: number }[] = [];
  const owedAgencyNames: string[] = [];
  const refundAgencyNames: string[] = [];

  for (const ag of agencies) {
    totalTaxCents += ag.totalTaxCents;
    totalWithheldAndCreditsCents += ag.withheldCents;
    totalDirectPaidCents += ag.directPaidCents;
    if (ag.netDueCents > 0) {
      totalOwedToAgenciesCents += ag.netDueCents;
      owedAgencyNames.push(ag.name);
    } else if (ag.netDueCents < 0) {
      totalExpectedRefundsCents += Math.abs(ag.netDueCents);
      refundAgencyNames.push(ag.name);
      refundAgencyItems.push({ key: ag.key, name: ag.name, amountCents: Math.abs(ag.netDueCents) });
    }

    if (ag.step1PayNowCents > 0) {
      step1PayNowCents += ag.step1PayNowCents;
      step1AtRiskAgencies.push(ag);
    }
    laterQuartersSafeHarborCents += ag.laterQuartersSafeHarborCents;
    if (ag.step2AprilDueCents > 0) {
      step2CashDueCents += ag.step2AprilDueCents;
      step2AgencyItems.push({ key: ag.key, name: ag.name, amountCents: ag.step2AprilDueCents });
    }
    totalPenaltyIfUnpaidCents += ag.penaltyIfUnpaidCents;
    totalPenaltyAvoidableCents += ag.penaltyAvoidableCents;
    totalPenaltyAccruedCents += ag.penaltyAccruedCents;
  }

  const totalPaidCents = totalWithheldAndCreditsCents + totalDirectPaidCents;

  // Earliest upcoming deadline among agencies needing Step 1 payment
  let earliestIso: string | null = null;
  let hasPastDueOnly = false;
  for (const ag of step1AtRiskAgencies) {
    if (ag.nextActionDueDate) {
      if (earliestIso === null || ag.nextActionDueDate < earliestIso) {
        earliestIso = ag.nextActionDueDate;
      }
    } else {
      hasPastDueOnly = true;
    }
  }
  let step1DeadlineLabel = 'Filing';
  if (step1PayNowCents > 0) {
    if (earliestIso) {
      step1DeadlineLabel = formatIsoMonthDayYear(earliestIso) || earliestIso;
    } else if (hasPastDueOnly) {
      step1DeadlineLabel = 'Right Away (Past Due)';
    }
  }

  let verdictText: string;
  if (totalOwedToAgenciesCents > 0 && totalExpectedRefundsCents > 0) {
    const urgentPrefix =
      step1AtRiskAgencies.length > 0
        ? `${step1AtRiskAgencies.length} payment${step1AtRiskAgencies.length === 1 ? '' : 's'} needed now · `
        : '';
    verdictText = `${urgentPrefix}You owe ${formatUsdAbs(totalOwedToAgenciesCents)} (${owedAgencyNames.join(', ')}) · Expected refund ${formatUsdAbs(totalExpectedRefundsCents)} (${refundAgencyNames.join(', ')})`;
  } else if (totalOwedToAgenciesCents > 0) {
    if (step1AtRiskAgencies.length > 0) {
      verdictText = `${step1AtRiskAgencies.length} payment${step1AtRiskAgencies.length === 1 ? '' : 's'} needed now · ${formatUsdAbs(totalOwedToAgenciesCents)} total due by ${filingDueDateLabel}`;
    } else {
      verdictText = `Nothing urgent now · ${formatUsdAbs(totalOwedToAgenciesCents)} due by ${filingDueDateLabel}`;
    }
  } else if (totalExpectedRefundsCents > 0) {
    verdictText = `You’re on track for a ${formatUsdAbs(totalExpectedRefundsCents)} refund`;
  } else {
    verdictText = 'You’re all paid up ($0.00 remaining)';
  }

  let step1SummaryText: string;
  if (step1AtRiskAgencies.length > 0) {
    const payParts = step1AtRiskAgencies.map(
      (ag) => `${ag.name} ${formatUsdAbs(ag.step1PayNowCents)}`,
    );
    const safeNames = agencies
      .filter((ag) => ag.hasIncomeTax && ag.step1PayNowCents === 0)
      .map((ag) => ag.name);
    const penaltyBit =
      totalPenaltyAvoidableCents > 0
        ? ` to avoid ~${formatUsdAbs(totalPenaltyAvoidableCents)} in penalties`
        : ' to avoid underpayment penalties';
    const safeSuffix =
      safeNames.length > 0
        ? `. ${safeNames.join(' & ')} ${safeNames.length === 1 ? 'is' : 'are'} already covered.`
        : '.';
    step1SummaryText = `Pay ${payParts.join(' and ')}${penaltyBit}${safeSuffix}`;
  } else if (laterQuartersSafeHarborCents > 0) {
    step1SummaryText = `Current deadline covered — ${formatUsdAbs(laterQuartersSafeHarborCents)} in later quarterly installments remain.`;
  } else {
    step1SummaryText =
      'All active tax agencies meet Safe Harbor or fall below penalty thresholds — no early payment needed.';
  }

  const nyBaseTax = Number(summary.annual?.new_york?.total_tax_cents || 0);
  const nyProjTax = Number(
    summary.projected_annual?.new_york?.total_tax_cents ??
      summary.earner_breakdown?.both?.states?.NY?.projected_tax_liability_cents ??
      nyBaseTax,
  );
  const nyProjectedDeltaCents = nyProjTax - nyBaseTax;

  const baseTotalTax = Number(summary.annual?.combined?.total_income_tax_cents || 0);
  const projTotalTax = Number(
    summary.projected_annual?.combined?.total_income_tax_cents ?? baseTotalTax,
  );
  const totalProjectedTaxDeltaCents = projTotalTax - baseTotalTax;

  const hasScheduledRsus = Number(summary.rsu_projection?.projected_gross_cents || 0) > 0;

  return {
    basis,
    remainingPaychecks,
    hasYearEndEstimate,
    hasScheduledRsus,
    activeAnnual,
    activeQuarterly,
    activeEarnerBreakdown,
    actionPlan: {
      taxYear,
      filingDueDate,
      filingDueDateLabel,
      totalTaxCents,
      totalWithheldAndCreditsCents,
      totalDirectPaidCents,
      totalPaidCents,
      totalOwedToAgenciesCents,
      totalExpectedRefundsCents,
      verdictText,
      step1PayNowCents,
      laterQuartersSafeHarborCents,
      step1DeadlineLabel,
      step1AtRiskAgencies,
      step1SingleAgency: step1AtRiskAgencies.length === 1 ? step1AtRiskAgencies[0]! : null,
      step1SummaryText,
      step2CashDueCents,
      step2AgencyItems,
      refundAgencyItems,
      totalPenaltyIfUnpaidCents,
      totalPenaltyAvoidableCents,
      totalPenaltyAccruedCents,
      hasPenaltyRisk: totalPenaltyIfUnpaidCents > 0 || step1PayNowCents > 0,
    },
    agencies,
    nyProjectedDeltaCents,
    totalProjectedTaxDeltaCents,
    scheduleAiProjectedNote,
  };
}
