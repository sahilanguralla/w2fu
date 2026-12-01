import type {
  RsuGrantRecord,
  RsuVestProjectionEvent,
  RsuVestRecord,
  RsuYearProjection,
  VestStatus,
} from '../shared/types.js';
import {
  Decimal,
  DecimalValue,
  HUNDRED,
  ZERO,
  parseDecimal,
  parseRate,
  roundCents,
} from './decimal.js';

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function requireNonnegInt(value: unknown, fieldName: string): number {
  if (!isInt(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

function parseDateIso(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.length >= 10) {
    const head = value.slice(0, 10);
    if (!ISO_DATE_RE.test(head)) return null;
    const [y, m, d] = head.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m! - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return head;
  }
  return null;
}

/**
 * Return [ca_pct, ny_pct] percentages in [0, 100] from workdays or explicit pcts.
 */
export function computeGrantAllocation(
  grant: Partial<RsuGrantRecord> | Record<string, unknown>,
): [DecimalValue, DecimalValue] {
  const g = grant as Record<string, unknown>;
  const nyWorkdays = g.ny_workdays;
  const totalWorkdays = g.total_workdays;

  if (
    nyWorkdays !== null &&
    nyWorkdays !== undefined &&
    totalWorkdays !== null &&
    totalWorkdays !== undefined
  ) {
    if (!isInt(nyWorkdays) || !isInt(totalWorkdays)) {
      throw new Error('ny_workdays and total_workdays must be integers');
    }
    if (totalWorkdays <= 0) {
      throw new Error(`total_workdays must be > 0, got ${totalWorkdays}`);
    }
    if (nyWorkdays < 0 || nyWorkdays > totalWorkdays) {
      throw new Error(
        `ny_workdays (${nyWorkdays}) must be between 0 and total_workdays (${totalWorkdays})`,
      );
    }
    const nyPct = new Decimal(nyWorkdays)
      .div(new Decimal(totalWorkdays))
      .times(HUNDRED)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const caPct = HUNDRED.minus(nyPct);
    return [caPct, nyPct];
  }

  const rawNy = g.ny_allocation_pct;
  const rawCa = g.ca_allocation_pct;
  if ((rawNy === null || rawNy === undefined) && (rawCa === null || rawCa === undefined)) {
    return [HUNDRED, ZERO];
  }

  if (rawNy !== null && rawNy !== undefined && (rawCa === null || rawCa === undefined)) {
    const nyPct = parseDecimal(rawNy, 'ny_allocation_pct');
    if (nyPct.lt(ZERO) || nyPct.gt(HUNDRED)) {
      throw new Error(`ny_allocation_pct must be in [0, 100], got ${nyPct.toString()}`);
    }
    return [HUNDRED.minus(nyPct), nyPct];
  }

  if ((rawNy === null || rawNy === undefined) && rawCa !== null && rawCa !== undefined) {
    const caPct = parseDecimal(rawCa, 'ca_allocation_pct');
    if (caPct.lt(ZERO) || caPct.gt(HUNDRED)) {
      throw new Error(`ca_allocation_pct must be in [0, 100], got ${caPct.toString()}`);
    }
    return [caPct, HUNDRED.minus(caPct)];
  }

  const caPct = parseDecimal(rawCa, 'ca_allocation_pct');
  const nyPct = parseDecimal(rawNy, 'ny_allocation_pct');
  if (caPct.lt(ZERO) || caPct.gt(HUNDRED)) {
    throw new Error(`ca_allocation_pct must be in [0, 100], got ${caPct.toString()}`);
  }
  if (nyPct.lt(ZERO) || nyPct.gt(HUNDRED)) {
    throw new Error(`ny_allocation_pct must be in [0, 100], got ${nyPct.toString()}`);
  }
  if (caPct.plus(nyPct).gt(HUNDRED)) {
    throw new Error(
      `ca_allocation_pct (${caPct.toString()}) + ny_allocation_pct (${nyPct.toString()}) cannot exceed 100`,
    );
  }
  return [caPct, nyPct];
}

function resolveGrant(
  vest: Record<string, unknown>,
  grantsById: Map<number, Record<string, unknown>>,
  grantsByLabel: Map<string, Record<string, unknown>>,
): Record<string, unknown> {
  const grantId = vest.grant_id;
  if (grantId !== null && grantId !== undefined && isInt(grantId)) {
    const byId = grantsById.get(grantId);
    if (byId) return byId;
  }
  const grantLabel = vest.grant_label;
  if (typeof grantLabel === 'string') {
    const byLabel = grantsByLabel.get(grantLabel);
    if (byLabel) return byLabel;
  }
  throw new Error(
    `Vest references unknown grant: grant_id=${String(grantId)}, grant_label=${String(grantLabel)}`,
  );
}

/**
 * Project annual RSU gross income, CA/NY sourcing, and supplemental sell-to-cover withholding.
 */
export function projectRsuYear(
  grants: Array<Partial<RsuGrantRecord> | Record<string, unknown>>,
  vests: Array<Partial<RsuVestRecord> | Record<string, unknown>>,
  taxYear: number,
  opts?: {
    scenarioPriceCents?: number | null;
    fedSuppRate?: DecimalValue | string | number;
    caSuppRate?: DecimalValue | string | number;
    nySuppRate?: DecimalValue | string | number;
  },
): RsuYearProjection {
  if (!isInt(taxYear) || taxYear < 2000 || taxYear > 2099) {
    throw new Error(`Invalid tax_year: ${String(taxYear)}`);
  }
  const scenarioPriceCents = opts?.scenarioPriceCents ?? null;
  if (scenarioPriceCents !== null) {
    requireNonnegInt(scenarioPriceCents, 'scenario_price_cents');
  }

  const fedRate = parseRate(opts?.fedSuppRate ?? '0.22', 'fed_supp_rate');
  const caRate = parseRate(opts?.caSuppRate ?? '0.1023', 'ca_supp_rate');
  const nyRate = parseRate(opts?.nySuppRate ?? '0.1170', 'ny_supp_rate');

  const grantsById = new Map<number, Record<string, unknown>>();
  const grantsByLabel = new Map<string, Record<string, unknown>>();
  for (const rawG of grants) {
    const g = rawG as Record<string, unknown>;
    if (g.id !== null && g.id !== undefined) {
      grantsById.set(Number(g.id), g);
    }
    if (g.grant_label) {
      grantsByLabel.set(String(g.grant_label), g);
    }
  }

  const yearPrefix = `${taxYear}-`;
  const yearVests: Array<{
    vDate: string;
    gid: number;
    vid: number;
    vest: Record<string, unknown>;
  }> = [];

  for (let idx = 0; idx < vests.length; idx++) {
    const vest = vests[idx]! as Record<string, unknown>;
    const vDate = parseDateIso(vest.vest_date);
    if (vDate === null || !vDate.startsWith(yearPrefix)) {
      continue;
    }
    const gid = isInt(vest.grant_id) ? vest.grant_id : 0;
    const vid = isInt(vest.id) ? vest.id : idx;
    yearVests.push({ vDate, gid, vid, vest });
  }

  yearVests.sort((a, b) => a.vDate.localeCompare(b.vDate) || a.gid - b.gid || a.vid - b.vid);

  let vestedGrossCents = 0;
  let projectedGrossCents = 0;
  let nySourcedCents = 0;
  let caSourcedCents = 0;
  let actualTotalTaxesCents = 0;
  let projectedFedWhCents = 0;
  let projectedCaWhCents = 0;
  let projectedNyWhCents = 0;
  let userGrossCents = 0;
  let spouseGrossCents = 0;
  const vestEvents: RsuVestProjectionEvent[] = [];

  for (const { vDate, vest } of yearVests) {
    const grant = resolveGrant(vest, grantsById, grantsByLabel);
    const [caPct, nyPct] = computeGrantAllocation(grant);
    const hasWorkdays =
      grant.ny_workdays !== null &&
      grant.ny_workdays !== undefined &&
      grant.total_workdays !== null &&
      grant.total_workdays !== undefined;

    const shares = parseDecimal(vest.shares ?? 0, 'shares');
    if (shares.lt(ZERO)) {
      throw new Error(`shares must be non-negative, got ${shares.toString()}`);
    }

    const statusRaw = String(vest.status ?? 'projected').toLowerCase();
    if (statusRaw !== 'vested' && statusRaw !== 'projected') {
      throw new Error(`Unsupported vest status: ${statusRaw}`);
    }
    const status = statusRaw as VestStatus;

    let priceCents: number;
    let grossCents: number;
    if (status === 'vested') {
      if (vest.actual_gross_cents !== null && vest.actual_gross_cents !== undefined) {
        grossCents = requireNonnegInt(vest.actual_gross_cents, 'actual_gross_cents');
        if (vest.actual_fmv_cents !== null && vest.actual_fmv_cents !== undefined) {
          priceCents = requireNonnegInt(vest.actual_fmv_cents, 'actual_fmv_cents');
        } else if (shares.gt(ZERO)) {
          priceCents = roundCents(new Decimal(grossCents).div(shares));
        } else {
          priceCents = 0;
        }
      } else if (vest.actual_fmv_cents !== null && vest.actual_fmv_cents !== undefined) {
        priceCents = requireNonnegInt(vest.actual_fmv_cents, 'actual_fmv_cents');
        grossCents = roundCents(shares.times(new Decimal(priceCents)));
      } else {
        priceCents = 0;
        grossCents = 0;
      }
      vestedGrossCents += grossCents;
    } else {
      const rawAssumed = grant.assumed_share_price_cents;
      priceCents =
        scenarioPriceCents !== null
          ? scenarioPriceCents
          : requireNonnegInt(rawAssumed ?? 0, 'assumed_share_price_cents');
      grossCents = roundCents(shares.times(new Decimal(priceCents)));
      projectedGrossCents += grossCents;
    }

    const owner = String(grant.owner ?? 'user').toLowerCase();
    if (owner === 'spouse') {
      spouseGrossCents += grossCents;
    } else {
      userGrossCents += grossCents;
    }

    const vestNyCents = roundCents(new Decimal(grossCents).times(nyPct).div(HUNDRED));
    const vestCaCents = caPct.plus(nyPct).equals(HUNDRED)
      ? grossCents - vestNyCents
      : roundCents(new Decimal(grossCents).times(caPct).div(HUNDRED));

    nySourcedCents += vestNyCents;
    caSourcedCents += vestCaCents;

    let actualTaxes: number | null;
    let fedWh: number;
    let caWh: number;
    let nyWh: number;
    let taxesUsed: number;

    if (
      status === 'vested' &&
      vest.total_taxes_cents !== null &&
      vest.total_taxes_cents !== undefined
    ) {
      actualTaxes = requireNonnegInt(vest.total_taxes_cents, 'total_taxes_cents');
      actualTotalTaxesCents += actualTaxes;
      fedWh = 0;
      caWh = 0;
      nyWh = 0;
      taxesUsed = actualTaxes;
    } else {
      actualTaxes = null;
      fedWh = roundCents(new Decimal(grossCents).times(fedRate));
      caWh = roundCents(new Decimal(vestCaCents).times(caRate));
      nyWh = roundCents(new Decimal(vestNyCents).times(nyRate));
      projectedFedWhCents += fedWh;
      projectedCaWhCents += caWh;
      projectedNyWhCents += nyWh;
      taxesUsed = fedWh + caWh + nyWh;
    }

    vestEvents.push({
      id: (vest.id as number | null | undefined) ?? undefined,
      grant_id: (grant.id ?? vest.grant_id) as number | null | undefined,
      grant_label: String(grant.grant_label ?? ''),
      ticker: String(grant.ticker ?? ''),
      owner,
      vest_date: vDate,
      shares: shares.toString(),
      status,
      price_cents: priceCents,
      gross_cents: grossCents,
      ca_allocation_pct: hasWorkdays ? caPct.toFixed(4) : caPct.toString(),
      ny_allocation_pct: hasWorkdays ? nyPct.toFixed(4) : nyPct.toString(),
      ca_sourced_cents: vestCaCents,
      ny_sourced_cents: vestNyCents,
      actual_total_taxes_cents: actualTaxes,
      projected_fed_wh_cents: fedWh,
      projected_ca_wh_cents: caWh,
      projected_ny_wh_cents: nyWh,
      total_taxes_cents: taxesUsed,
    });
  }

  const totalGrossCents = vestedGrossCents + projectedGrossCents;
  const totalProjectedWhCents = projectedFedWhCents + projectedCaWhCents + projectedNyWhCents;

  return {
    tax_year: taxYear,
    total_gross_cents: totalGrossCents,
    vested_gross_cents: vestedGrossCents,
    projected_gross_cents: projectedGrossCents,
    user_gross_cents: userGrossCents,
    spouse_gross_cents: spouseGrossCents,
    ny_sourced_cents: nySourcedCents,
    ca_sourced_cents: caSourcedCents,
    actual_total_taxes_cents: actualTotalTaxesCents,
    projected_fed_wh_cents: projectedFedWhCents,
    projected_ca_wh_cents: projectedCaWhCents,
    projected_ny_wh_cents: projectedNyWhCents,
    total_projected_wh_cents: totalProjectedWhCents,
    vest_events: vestEvents,
  };
}
