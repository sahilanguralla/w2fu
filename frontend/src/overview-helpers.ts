import type { QuarterlyPlanResult, TaxWaterfallResponse } from '../../shared/types';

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
      if (q?.status === 'past_due_shortfall' || (q?.status === 'upcoming' && shortfall > 0)) {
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
