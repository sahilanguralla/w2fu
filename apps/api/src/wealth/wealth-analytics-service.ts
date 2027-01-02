import {
  resolvePrimaryDataSource,
  type AccountRecord,
  type HistoryCoverage,
  type LinkedWealthProvider,
  type OwnerRole,
  type RsuBalanceMode,
  type SourcePriority,
  type StockHistoricalPoint,
  type StockHistoricalSeriesRecord,
  type StockPeriodReturnRecord,
  type StockPriceServicePort,
  type StockQuoteRecord,
  type TaxSummaryResponse,
  type TaxWrapper,
  type WealthAccessibleBucketSummary,
  type WealthAccountTreeItem,
  type WealthAnalyticsServicePort,
  type WealthBalanceSnapshotRecord,
  type WealthBucketScope,
  type WealthBucketsBreakdown,
  type WealthBucketSummary,
  type WealthDataSource,
  type WealthHoldingDetail,
  type WealthHoldingRecord,
  type WealthHoldingsQuery,
  type WealthHoldingsResponse,
  type WealthHoldingSnapshotRecord,
  type WealthIndividualBreakdown,
  type WealthLiquidCashSummary,
  type WealthNonUsdAccountSummary,
  type WealthOverviewQuery,
  type WealthOverviewResponse,
  type WealthOwnerScope,
  type WealthPeriod,
  type WealthRetirementBucketSummary,
  type WealthRsuOverlaySummary,
  type WealthTaxOverlaySummary,
  type WealthTransactionItem,
  type WealthTransactionRecord,
  type WealthTransactionsQuery,
  type WealthTransactionsResponse,
  type WealthTrendPoint,
  type WealthWrapperAllocationItem,
} from '@w2fu/shared';
import type { DatabasePort } from '../types/db.js';
import { Decimal, HUNDRED, ZERO, parseDecimal, roundCents } from '../decimal.js';
import { computeGrantAllocation } from '../rsu-schedule.js';
import { normalizeTicker } from '../stock-price-service.js';
import { TaxSummaryService } from '../tax-summary-service.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;
const RSU_FED_SUPP_RATE = new Decimal('0.22');
const RSU_CA_SUPP_RATE = new Decimal('0.1023');
const RSU_NY_SUPP_RATE = new Decimal('0.1170');
const LIQUID_CASH_SUBTYPES = new Set(['checking', 'savings', 'money_market']);

const PERIOD_DAYS: Record<WealthPeriod, number> = {
  '1D': 1,
  '1W': 7,
  '1M': 30,
  '1Y': 365,
};

const WRAPPER_LABELS: Record<TaxWrapper, string> = {
  taxable: 'Taxable',
  hsa: 'HSA',
  tax_deferred_401k_ira: '401(k) / IRA',
  roth: 'Roth',
  '529': '529 Plan',
  credit_card: 'Credit Cards',
  real_estate: 'Real Estate',
  loan_mortgage: 'Mortgage & Loans',
  other_asset: 'Other Assets',
  other_liability: 'Other Liabilities',
};

const WRAPPER_ORDER: readonly TaxWrapper[] = [
  'taxable',
  'tax_deferred_401k_ira',
  'roth',
  'hsa',
  '529',
  'real_estate',
  'other_asset',
  'credit_card',
  'loan_mortgage',
  'other_liability',
];

function toIsoDate(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.length >= 10) {
    const head = value.slice(0, 10);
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

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const utcMs = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(utcMs + deltaDays * MS_PER_DAY).toISOString().slice(0, 10);
}

function buildDateRange(startDate: string, endDate: string): string[] {
  const dates: string[] = [];
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  for (let ms = startMs; ms <= endMs; ms += MS_PER_DAY) {
    dates.push(new Date(ms).toISOString().slice(0, 10));
  }
  return dates;
}

function normalizeCurrency(raw: string | null | undefined): string {
  return (raw ?? 'USD').trim().toUpperCase() || 'USD';
}

function normalizePeriod(raw: unknown): WealthPeriod {
  if (raw === '1D' || raw === '1W' || raw === '1M' || raw === '1Y') return raw;
  return '1M';
}

function normalizeOwnerScope(raw: unknown): WealthOwnerScope {
  if (raw === 'overall' || raw === 'user' || raw === 'spouse' || raw === 'joint') return raw;
  return 'overall';
}

function normalizeWealthBucketScope(raw: unknown): WealthBucketScope {
  if (raw === 'total' || raw === 'accessible' || raw === 'retirement') return raw;
  return 'total';
}

export function isCreditCardAccount(
  account: Pick<AccountRecord, 'tax_wrapper' | 'account_subtype'>,
): boolean {
  return account.tax_wrapper === 'credit_card' || account.account_subtype === 'credit_card';
}

/**
 * Classify an active Net-Worth account into either 'accessible' (readily accessible cash,
 * taxable brokerage/vested equity plans, and optionally credit cards) or 'retirement'
 * (401k/IRA/Roth/HSA/529, real estate, other assets, mortgages/loans, and credit cards
 * when not deducted from accessible). Guarantees Accessible + Retirement === Total exactly.
 */
export function classifyAccountWealthBucket(
  account: Pick<AccountRecord, 'account_kind' | 'tax_wrapper' | 'account_subtype'>,
  deductCardsFromAccessible = true,
): 'accessible' | 'retirement' {
  if (isCreditCardAccount(account)) {
    return deductCardsFromAccessible ? 'accessible' : 'retirement';
  }
  if (
    account.account_kind !== 'liability' &&
    account.tax_wrapper === 'taxable' &&
    account.account_subtype !== 'rsu_vesting'
  ) {
    return 'accessible';
  }
  return 'retirement';
}

/**
 * Resolve a balance snapshot's effective balance at read time based on the account's
 * rsu_balance_mode so switching between full_balance / available_only / exclude_unvested
 * is instant, reversible, and never creates a bogus historical crash cliff.
 */
export function resolveEffectiveSnapshotBalanceCents(
  snap: {
    balance_cents: number;
    available_balance_cents: number | null;
    source: WealthDataSource;
  },
  account?: Pick<AccountRecord, 'account_kind' | 'rsu_balance_mode'>,
): number {
  if (account?.rsu_balance_mode === 'available_only') {
    if (snap.source === 'manual') {
      return snap.balance_cents;
    }
    if (snap.available_balance_cents !== null && snap.available_balance_cents !== undefined) {
      const raw = Math.trunc(snap.available_balance_cents);
      const isLiab = account.account_kind === 'liability';
      const signed = isLiab && raw > 0 ? -raw : raw;
      return signed === 0 ? 0 : signed;
    }
    return 0;
  }
  return snap.balance_cents;
}

function roundPct2(diff: number, base: number): number {
  return Number(
    new Decimal(diff).div(base).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
  );
}

function getOwnershipMultiplier(
  accountOwner: OwnerRole,
  scope: WealthOwnerScope,
  includeHalfJoint: boolean,
): number {
  if (scope === 'overall') return 1;
  if (scope === 'joint') return accountOwner === 'joint' ? 1 : 0;
  if (accountOwner === scope) return 1;
  if (accountOwner === 'joint' && includeHalfJoint) return 0.5;
  return 0;
}

function applyWeight(cents: number, weight: number): number {
  if (weight === 1) return cents;
  if (weight === 0) return 0;
  return roundCents(new Decimal(cents).times(weight));
}

function priorityOrder(priority: SourcePriority | undefined): WealthDataSource[] {
  if (priority === 'manual_only') return ['manual'];
  if (priority === 'simplefin_first') return ['simplefin', 'snaptrade', 'manual'];
  return ['snaptrade', 'simplefin', 'manual'];
}

function pickWinningSource(
  availableSources: ReadonlySet<WealthDataSource>,
  priority: SourcePriority | undefined,
): WealthDataSource | null {
  for (const candidate of priorityOrder(priority)) {
    if (availableSources.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function calcDeltaAndPct(
  latestCents: number,
  baselineCents: number,
  pctBaseCents: number = baselineCents,
): { deltaCents: number; deltaPct: number | null } {
  const deltaCents = latestCents - baselineCents;
  const denom = Math.abs(pctBaseCents);
  const deltaPct = denom > 0 ? roundPct2(deltaCents, denom) : null;
  return { deltaCents, deltaPct };
}

function findLatestPointOnOrBefore(
  points: readonly StockHistoricalPoint[],
  targetDate: string,
): StockHistoricalPoint | null {
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const pt = points[i];
    if (pt && pt.date <= targetDate) return pt;
  }
  return null;
}

interface NormalizedSnapshot {
  date: string;
  balance_cents: number;
  raw_balance_cents: number;
  available_balance_cents: number | null;
  source: WealthDataSource;
}

interface WeightedAccountRef {
  account: AccountRecord;
  weight: number;
}

interface SeriesSummary {
  coverage: HistoryCoverage;
  baselineDate: string | null;
  assetsCents: number;
  liabilitiesCents: number;
  netWorthCents: number;
  baselineNetWorthCents: number | null;
  deltaCents: number | null;
  deltaPct: number | null;
  trend: {
    date: string;
    net_worth_cents: number;
    assets_cents: number;
    liabilities_cents: number;
  }[];
}

function buildBalanceSeries(
  refs: readonly WeightedAccountRef[],
  snapsByAccount: ReadonlyMap<number, readonly NormalizedSnapshot[]>,
  windowStartDate: string,
  asOfDate: string,
): SeriesSummary {
  let earliestDate: string | null = null;
  for (const ref of refs) {
    const snaps = snapsByAccount.get(ref.account.id);
    if (!snaps || snaps.length === 0) continue;
    const first = snaps[0]!.date;
    if (earliestDate === null || first < earliestDate) {
      earliestDate = first;
    }
  }

  if (earliestDate === null) {
    return {
      coverage: 'none',
      baselineDate: null,
      assetsCents: 0,
      liabilitiesCents: 0,
      netWorthCents: 0,
      baselineNetWorthCents: null,
      deltaCents: null,
      deltaPct: null,
      trend: [],
    };
  }

  const coverage: HistoryCoverage = earliestDate > windowStartDate ? 'partial' : 'full';
  const startDate = coverage === 'partial' ? earliestDate : windowStartDate;
  const dates = buildDateRange(startDate, asOfDate);

  const cursors = refs.map(() => -1);
  const trend: {
    date: string;
    net_worth_cents: number;
    assets_cents: number;
    liabilities_cents: number;
  }[] = [];

  for (const date of dates) {
    let assets = 0;
    let liabilities = 0;
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i]!;
      const snaps = snapsByAccount.get(ref.account.id);
      if (!snaps || snaps.length === 0) continue;
      let idx = cursors[i]!;
      while (idx + 1 < snaps.length && snaps[idx + 1]!.date <= date) {
        idx += 1;
      }
      cursors[i] = idx;
      // Carry backward the earliest known balance for dates prior to an account's first
      // snapshot so newly connected accounts do not appear as $0 -> full-balance gains/losses.
      const snap = snaps[idx >= 0 ? idx : 0]!;
      const weighted = applyWeight(snap.balance_cents, ref.weight);
      if (weighted >= 0) {
        assets += weighted;
      } else {
        liabilities += weighted;
      }
    }
    trend.push({
      date,
      assets_cents: assets,
      liabilities_cents: liabilities,
      net_worth_cents: assets + liabilities,
    });
  }

  const firstPt = trend[0]!;
  const lastPt = trend.at(-1)!;
  const { deltaCents, deltaPct } = calcDeltaAndPct(lastPt.net_worth_cents, firstPt.net_worth_cents);

  return {
    coverage,
    baselineDate: startDate,
    assetsCents: lastPt.assets_cents,
    liabilitiesCents: lastPt.liabilities_cents,
    netWorthCents: lastPt.net_worth_cents,
    baselineNetWorthCents: firstPt.net_worth_cents,
    deltaCents,
    deltaPct,
    trend,
  };
}

interface UnvestedGrantSummary {
  owner: 'user' | 'spouse';
  ticker: string;
  shares: InstanceType<typeof Decimal>;
  assumedPriceCents: number;
  caPct: InstanceType<typeof Decimal>;
  nyPct: InstanceType<typeof Decimal>;
}

interface RsuBreakdownValue {
  grossCents: number;
  taxCents: number;
  afterTaxCents: number;
}

function computeGrantRsuValue(grant: UnvestedGrantSummary, priceCents: number): RsuBreakdownValue {
  const grossCents = roundCents(grant.shares.times(new Decimal(priceCents)));
  const nySourced = roundCents(new Decimal(grossCents).times(grant.nyPct).div(HUNDRED));
  const caSourced = grant.caPct.plus(grant.nyPct).equals(HUNDRED)
    ? grossCents - nySourced
    : roundCents(new Decimal(grossCents).times(grant.caPct).div(HUNDRED));
  const fedTax = roundCents(new Decimal(grossCents).times(RSU_FED_SUPP_RATE));
  const caTax = roundCents(new Decimal(caSourced).times(RSU_CA_SUPP_RATE));
  const nyTax = roundCents(new Decimal(nySourced).times(RSU_NY_SUPP_RATE));
  const taxCents = fedTax + caTax + nyTax;
  return {
    grossCents,
    taxCents,
    afterTaxCents: grossCents - taxCents,
  };
}

interface UnpaidTaxBreakdown {
  annualAccruedTaxCents: number;
  ytdWithholdingCents: number;
  estimatedPaymentsCents: number;
  totalUnpaidCents: number;
  byOwner: Record<OwnerRole, number>;
}

function apportionUnpaidTax(
  totalUnpaidCents: number,
  userSharePctRaw: unknown,
  spouseSharePctRaw: unknown,
): Record<OwnerRole, number> {
  if (totalUnpaidCents <= 0) {
    return { user: 0, spouse: 0, joint: 0 };
  }
  let userPct = ZERO;
  let spousePct = ZERO;
  try {
    userPct = Decimal.max(ZERO, parseDecimal(userSharePctRaw ?? 0, 'userSharePct'));
  } catch {
    userPct = ZERO;
  }
  try {
    spousePct = Decimal.max(ZERO, parseDecimal(spouseSharePctRaw ?? 0, 'spouseSharePct'));
  } catch {
    spousePct = ZERO;
  }
  const sum = userPct.plus(spousePct);
  if (sum.gt(ZERO)) {
    const userPart = roundCents(new Decimal(totalUnpaidCents).times(userPct).div(sum));
    return {
      user: userPart,
      spouse: totalUnpaidCents - userPart,
      joint: 0,
    };
  }
  const userPart = roundCents(new Decimal(totalUnpaidCents).times('0.5'));
  return {
    user: userPart,
    spouse: totalUnpaidCents - userPart,
    joint: 0,
  };
}

function getHoldingPeriodReturnFields(
  ret: StockPeriodReturnRecord | undefined,
  period: WealthPeriod,
): { changeCents: number | null; changePct: number | null; refPriceCents: number | null } {
  if (!ret || ret.source === 'unavailable') {
    return { changeCents: null, changePct: null, refPriceCents: null };
  }
  if (period === '1D') {
    return {
      changeCents: ret.change_1d_cents,
      changePct: ret.change_1d_pct,
      refPriceCents: ret.reference_prices?.['1D'] ?? null,
    };
  }
  if (period === '1W') {
    return {
      changeCents: ret.change_1w_cents,
      changePct: ret.change_1w_pct,
      refPriceCents: ret.reference_prices?.['1W'] ?? null,
    };
  }
  if (period === '1M') {
    return {
      changeCents: ret.change_1m_cents,
      changePct: ret.change_1m_pct,
      refPriceCents: ret.reference_prices?.['1M'] ?? null,
    };
  }
  return {
    changeCents: ret.change_1y_cents,
    changePct: ret.change_1y_pct,
    refPriceCents: ret.reference_prices?.['1Y'] ?? null,
  };
}

function getSafeTicker(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    return normalizeTicker(raw);
  } catch {
    return null;
  }
}

export interface TaxSummaryServiceLike {
  getYearSummary(
    taxYear: number,
    opts?: { asOfDate?: string | Date | null; includeProjectedRsus?: boolean },
  ): Promise<TaxSummaryResponse>;
}

export interface WealthAnalyticsServiceOptions {
  db: DatabasePort;
  stockPriceService?: StockPriceServicePort | null;
  taxSummaryService?: TaxSummaryServiceLike | null;
  now?: () => Date;
}

export class WealthAnalyticsService implements WealthAnalyticsServicePort {
  private readonly db: DatabasePort;

  private readonly stockPriceService: StockPriceServicePort | null;

  private readonly taxSummaryService: TaxSummaryServiceLike;

  private readonly now: () => Date;

  constructor(opts: WealthAnalyticsServiceOptions) {
    this.db = opts.db;
    this.stockPriceService = opts.stockPriceService ?? null;
    this.taxSummaryService = opts.taxSummaryService ?? new TaxSummaryService(opts.db);
    this.now = opts.now ?? (() => new Date());
  }

  private resolveAsOfDate(raw?: string): string {
    const parsed = toIsoDate(raw);
    return parsed ?? this.now().toISOString().slice(0, 10);
  }

  private groupSnapshotsByAccount(
    snapshots: readonly WealthBalanceSnapshotRecord[],
    accountsById?: ReadonlyMap<number, AccountRecord>,
  ): Map<number, NormalizedSnapshot[]> {
    const map = new Map<number, NormalizedSnapshot[]>();
    for (const snap of snapshots) {
      const date = toIsoDate(snap.snapshot_date);
      if (!date) continue;
      const rawBalanceCents = Number(snap.balance_cents);
      const availableBalanceCents =
        snap.available_balance_cents !== null && snap.available_balance_cents !== undefined
          ? Number(snap.available_balance_cents)
          : null;
      const effectiveBalanceCents = resolveEffectiveSnapshotBalanceCents(
        {
          balance_cents: rawBalanceCents,
          available_balance_cents: availableBalanceCents,
          source: snap.source,
        },
        accountsById?.get(snap.account_id),
      );
      const entry: NormalizedSnapshot = {
        date,
        balance_cents: effectiveBalanceCents,
        raw_balance_cents: rawBalanceCents,
        available_balance_cents: availableBalanceCents,
        source: snap.source,
      };
      const list = map.get(snap.account_id);
      if (list) list.push(entry);
      else map.set(snap.account_id, [entry]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    }
    return map;
  }

  private resolveWinningHoldingsByAccount(
    accounts: readonly AccountRecord[],
    allHoldings: readonly WealthHoldingRecord[],
  ): Map<number, WealthHoldingRecord[]> {
    const rawByAcct = new Map<number, WealthHoldingRecord[]>();
    const sourcesByAcct = new Map<number, Set<WealthDataSource>>();
    for (const h of allHoldings) {
      const list = rawByAcct.get(h.account_id);
      if (list) list.push(h);
      else rawByAcct.set(h.account_id, [h]);
      let srcs = sourcesByAcct.get(h.account_id);
      if (!srcs) {
        srcs = new Set<WealthDataSource>();
        sourcesByAcct.set(h.account_id, srcs);
      }
      srcs.add(h.source);
    }

    const result = new Map<number, WealthHoldingRecord[]>();
    for (const acct of accounts) {
      const srcs = sourcesByAcct.get(acct.id);
      if (!srcs || srcs.size === 0) {
        result.set(acct.id, []);
        continue;
      }
      const winner = pickWinningSource(srcs, acct.holdings_source_priority);
      if (!winner) {
        result.set(acct.id, []);
        continue;
      }
      const rows = (rawByAcct.get(acct.id) ?? []).filter((h) => h.source === winner);
      result.set(acct.id, rows);
    }
    return result;
  }

  private async loadUnpaidTaxBreakdown(
    taxYear: number,
    asOfDate: string,
  ): Promise<UnpaidTaxBreakdown> {
    const summary = await this.taxSummaryService.getYearSummary(taxYear, {
      asOfDate,
      includeProjectedRsus: false,
    });
    const ceb = summary.current_earner_breakdown;
    if (!ceb) {
      return {
        annualAccruedTaxCents: 0,
        ytdWithholdingCents: 0,
        estimatedPaymentsCents: 0,
        totalUnpaidCents: 0,
        byOwner: { user: 0, spouse: 0, joint: 0 },
      };
    }
    const annualAccruedTaxCents = Math.max(0, Number(ceb.both.total.projected_tax_liability_cents));
    const ytdWithholdingCents = Number(ceb.both.total.withheld_ytd_cents);
    const estimatedPaymentsCents = Number(ceb.both.total.direct_payments_cents);
    const totalUnpaidCents = Math.max(0, Number(ceb.both.total.projected_balance_due_cents));
    return {
      annualAccruedTaxCents,
      ytdWithholdingCents,
      estimatedPaymentsCents,
      totalUnpaidCents,
      byOwner: apportionUnpaidTax(
        totalUnpaidCents,
        ceb.user?.income_share_pct,
        ceb.spouse?.income_share_pct,
      ),
    };
  }

  private async loadUnvestedGrants(asOfDate: string): Promise<{
    grants: UnvestedGrantSummary[];
    quotes: Record<string, StockQuoteRecord>;
    series: Record<string, StockHistoricalSeriesRecord>;
  }> {
    const [rawGrants, rawVests] = await Promise.all([
      this.db.listRsuGrants(),
      this.db.listRsuVests(),
    ]);

    const sharesByGrant = new Map<number, InstanceType<typeof Decimal>>();
    for (const v of rawVests) {
      if (v.status !== 'projected') continue;
      const vDate = toIsoDate(v.vest_date);
      if (!vDate || vDate < asOfDate) continue;
      let sharesDec = ZERO;
      try {
        sharesDec = parseDecimal(v.shares, 'vest.shares');
      } catch {
        continue;
      }
      if (sharesDec.lte(ZERO)) continue;
      const prev = sharesByGrant.get(v.grant_id) ?? ZERO;
      sharesByGrant.set(v.grant_id, prev.plus(sharesDec));
    }

    const grants: UnvestedGrantSummary[] = [];
    const tickersSet = new Set<string>();
    for (const g of rawGrants) {
      const totalShares = sharesByGrant.get(g.id);
      if (!totalShares || totalShares.lte(ZERO)) continue;
      let caPct = new Decimal(100);
      let nyPct = ZERO;
      try {
        [caPct, nyPct] = computeGrantAllocation(g);
      } catch {
        caPct = new Decimal(100);
        nyPct = ZERO;
      }
      const ticker = getSafeTicker(g.ticker) ?? '';
      if (ticker) tickersSet.add(ticker);
      grants.push({
        owner: g.owner === 'spouse' ? 'spouse' : 'user',
        ticker,
        shares: totalShares,
        assumedPriceCents: Math.max(0, Number(g.assumed_share_price_cents ?? 0)),
        caPct,
        nyPct,
      });
    }

    const tickers = Array.from(tickersSet);
    let quotes: Record<string, StockQuoteRecord> = {};
    let series: Record<string, StockHistoricalSeriesRecord> = {};
    if (this.stockPriceService && this.stockPriceService.enabled && tickers.length > 0) {
      const [qRes, sRes] = await Promise.all([
        this.stockPriceService.getCachedQuotes(tickers).catch(() => ({})),
        this.stockPriceService.getHistoricalSeries
          ? this.stockPriceService.getHistoricalSeries(tickers).catch(() => ({}))
          : Promise.resolve({}),
      ]);
      quotes = qRes;
      series = sRes;
    }

    return { grants, quotes, series };
  }

  private priceForGrantOnDate(
    grant: UnvestedGrantSummary,
    date: string,
    asOfDate: string,
    quotes: Record<string, StockQuoteRecord>,
    series: Record<string, StockHistoricalSeriesRecord>,
  ): number {
    if (grant.ticker) {
      if (date === asOfDate && quotes[grant.ticker]?.price_cents) {
        return quotes[grant.ticker]!.price_cents;
      }
      const entry = series[grant.ticker];
      if (entry && entry.points.length > 0) {
        const pt = findLatestPointOnOrBefore(entry.points, date);
        if (pt) return pt.close_cents;
        return entry.points[0]!.close_cents;
      }
      if (quotes[grant.ticker]?.price_cents) {
        return quotes[grant.ticker]!.price_cents;
      }
    }
    return grant.assumedPriceCents;
  }

  private sumRsuForOwnerOnDate(
    grants: readonly UnvestedGrantSummary[],
    ownerScope: WealthOwnerScope,
    date: string,
    asOfDate: string,
    quotes: Record<string, StockQuoteRecord>,
    series: Record<string, StockHistoricalSeriesRecord>,
  ): RsuBreakdownValue & { shares: InstanceType<typeof Decimal> } {
    let grossCents = 0;
    let taxCents = 0;
    let afterTaxCents = 0;
    let shares = ZERO;
    if (ownerScope === 'joint') {
      return { grossCents: 0, taxCents: 0, afterTaxCents: 0, shares };
    }
    for (const grant of grants) {
      if (ownerScope !== 'overall' && grant.owner !== ownerScope) continue;
      const priceCents = this.priceForGrantOnDate(grant, date, asOfDate, quotes, series);
      const val = computeGrantRsuValue(grant, priceCents);
      grossCents += val.grossCents;
      taxCents += val.taxCents;
      afterTaxCents += val.afterTaxCents;
      shares = shares.plus(grant.shares);
    }
    return { grossCents, taxCents, afterTaxCents, shares };
  }

  public async getOverview(
    query?: WealthOverviewQuery & { asOfDate?: string },
  ): Promise<WealthOverviewResponse> {
    const owner = normalizeOwnerScope(query?.owner);
    const includeHalfJoint = Boolean(query?.includeHalfJoint);
    const period = normalizePeriod(query?.period);
    const accountId =
      query?.accountId !== undefined && query.accountId !== null ? Number(query.accountId) : null;
    const isAccountScoped = accountId !== null && Number.isFinite(accountId);
    const wealthScope: WealthBucketScope = isAccountScoped
      ? 'total'
      : normalizeWealthBucketScope(query?.wealthScope);
    const deductCardsFromAccessible = query?.deductCardsFromAccessible ?? true;
    const rawIncludeRsu = Boolean(query?.includeRsu) && !isAccountScoped;
    const rawIncludeTax = Boolean(query?.includeTax) && !isAccountScoped;
    const includeRsu = rawIncludeRsu && wealthScope === 'total';
    const includeTax = rawIncludeTax && wealthScope !== 'retirement';
    const asOfDate = this.resolveAsOfDate(query?.asOfDate);
    const taxYear =
      query?.taxYear !== undefined && Number.isInteger(query.taxYear)
        ? query.taxYear
        : Number(asOfDate.slice(0, 4));
    const windowStartDate = shiftIsoDate(asOfDate, -PERIOD_DAYS[period]);

    const [
      allActiveAccounts,
      allHoldings,
      providerAccounts,
      connections,
      recentSyncRuns,
      householdSettings,
      unpaidTax,
      unvestedData,
    ] = await Promise.all([
      this.db.listAccounts({ activeOnly: true }),
      this.db.listWealthHoldings(),
      this.db.listWealthProviderAccounts(),
      this.db.listWealthConnections(),
      this.db.listWealthSyncRuns({ limit: 1 }),
      this.db.getHouseholdSettings(),
      isAccountScoped
        ? Promise.resolve<UnpaidTaxBreakdown>({
            annualAccruedTaxCents: 0,
            ytdWithholdingCents: 0,
            estimatedPaymentsCents: 0,
            totalUnpaidCents: 0,
            byOwner: { user: 0, spouse: 0, joint: 0 },
          })
        : this.loadUnpaidTaxBreakdown(taxYear, asOfDate),
      isAccountScoped
        ? Promise.resolve({ grants: [], quotes: {}, series: {} })
        : this.loadUnvestedGrants(asOfDate),
    ]);

    const accountIds = allActiveAccounts.map((a) => a.id);
    const accountsById = new Map(allActiveAccounts.map((a) => [a.id, a]));
    const allSnapshots =
      accountIds.length > 0
        ? await this.db.listWealthBalanceSnapshots({ accountIds, toDate: asOfDate })
        : [];
    const snapsByAccount = this.groupSnapshotsByAccount(allSnapshots, accountsById);
    const winningHoldingsByAccount = this.resolveWinningHoldingsByAccount(
      allActiveAccounts,
      allHoldings,
    );

    const activeConnectionIds = new Set<number>(
      connections.filter((c) => c.status !== 'disabled').map((c) => c.id),
    );
    const providerSourcesByAccount = new Map<number, Set<LinkedWealthProvider>>();
    let pendingReviewCount = 0;
    for (const pa of providerAccounts) {
      if (pa.sync_status === 'pending_review') {
        pendingReviewCount += 1;
      }
      if (
        pa.canonical_account_id !== null &&
        pa.sync_status === 'linked' &&
        activeConnectionIds.has(pa.connection_id)
      ) {
        let srcs = providerSourcesByAccount.get(pa.canonical_account_id);
        if (!srcs) {
          srcs = new Set<LinkedWealthProvider>();
          providerSourcesByAccount.set(pa.canonical_account_id, srcs);
        }
        srcs.add(pa.provider);
      }
    }

    const holdingsAccountIds = new Set<number>(allHoldings.map((h) => h.account_id));
    // Exclude pure tax-document-only accounts (e.g. W-2 employers, Tax Return, unlinked PDF statements)
    // that have no provider links, no balance snapshots, and no wealth holdings.
    const wealthAccounts = allActiveAccounts.filter((acct) => {
      if (isAccountScoped && acct.id === accountId) return true;
      if (acct.source_kind !== 'document') return true;
      if ((providerSourcesByAccount.get(acct.id)?.size ?? 0) > 0) return true;
      if ((snapsByAccount.get(acct.id)?.length ?? 0) > 0) return true;
      if (holdingsAccountIds.has(acct.id)) return true;
      return false;
    });

    const nonUsdExcludedSummary: WealthNonUsdAccountSummary[] = [];
    const accountTreeItems: WealthAccountTreeItem[] = [];
    for (const acct of wealthAccounts) {
      const currency = normalizeCurrency(acct.currency);
      const snaps = snapsByAccount.get(acct.id) ?? [];
      const acctSeries = buildBalanceSeries(
        [{ account: acct, weight: 1 }],
        snapsByAccount,
        windowStartDate,
        asOfDate,
      );
      const latestSnap = snaps.at(-1) ?? null;

      if (currency !== 'USD' && acct.include_in_net_worth !== false) {
        nonUsdExcludedSummary.push({
          account_id: acct.id,
          account_label: acct.account_label,
          currency,
          balance_cents: latestSnap?.balance_cents ?? 0,
        });
      }

      const linkedProviders =
        providerSourcesByAccount.get(acct.id) ?? new Set<LinkedWealthProvider>();
      const sources = new Set<WealthDataSource>(linkedProviders);
      if (acct.source_kind === 'manual' || latestSnap?.source === 'manual') {
        sources.add('manual');
      }
      if (
        sources.size === 0 &&
        (acct.source_kind === 'simplefin' || acct.source_kind === 'snaptrade')
      ) {
        sources.add(acct.source_kind);
      }

      const holdingsCount = winningHoldingsByAccount.get(acct.id)?.length ?? 0;
      const hasWealthData = snaps.length > 0 || holdingsCount > 0;
      const primarySource = resolvePrimaryDataSource(acct, linkedProviders, { hasWealthData });

      const rsuMode: RsuBalanceMode = acct.rsu_balance_mode ?? 'full_balance';
      let unvestedExcludedCents: number | null = null;
      if (latestSnap) {
        if (rsuMode === 'available_only') {
          unvestedExcludedCents = Math.max(
            0,
            latestSnap.raw_balance_cents - latestSnap.balance_cents,
          );
        } else if (acct.account_subtype === 'rsu_vesting' && acct.include_in_net_worth === false) {
          unvestedExcludedCents = Math.max(0, latestSnap.raw_balance_cents);
        }
      }

      accountTreeItems.push({
        account: acct,
        balance_cents: latestSnap?.balance_cents ?? 0,
        available_balance_cents: latestSnap?.available_balance_cents ?? null,
        raw_balance_cents: latestSnap?.raw_balance_cents ?? null,
        rsu_balance_mode: rsuMode,
        unvested_excluded_cents: unvestedExcludedCents,
        delta_cents: acctSeries.deltaCents,
        delta_pct: acctSeries.deltaPct,
        coverage: acctSeries.coverage,
        baseline_date: acctSeries.baselineDate,
        last_snapshot_date: latestSnap?.date ?? null,
        sources: Array.from(sources),
        primary_source: primarySource,
        holdings_count: holdingsCount,
      });
    }

    // Active USD accounts eligible for household net worth totals
    const usdNetWorthAccounts = wealthAccounts.filter(
      (a) => a.include_in_net_worth !== false && normalizeCurrency(a.currency) === 'USD',
    );

    const ownerWeightedRefs: WeightedAccountRef[] = usdNetWorthAccounts
      .map((account) => ({
        account,
        weight: getOwnershipMultiplier(account.owner, owner, includeHalfJoint),
      }))
      .filter((r) => r.weight > 0);

    const accessibleOwnerRefs = ownerWeightedRefs.filter(
      (r) => classifyAccountWealthBucket(r.account, deductCardsFromAccessible) === 'accessible',
    );
    const retirementOwnerRefs = ownerWeightedRefs.filter(
      (r) => classifyAccountWealthBucket(r.account, deductCardsFromAccessible) === 'retirement',
    );

    const totalBucketSeries = buildBalanceSeries(
      ownerWeightedRefs,
      snapsByAccount,
      windowStartDate,
      asOfDate,
    );
    const accessibleBucketSeries = buildBalanceSeries(
      accessibleOwnerRefs,
      snapsByAccount,
      windowStartDate,
      asOfDate,
    );
    const retirementBucketSeries = buildBalanceSeries(
      retirementOwnerRefs,
      snapsByAccount,
      windowStartDate,
      asOfDate,
    );

    // Sub-breakdowns for Readily Accessible & Retirement/Long-Term cards
    let accessibleCashCents = 0;
    let accessibleTaxableInvCents = 0;
    let accessibleShortTermDebtCents = 0;
    for (const ref of accessibleOwnerRefs) {
      const latest = snapsByAccount.get(ref.account.id)?.at(-1);
      if (!latest) continue;
      const weighted = applyWeight(latest.balance_cents, ref.weight);
      if (isCreditCardAccount(ref.account) || weighted < 0) {
        accessibleShortTermDebtCents += weighted;
      } else if (LIQUID_CASH_SUBTYPES.has(ref.account.account_subtype ?? 'general')) {
        accessibleCashCents += weighted;
      } else {
        accessibleTaxableInvCents += weighted;
      }
    }

    let retHsa529Cents = 0;
    let retRealEstateOtherCents = 0;
    let retLongTermDebtCents = 0;
    for (const ref of retirementOwnerRefs) {
      const latest = snapsByAccount.get(ref.account.id)?.at(-1);
      if (!latest) continue;
      const weighted = applyWeight(latest.balance_cents, ref.weight);
      if (
        ref.account.account_kind === 'liability' ||
        ref.account.tax_wrapper === 'loan_mortgage' ||
        ref.account.tax_wrapper === 'other_liability' ||
        isCreditCardAccount(ref.account) ||
        weighted < 0
      ) {
        retLongTermDebtCents += weighted;
      } else if (
        ref.account.tax_wrapper === 'tax_deferred_401k_ira' ||
        ref.account.tax_wrapper === 'roth' ||
        ref.account.tax_wrapper === 'hsa' ||
        ref.account.tax_wrapper === '529'
      ) {
        retHsa529Cents += weighted;
      } else {
        retRealEstateOtherCents += weighted;
      }
    }

    const toBucketSummary = (s: SeriesSummary): WealthBucketSummary => ({
      net_worth_cents: s.netWorthCents,
      assets_cents: s.assetsCents,
      liabilities_cents: s.liabilitiesCents,
      delta_cents: s.deltaCents,
      delta_pct: s.deltaPct,
      coverage: s.coverage,
      baseline_date: s.baselineDate,
    });

    const wealthBuckets: WealthBucketsBreakdown = {
      total: toBucketSummary(totalBucketSeries),
      accessible: {
        ...toBucketSummary(accessibleBucketSeries),
        cash_cents: accessibleCashCents,
        taxable_investments_cents: accessibleTaxableInvCents,
        short_term_debt_cents: accessibleShortTermDebtCents,
        deduct_cards: deductCardsFromAccessible,
      } satisfies WealthAccessibleBucketSummary,
      retirement_long_term: {
        ...toBucketSummary(retirementBucketSeries),
        retirement_hsa_529_cents: retHsa529Cents,
        real_estate_other_cents: retRealEstateOtherCents,
        long_term_debt_cents: retLongTermDebtCents,
      } satisfies WealthRetirementBucketSummary,
    };

    const scopedUsdNetWorthAccounts =
      wealthScope === 'total'
        ? usdNetWorthAccounts
        : usdNetWorthAccounts.filter(
            (a) => classifyAccountWealthBucket(a, deductCardsFromAccessible) === wealthScope,
          );

    const heroRefs: WeightedAccountRef[] = isAccountScoped
      ? wealthAccounts.filter((a) => a.id === accountId).map((account) => ({ account, weight: 1 }))
      : wealthScope === 'accessible'
        ? accessibleOwnerRefs
        : wealthScope === 'retirement'
          ? retirementOwnerRefs
          : ownerWeightedRefs;

    const heroSeries = isAccountScoped
      ? buildBalanceSeries(heroRefs, snapsByAccount, windowStartDate, asOfDate)
      : wealthScope === 'accessible'
        ? accessibleBucketSeries
        : wealthScope === 'retirement'
          ? retirementBucketSeries
          : totalBucketSeries;

    // Anti-double-counting warning when user manually forces include_in_net_worth=true on an rsu_vesting
    // account while also toggling the + Unvested RSUs overlay.
    const includedRsuVestingAccounts = ownerWeightedRefs.filter(
      (r) => r.account.account_subtype === 'rsu_vesting',
    );
    const rsuDoubleCountWarning =
      includeRsu && includedRsuVestingAccounts.length > 0
        ? `Possible RSU double-count: ${includedRsuVestingAccounts.map((r) => r.account.account_label).join(', ')} is marked RSU Vesting and included in Net Worth while "+ Unvested RSUs" is also enabled.`
        : null;

    // Individual breakdown cards (always household USD scope, filtered by active wealthScope)
    const displayNames: Record<OwnerRole, string> = {
      user: householdSettings.owners?.user?.display_name?.trim() || 'Primary',
      spouse: householdSettings.owners?.spouse?.display_name?.trim() || 'Spouse',
      joint: householdSettings.owners?.joint?.display_name?.trim() || 'Joint',
    };

    const individuals = {} as Record<OwnerRole, WealthIndividualBreakdown>;
    for (const role of ['user', 'spouse', 'joint'] as const) {
      const roleRefs = scopedUsdNetWorthAccounts
        .filter((a) => a.owner === role)
        .map((account) => ({ account, weight: 1 }));
      const roleSeries = buildBalanceSeries(roleRefs, snapsByAccount, windowStartDate, asOfDate);
      const roleRsu = this.sumRsuForOwnerOnDate(
        unvestedData.grants,
        role,
        asOfDate,
        asOfDate,
        unvestedData.quotes,
        unvestedData.series,
      );
      const roleUnpaidTax = unpaidTax.byOwner[role];
      const rsuAdd = includeRsu ? roleRsu.afterTaxCents : 0;
      const taxSub = includeTax ? roleUnpaidTax : 0;

      let roleDeltaCents = roleSeries.deltaCents;
      let roleDeltaPct = roleSeries.deltaPct;
      if (includeRsu && roleSeries.baselineDate !== null) {
        const baseRsu = this.sumRsuForOwnerOnDate(
          unvestedData.grants,
          role,
          roleSeries.baselineDate,
          asOfDate,
          unvestedData.quotes,
          unvestedData.series,
        );
        const startVal = (roleSeries.baselineNetWorthCents ?? 0) + baseRsu.afterTaxCents;
        const endVal = roleSeries.netWorthCents + roleRsu.afterTaxCents;
        const d = calcDeltaAndPct(endVal, startVal);
        roleDeltaCents = d.deltaCents;
        roleDeltaPct = d.deltaPct;
      }

      individuals[role] = {
        owner: role,
        display_name: displayNames[role],
        net_worth_cents: roleSeries.netWorthCents + rsuAdd - taxSub,
        assets_cents: roleSeries.assetsCents + rsuAdd,
        liabilities_cents: roleSeries.liabilitiesCents - taxSub,
        delta_cents: roleDeltaCents,
        delta_pct: roleDeltaPct,
        coverage: roleSeries.coverage,
        baseline_date: roleSeries.baselineDate,
        rsu_after_tax_cents: roleRsu.afterTaxCents,
        unpaid_tax_cents: roleUnpaidTax,
      };
    }

    // Hero RSU & Tax overlays
    const scopedRsuToday = this.sumRsuForOwnerOnDate(
      unvestedData.grants,
      owner,
      asOfDate,
      asOfDate,
      unvestedData.quotes,
      unvestedData.series,
    );
    const scopedUnpaidTax =
      owner === 'overall'
        ? unpaidTax.totalUnpaidCents
        : owner === 'joint'
          ? 0
          : unpaidTax.byOwner[owner];

    const rsuOverlay: WealthRsuOverlaySummary = {
      included: includeRsu,
      after_tax_rsu_value_cents: isAccountScoped ? 0 : scopedRsuToday.afterTaxCents,
      gross_rsu_value_cents: isAccountScoped ? 0 : scopedRsuToday.grossCents,
      estimated_rsu_tax_cents: isAccountScoped ? 0 : scopedRsuToday.taxCents,
      unvested_shares_count: isAccountScoped ? '0' : scopedRsuToday.shares.toString(),
    };

    const taxOverlay: WealthTaxOverlaySummary = {
      included: includeTax,
      tax_year: taxYear,
      unpaid_tax_cents: isAccountScoped ? 0 : scopedUnpaidTax,
      annual_accrued_tax_cents: unpaidTax.annualAccruedTaxCents,
      ytd_withholding_cents: unpaidTax.ytdWithholdingCents,
      estimated_payments_cents: unpaidTax.estimatedPaymentsCents,
    };

    // Build trend series applying overlays
    const trendDates =
      heroSeries.trend.length > 0
        ? heroSeries.trend
        : includeRsu && unvestedData.grants.length > 0
          ? buildDateRange(windowStartDate, asOfDate).map((date) => ({
              date,
              assets_cents: 0,
              liabilities_cents: 0,
              net_worth_cents: 0,
            }))
          : [];

    const trend: WealthTrendPoint[] = trendDates.map((pt) => {
      const rsuVal = includeRsu
        ? this.sumRsuForOwnerOnDate(
            unvestedData.grants,
            owner,
            pt.date,
            asOfDate,
            unvestedData.quotes,
            unvestedData.series,
          ).afterTaxCents
        : 0;
      const taxVal = includeTax ? scopedUnpaidTax : 0;
      return {
        date: pt.date,
        assets_cents: pt.assets_cents + rsuVal,
        liabilities_cents: pt.liabilities_cents - taxVal,
        net_worth_cents: pt.net_worth_cents + rsuVal - taxVal,
        ...(includeRsu ? { rsu_after_tax_cents: rsuVal } : {}),
        ...(includeTax ? { unpaid_tax_cents: taxVal } : {}),
      };
    });

    const heroRsuAdd = includeRsu ? scopedRsuToday.afterTaxCents : 0;
    const heroTaxSub = includeTax ? scopedUnpaidTax : 0;
    const finalAssetsCents = heroSeries.assetsCents + heroRsuAdd;
    const finalLiabilitiesCents = heroSeries.liabilitiesCents - heroTaxSub;
    const finalNetWorthCents = heroSeries.netWorthCents + heroRsuAdd - heroTaxSub;

    // Delta: tax overlay shifts y-values uniformly with 0 impact on deltaCents/deltaPct.
    // RSU overlay includes RSU daily market movement when enabled.
    let finalDeltaCents = heroSeries.deltaCents;
    let finalDeltaPct = heroSeries.deltaPct;
    if (includeRsu && trend.length > 0) {
      const baseDate = trend[0]!.date;
      const baseRsu = this.sumRsuForOwnerOnDate(
        unvestedData.grants,
        owner,
        baseDate,
        asOfDate,
        unvestedData.quotes,
        unvestedData.series,
      ).afterTaxCents;
      const unshiftedStart = (heroSeries.baselineNetWorthCents ?? 0) + baseRsu;
      const unshiftedEnd = heroSeries.netWorthCents + heroRsuAdd;
      const d = calcDeltaAndPct(unshiftedEnd, unshiftedStart);
      finalDeltaCents = d.deltaCents;
      finalDeltaPct = d.deltaPct;
    }

    // Liquid Cash vs. Unpaid Tax summary (always computed for all USD taxable accounts in owner scope)
    const cashRefs = isAccountScoped
      ? heroRefs.filter((r) => normalizeCurrency(r.account.currency) === 'USD')
      : ownerWeightedRefs;
    let checkingSavingsMmCents = 0;
    let brokerageCashSweepCents = 0;
    for (const ref of cashRefs) {
      if (ref.account.tax_wrapper !== 'taxable') continue;
      const subtype = ref.account.account_subtype ?? 'general';
      if (LIQUID_CASH_SUBTYPES.has(subtype)) {
        const snaps = snapsByAccount.get(ref.account.id);
        const latest = snaps?.at(-1);
        if (latest) {
          checkingSavingsMmCents += applyWeight(latest.balance_cents, ref.weight);
        }
      } else if (subtype === 'brokerage' || subtype === 'equity_plan') {
        const holdings = winningHoldingsByAccount.get(ref.account.id) ?? [];
        for (const h of holdings) {
          if (normalizeCurrency(h.currency) !== 'USD') continue;
          if ((h.asset_type ?? '').trim().toLowerCase() === 'cash') {
            brokerageCashSweepCents += applyWeight(Number(h.market_value_cents), ref.weight);
          }
        }
      }
    }
    const liquidCashCents = checkingSavingsMmCents + brokerageCashSweepCents;
    const liquidCashUnpaidTaxCents = isAccountScoped ? 0 : scopedUnpaidTax;
    const liquidCashVsTax: WealthLiquidCashSummary = {
      liquid_cash_cents: liquidCashCents,
      checking_savings_mm_cents: checkingSavingsMmCents,
      brokerage_cash_sweep_cents: brokerageCashSweepCents,
      estimated_unpaid_tax_cents: liquidCashUnpaidTaxCents,
      net_cash_after_tax_cents: liquidCashCents - liquidCashUnpaidTaxCents,
      coverage_ratio:
        liquidCashUnpaidTaxCents > 0
          ? Number(
              new Decimal(liquidCashCents)
                .div(liquidCashUnpaidTaxCents)
                .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
                .toFixed(2),
            )
          : null,
    };

    // Allocation by tax wrapper (USD accounts in scope)
    const wrapperTotals = new Map<TaxWrapper, { total: number; count: number }>();
    for (const ref of heroRefs) {
      if (normalizeCurrency(ref.account.currency) !== 'USD') continue;
      const snaps = snapsByAccount.get(ref.account.id);
      const latest = snaps?.at(-1);
      const bal = latest ? applyWeight(latest.balance_cents, ref.weight) : 0;
      const existing = wrapperTotals.get(ref.account.tax_wrapper);
      if (existing) {
        existing.total += bal;
        existing.count += 1;
      } else {
        wrapperTotals.set(ref.account.tax_wrapper, { total: bal, count: 1 });
      }
    }
    let positiveWrapperSum = 0;
    for (const entry of wrapperTotals.values()) {
      if (entry.total > 0) positiveWrapperSum += entry.total;
    }
    const wrapperAllocation: WealthWrapperAllocationItem[] = [];
    for (const wrapper of WRAPPER_ORDER) {
      const entry = wrapperTotals.get(wrapper);
      if (!entry) continue;
      const sharePct =
        entry.total > 0 && positiveWrapperSum > 0 ? roundPct2(entry.total, positiveWrapperSum) : 0;
      wrapperAllocation.push({
        tax_wrapper: wrapper,
        label: WRAPPER_LABELS[wrapper],
        total_cents: entry.total,
        share_pct: sharePct,
        account_count: entry.count,
      });
    }

    // Sync freshness
    const latestRun = recentSyncRuns[0] ?? null;
    let lastSyncedAt: string | null = latestRun?.finished_at ?? null;
    const warningsSet = new Set<string>();
    let hasErrors = latestRun?.status === 'error';
    if (latestRun?.error_message) {
      warningsSet.add(latestRun.error_message);
    }
    for (const conn of connections) {
      if (conn.last_synced_at && (!lastSyncedAt || conn.last_synced_at > lastSyncedAt)) {
        lastSyncedAt = conn.last_synced_at;
      }
      if (conn.status === 'error') {
        hasErrors = true;
      }
      if (conn.last_error) {
        warningsSet.add(conn.last_error);
      }
    }

    return {
      owner,
      include_half_joint: includeHalfJoint,
      period,
      wealth_scope: wealthScope,
      deduct_cards_from_accessible: deductCardsFromAccessible,
      include_rsu: includeRsu,
      include_tax: includeTax,
      tax_year: taxYear,
      account_id: isAccountScoped ? accountId : null,
      as_of_date: asOfDate,
      net_worth_cents: finalNetWorthCents,
      assets_cents: finalAssetsCents,
      liabilities_cents: finalLiabilitiesCents,
      delta_cents: finalDeltaCents,
      delta_pct: finalDeltaPct,
      coverage: heroSeries.coverage,
      baseline_date: heroSeries.baselineDate,
      trend,
      individuals,
      wealth_buckets: wealthBuckets,
      rsu_overlay: rsuOverlay,
      rsu_double_count_warning: rsuDoubleCountWarning,
      tax_overlay: taxOverlay,
      liquid_cash_vs_tax: liquidCashVsTax,
      wrapper_allocation: wrapperAllocation,
      accounts: accountTreeItems,
      pending_review_count: pendingReviewCount,
      non_usd_excluded_summary: nonUsdExcludedSummary,
      sync_freshness: {
        last_synced_at: lastSyncedAt,
        latest_run: latestRun,
        has_errors: hasErrors,
        warnings: Array.from(warningsSet),
      },
    };
  }

  public async getHoldings(
    query?: WealthHoldingsQuery & { asOfDate?: string },
  ): Promise<WealthHoldingsResponse> {
    const owner = normalizeOwnerScope(query?.owner);
    const includeHalfJoint = Boolean(query?.includeHalfJoint);
    const period = normalizePeriod(query?.period);
    const accountId =
      query?.accountId !== undefined && query.accountId !== null ? Number(query.accountId) : null;
    const isAccountScoped = accountId !== null && Number.isFinite(accountId);
    const wealthScope: WealthBucketScope = isAccountScoped
      ? 'total'
      : normalizeWealthBucketScope(query?.wealthScope);
    const deductCardsFromAccessible = query?.deductCardsFromAccessible ?? true;
    const sortMode = query?.sort ?? 'value';
    const asOfDate = this.resolveAsOfDate(query?.asOfDate);
    const windowStartDate = shiftIsoDate(asOfDate, -PERIOD_DAYS[period]);

    const allActiveAccounts = await this.db.listAccounts({ activeOnly: true });
    const scopedAccounts: { account: AccountRecord; weight: number }[] = [];
    for (const acct of allActiveAccounts) {
      if (isAccountScoped && acct.id !== accountId) continue;
      if (!isAccountScoped && acct.include_in_net_worth === false) continue;
      if (
        !isAccountScoped &&
        wealthScope !== 'total' &&
        classifyAccountWealthBucket(acct, deductCardsFromAccessible) !== wealthScope
      ) {
        continue;
      }
      const weight = isAccountScoped
        ? 1
        : getOwnershipMultiplier(acct.owner, owner, includeHalfJoint);
      if (weight > 0) {
        scopedAccounts.push({ account: acct, weight });
      }
    }

    const acctIds = scopedAccounts.map((s) => s.account.id);
    if (acctIds.length === 0) {
      return {
        owner,
        include_half_joint: includeHalfJoint,
        period,
        wealth_scope: wealthScope,
        account_id: isAccountScoped ? accountId : null,
        total_market_value_cents: 0,
        total_cost_basis_cents: null,
        total_unrealized_gain_cents: null,
        total_unrealized_gain_pct: null,
        period_delta_cents: null,
        period_delta_pct: null,
        needs_review_count: 0,
        non_usd_excluded_count: 0,
        holdings: [],
      };
    }

    const [allHoldings, holdingSnaps] = await Promise.all([
      this.db.listWealthHoldings({ accountIds: acctIds }),
      this.db.listWealthHoldingSnapshots({ accountIds: acctIds, toDate: asOfDate }),
    ]);

    const winningByAccount = this.resolveWinningHoldingsByAccount(
      scopedAccounts.map((s) => s.account),
      allHoldings,
    );

    const snapsByKey = new Map<string, WealthHoldingSnapshotRecord[]>();
    for (const s of holdingSnaps) {
      const date = toIsoDate(s.snapshot_date);
      if (!date) continue;
      const mapKey = `${s.account_id}\0${s.holding_key}`;
      const list = snapsByKey.get(mapKey);
      const normalized = { ...s, snapshot_date: date };
      if (list) list.push(normalized);
      else snapsByKey.set(mapKey, [normalized]);
    }
    for (const list of snapsByKey.values()) {
      list.sort((a, b) =>
        a.snapshot_date < b.snapshot_date ? -1 : a.snapshot_date > b.snapshot_date ? 1 : 0,
      );
    }

    const symbolsSet = new Set<string>();
    let nonUsdExcludedCount = 0;
    const candidateRows: {
      holding: WealthHoldingRecord;
      account: AccountRecord;
      weight: number;
      ticker: string | null;
      isCash: boolean;
      isExcludedNonUsd: boolean;
    }[] = [];

    for (const { account, weight } of scopedAccounts) {
      const acctCurrency = normalizeCurrency(account.currency);
      const rows = winningByAccount.get(account.id) ?? [];
      for (const h of rows) {
        const holdingCurrency = normalizeCurrency(h.currency);
        const isExcludedNonUsd =
          !isAccountScoped && (acctCurrency !== 'USD' || holdingCurrency !== 'USD');
        if (isExcludedNonUsd) {
          nonUsdExcludedCount += 1;
        }
        const isCash = (h.asset_type ?? '').trim().toLowerCase() === 'cash';
        const ticker = isCash || isExcludedNonUsd ? null : getSafeTicker(h.symbol);
        if (ticker) symbolsSet.add(ticker);
        candidateRows.push({ holding: h, account, weight, ticker, isCash, isExcludedNonUsd });
      }
    }

    let periodReturns: Record<string, StockPeriodReturnRecord> = {};
    const tickers = Array.from(symbolsSet);
    if (
      this.stockPriceService &&
      this.stockPriceService.enabled &&
      this.stockPriceService.getPeriodReturns &&
      tickers.length > 0
    ) {
      periodReturns = await this.stockPriceService.getPeriodReturns(tickers).catch(() => ({}));
    }

    let totalMarketValueCents = 0;
    let totalCostBasisCents = 0;
    let hasAnyCostBasis = false;
    let matchedBasisMarketValueCents = 0;
    let totalPeriodDeltaCents = 0;
    let matchedDeltaCurrentValueCents = 0;
    let hasAnyPeriodDelta = false;
    let needsReviewCount = 0;

    const details: WealthHoldingDetail[] = candidateRows.map(
      ({ holding: h, account, weight, ticker, isCash, isExcludedNonUsd }) => {
        const rawShares = (() => {
          try {
            return parseDecimal(h.shares, 'shares');
          } catch {
            return ZERO;
          }
        })();
        const effectiveSharesDec = rawShares.times(weight);
        const effectiveMarketValueCents = applyWeight(Number(h.market_value_cents), weight);
        const effectiveCostBasisCents =
          h.cost_basis_total_cents !== null && h.cost_basis_total_cents !== undefined
            ? applyWeight(Number(h.cost_basis_total_cents), weight)
            : null;
        const unrealizedGainCents =
          effectiveCostBasisCents !== null
            ? effectiveMarketValueCents - effectiveCostBasisCents
            : null;
        const unrealizedGainPct =
          unrealizedGainCents !== null &&
          effectiveCostBasisCents !== null &&
          effectiveCostBasisCents > 0
            ? roundPct2(unrealizedGainCents, effectiveCostBasisCents)
            : null;

        let periodDeltaCents: number | null = null;
        let periodDeltaPct: number | null = null;
        let priceSource: WealthHoldingDetail['price_source'] = 'unavailable';

        if (isCash) {
          periodDeltaCents = 0;
          periodDeltaPct = 0;
          priceSource = h.source === 'manual' ? 'manual' : 'snapshot';
        } else {
          const ret = ticker ? periodReturns[ticker] : undefined;
          const { changeCents, changePct } = getHoldingPeriodReturnFields(ret, period);
          if (
            ret &&
            ret.source !== 'unavailable' &&
            changeCents !== null &&
            effectiveSharesDec.gt(ZERO)
          ) {
            periodDeltaCents = roundCents(effectiveSharesDec.times(changeCents));
            periodDeltaPct = changePct;
            priceSource = 'yahoo';
          } else {
            const snaps = snapsByKey.get(`${account.id}\0${h.external_holding_key}`) ?? [];
            const priorOrWindow = [...snaps]
              .reverse()
              .find((s) => s.snapshot_date <= windowStartDate);
            const baselineSnap =
              priorOrWindow ?? (snaps[0] && snaps[0].snapshot_date < asOfDate ? snaps[0] : null);
            if (baselineSnap) {
              const baselineVal = applyWeight(Number(baselineSnap.market_value_cents), weight);
              const d = calcDeltaAndPct(effectiveMarketValueCents, baselineVal);
              periodDeltaCents = d.deltaCents;
              periodDeltaPct = d.deltaPct;
              priceSource = 'snapshot';
            } else {
              priceSource = h.source === 'manual' ? 'manual' : 'unavailable';
            }
          }
        }

        if (!isExcludedNonUsd) {
          totalMarketValueCents += effectiveMarketValueCents;
          if (effectiveCostBasisCents !== null) {
            hasAnyCostBasis = true;
            totalCostBasisCents += effectiveCostBasisCents;
            matchedBasisMarketValueCents += effectiveMarketValueCents;
          }
          if (periodDeltaCents !== null) {
            hasAnyPeriodDelta = true;
            totalPeriodDeltaCents += periodDeltaCents;
            matchedDeltaCurrentValueCents += effectiveMarketValueCents;
          }
        }
        if (h.cost_basis_needs_review) {
          needsReviewCount += 1;
        }

        return {
          ...h,
          account_label: account.account_label,
          account_owner: account.owner,
          tax_wrapper: account.tax_wrapper,
          ownership_multiplier: weight,
          effective_shares: effectiveSharesDec.toString(),
          effective_market_value_cents: effectiveMarketValueCents,
          effective_cost_basis_total_cents: effectiveCostBasisCents,
          unrealized_gain_cents: unrealizedGainCents,
          unrealized_gain_pct: unrealizedGainPct,
          period_delta_cents: periodDeltaCents,
          period_delta_pct: periodDeltaPct,
          price_source: priceSource,
        };
      },
    );

    details.sort((a, b) => {
      if (sortMode === 'period') {
        const av = a.period_delta_cents;
        const bv = b.period_delta_cents;
        if (av === null && bv !== null) return 1;
        if (av !== null && bv === null) return -1;
        if (av !== null && bv !== null && av !== bv) return bv - av;
      } else if (sortMode === 'gain') {
        const av = a.unrealized_gain_cents;
        const bv = b.unrealized_gain_cents;
        if (av === null && bv !== null) return 1;
        if (av !== null && bv === null) return -1;
        if (av !== null && bv !== null && av !== bv) return bv - av;
      }
      if (a.effective_market_value_cents !== b.effective_market_value_cents) {
        return b.effective_market_value_cents - a.effective_market_value_cents;
      }
      if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
      return a.id - b.id;
    });

    const totalUnrealizedGainCents = hasAnyCostBasis
      ? matchedBasisMarketValueCents - totalCostBasisCents
      : null;
    const totalUnrealizedGainPct =
      totalUnrealizedGainCents !== null && totalCostBasisCents > 0
        ? roundPct2(totalUnrealizedGainCents, totalCostBasisCents)
        : null;
    const deltaBaseline = matchedDeltaCurrentValueCents - totalPeriodDeltaCents;
    const totalPeriodDeltaPct =
      hasAnyPeriodDelta && deltaBaseline > 0
        ? roundPct2(totalPeriodDeltaCents, deltaBaseline)
        : null;

    return {
      owner,
      include_half_joint: includeHalfJoint,
      period,
      wealth_scope: wealthScope,
      account_id: isAccountScoped ? accountId : null,
      total_market_value_cents: totalMarketValueCents,
      total_cost_basis_cents: hasAnyCostBasis ? totalCostBasisCents : null,
      total_unrealized_gain_cents: totalUnrealizedGainCents,
      total_unrealized_gain_pct: totalUnrealizedGainPct,
      period_delta_cents: hasAnyPeriodDelta ? totalPeriodDeltaCents : null,
      period_delta_pct: totalPeriodDeltaPct,
      needs_review_count: needsReviewCount,
      non_usd_excluded_count: nonUsdExcludedCount,
      holdings: details,
    };
  }

  private async fetchAllWindowTransactions(
    accountIds: number[],
    fromDate: string,
    toDate: string,
  ): Promise<WealthTransactionRecord[]> {
    const pageSize = 500;
    let offset = 0;
    const all: WealthTransactionRecord[] = [];
    while (true) {
      const page = await this.db.listWealthTransactions({
        accountIds,
        fromDate,
        toDate,
        includeTransfers: true,
        includeTrades: true,
        limit: pageSize,
        offset,
      });
      all.push(...page.transactions);
      offset += page.transactions.length;
      if (page.transactions.length < pageSize || offset >= page.totalCount) {
        break;
      }
    }
    return all;
  }

  public async getTransactions(
    query?: WealthTransactionsQuery & { asOfDate?: string },
  ): Promise<WealthTransactionsResponse> {
    const owner = normalizeOwnerScope(query?.owner);
    const includeHalfJoint = Boolean(query?.includeHalfJoint);
    const period = normalizePeriod(query?.period);
    const accountId =
      query?.accountId !== undefined && query.accountId !== null ? Number(query.accountId) : null;
    const isAccountScoped = accountId !== null && Number.isFinite(accountId);
    const includeTransfers = query?.includeTransfers ?? true;
    const includeTrades = query?.includeTrades ?? true;
    const limit = Math.max(1, Math.min(Math.trunc(query?.limit ?? 50), 500));
    const offset = Math.max(0, Math.trunc(query?.offset ?? 0));
    const search = (query?.q ?? '').trim().toLowerCase();
    const asOfDate = this.resolveAsOfDate(query?.asOfDate);
    const windowStartDate = shiftIsoDate(asOfDate, -PERIOD_DAYS[period]);

    const allActiveAccounts = await this.db.listAccounts({ activeOnly: true });
    const scopedAccounts: { account: AccountRecord; weight: number }[] = [];
    const acctMap = new Map<number, { account: AccountRecord; weight: number }>();

    for (const acct of allActiveAccounts) {
      if (isAccountScoped && acct.id !== accountId) continue;
      if (
        !isAccountScoped &&
        acct.include_in_net_worth === false &&
        !(
          acct.parent_account_id != null &&
          allActiveAccounts.some((parent) => parent.id === acct.parent_account_id)
        )
      )
        continue;
      if (!isAccountScoped && normalizeCurrency(acct.currency) !== 'USD') continue;
      const weight = isAccountScoped
        ? 1
        : getOwnershipMultiplier(acct.owner, owner, includeHalfJoint);
      if (weight > 0) {
        const entry = { account: acct, weight };
        scopedAccounts.push(entry);
        acctMap.set(acct.id, entry);
      }
    }

    if (scopedAccounts.length === 0) {
      return {
        owner,
        include_half_joint: includeHalfJoint,
        period,
        account_id: isAccountScoped ? accountId : null,
        inflows_cents: 0,
        outflows_cents: 0,
        net_cash_flow_cents: 0,
        total_count: 0,
        limit,
        offset,
        transactions: [],
      };
    }

    const windowTx = await this.fetchAllWindowTransactions(
      scopedAccounts.map((s) => s.account.id),
      windowStartDate,
      asOfDate,
    );

    const providersByAccount = new Map<number, Set<WealthDataSource>>();
    for (const tx of windowTx) {
      let set = providersByAccount.get(tx.account_id);
      if (!set) {
        set = new Set<WealthDataSource>();
        providersByAccount.set(tx.account_id, set);
      }
      set.add(tx.provider);
    }

    // Resolve authoritative winning provider per canonical account (without flipping across windows)
    const winningProviderByAccount = new Map<number, WealthDataSource | null>();
    for (const { account } of scopedAccounts) {
      const order = priorityOrder(account.transactions_source_priority);
      const presentInWindow = providersByAccount.get(account.id);
      if (!presentInWindow || presentInWindow.size === 0) {
        winningProviderByAccount.set(account.id, null);
        continue;
      }

      let winner: WealthDataSource | null = null;
      for (const candidate of order) {
        if (presentInWindow.has(candidate)) {
          winner = candidate;
          break;
        }
        // Only check historical rows when a lower-priority provider appeared in this window.
        const probe = await this.db.listWealthTransactions({
          accountIds: [account.id],
          providers: [candidate],
          includeTransfers: true,
          includeTrades: true,
          limit: 1,
          offset: 0,
        });
        if (probe.totalCount > 0) {
          winner = candidate;
          break;
        }
      }
      winningProviderByAccount.set(account.id, winner);
    }

    const dedupedTx = windowTx.filter(
      (tx) => winningProviderByAccount.get(tx.account_id) === tx.provider,
    );

    // Cash flow totals ALWAYS exclude transfers and trades regardless of display filters.
    let inflowsCents = 0;
    let outflowsCents = 0;
    for (const tx of dedupedTx) {
      if (tx.is_transfer || tx.tx_type === 'trade' || tx.duplicate_of_tx_id != null) continue;
      if (!isAccountScoped && normalizeCurrency(tx.currency) !== 'USD') continue;
      const meta = acctMap.get(tx.account_id);
      if (!meta) continue;
      const weightedAmt = applyWeight(Number(tx.amount_cents), meta.weight);
      if (weightedAmt > 0) {
        inflowsCents += weightedAmt;
      } else if (weightedAmt < 0) {
        outflowsCents += Math.abs(weightedAmt);
      }
    }

    const filtered: WealthTransactionItem[] = [];
    for (const tx of dedupedTx) {
      if (!includeTransfers && (tx.is_transfer || tx.duplicate_of_tx_id != null)) continue;
      if (!includeTrades && tx.tx_type === 'trade') continue;
      const meta = acctMap.get(tx.account_id);
      if (!meta) continue;
      if (search) {
        const hay = [tx.payee, tx.description, tx.tag, meta.account.account_label]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) continue;
      }
      filtered.push({
        ...tx,
        account_label: meta.account.account_label,
        account_owner: meta.account.owner,
        tax_wrapper: meta.account.tax_wrapper,
      });
    }

    filtered.sort((a, b) => {
      if (a.posted_date !== b.posted_date) {
        return a.posted_date > b.posted_date ? -1 : 1;
      }
      return b.id - a.id;
    });

    const pageItems = filtered.slice(offset, offset + limit);
    await Promise.all(
      pageItems
        .filter((tx) => tx.duplicate_of_tx_id != null)
        .map(async (tx) => {
          const original = await this.db.getWealthTransaction(tx.duplicate_of_tx_id!);
          tx.duplicate_of_account_label =
            allActiveAccounts.find((account) => account.id === original?.account_id)
              ?.account_label ?? null;
        }),
    );
    return {
      owner,
      include_half_joint: includeHalfJoint,
      period,
      account_id: isAccountScoped ? accountId : null,
      inflows_cents: inflowsCents,
      outflows_cents: outflowsCents,
      net_cash_flow_cents: inflowsCents - outflowsCents,
      total_count: filtered.length,
      limit,
      offset,
      transactions: pageItems,
    };
  }
}
