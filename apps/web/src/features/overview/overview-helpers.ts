import type {
  EarnerBreakdownSummary,
  EarnerJurisdictionMetrics,
  EarnerJurisdictionStanding,
  EarnerOverpaymentSummary,
  EarnerPaymentStanding,
  EarnerPaymentStatus,
  EarnerViewSummary,
  QuarterlyPlanResult,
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
