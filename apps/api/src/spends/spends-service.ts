import type {
  ActualBudgetConfigResponse,
  ActualBudgetConnectionRecord,
  ActualBudgetDeleteResponse,
  ActualBudgetSyncResponse,
  SpendCategoriesResponse,
  SpendCategorizationRuleRecord,
  SpendCategoryBreakdownItem,
  SpendCategoryRecord,
  SpendCategorySource,
  SpendCategoryUpdateResponse,
  SpendMonthlyTrendPoint,
  SpendOverviewResponse,
  SpendPeriod,
  SpendRecategorizeResponse,
  SpendRuleCondition,
  SpendRulesResponse,
  SpendTransactionItem,
  SpendTransactionsResponse,
  WealthOwnerScope,
  WealthTransactionRecord,
} from '@w2fu/shared';
import type {
  BatchUpdateWealthTransactionCategoryInput,
  DatabasePort,
  SyncActualBudgetSnapshotInput,
} from '../types/db.js';
import {
  decryptSecret,
  encryptSecret,
  parseEncryptionKey,
  SecretCryptoError,
} from '../crypto-secrets.js';
import { Decimal, roundCents } from '../decimal.js';
import {
  ActualBudgetClient,
  ActualBudgetUpstreamError,
  ActualBudgetValidationError,
  validateActualSyncId,
  type ActualBudgetClientLike,
} from './actual-budget-client.js';
import { buildCategorizationEngine } from './categorization-engine.js';
import { diffDaysIso, filterSpendingWindow, shiftIsoDate, toIsoDate } from './spending-filter.js';

const DAYS_PER_MONTH = new Decimal('30.4375');
const UNCATEGORIZED_COLOR = '#94a3b8';
const OTHER_TREND_COLOR = '#64748b';
const MONTH_NAMES = [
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

export class SpendsServiceError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'SpendsServiceError';
    this.statusCode = statusCode;
  }
}

interface ActualCredentialsPayload {
  serverPassword: string;
  encryptionPassword?: string | null;
}

function actualConnectionAad(connectionId: number): string {
  return `actual:${connectionId}`;
}

function normalizeOwnerScope(raw: unknown): WealthOwnerScope {
  if (raw === 'overall' || raw === 'user' || raw === 'spouse' || raw === 'joint') return raw;
  return 'overall';
}

function normalizeSpendPeriod(raw: unknown): SpendPeriod {
  if (raw === '1M' || raw === '3M' || raw === 'YTD' || raw === '1Y') return raw;
  return '3M';
}

function roundPct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Number(
    new Decimal(part).div(total).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
  );
}

function formatMonthLabel(ym: string): string {
  const [yStr, mStr] = ym.split('-');
  const m = Number(mStr);
  const mon = MONTH_NAMES[(m || 1) - 1] ?? ym;
  return `${mon} ${yStr?.slice(2) ?? ''}`.trim();
}

export function resolveSpendPeriodWindow(
  period: SpendPeriod,
  asOfDate: string,
): { startDate: string; endDate: string; windowDays: number } {
  const endDate = asOfDate;
  if (period === '1M') {
    return { startDate: shiftIsoDate(endDate, -30), endDate, windowDays: 30 };
  }
  if (period === '3M') {
    return { startDate: shiftIsoDate(endDate, -90), endDate, windowDays: 90 };
  }
  if (period === 'YTD') {
    const startDate = `${endDate.slice(0, 4)}-01-01`;
    const windowDays = Math.max(1, diffDaysIso(endDate, startDate) + 1);
    return { startDate, endDate, windowDays };
  }
  return { startDate: shiftIsoDate(endDate, -365), endDate, windowDays: 365 };
}

function resolvePriorWindow(
  startDate: string,
  endDate: string,
): { startDate: string; endDate: string } {
  const spanDays = Math.max(1, diffDaysIso(endDate, startDate) + 1);
  const priorEnd = shiftIsoDate(startDate, -1);
  const priorStart = shiftIsoDate(priorEnd, -(spanDays - 1));
  return { startDate: priorStart, endDate: priorEnd };
}

function buildMonthKeysBetween(startDate: string, endDate: string): string[] {
  const startY = Number(startDate.slice(0, 4));
  const startM = Number(startDate.slice(5, 7));
  const endY = Number(endDate.slice(0, 4));
  const endM = Number(endDate.slice(5, 7));
  if (!Number.isFinite(startY) || !Number.isFinite(endY)) return [];
  const months: string[] = [];
  let y = startY;
  let m = startM;
  while (y < endY || (y === endY && m <= endM)) {
    months.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    if (months.length > 24) break;
  }
  return months;
}

export interface SpendsOverviewQuery {
  owner?: WealthOwnerScope;
  includeHalfJoint?: boolean;
  period?: SpendPeriod;
  asOfDate?: string;
}

export interface SpendsTransactionsQuery {
  owner?: WealthOwnerScope;
  includeHalfJoint?: boolean;
  period?: SpendPeriod;
  asOfDate?: string;
  categoryId?: number | 'uncategorized' | null;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface SpendsServiceOptions {
  db: DatabasePort;
  cacheDir: string;
  encryptionKey?: string | null;
  actualAllowHttp?: boolean;
  actualAllowedHosts?: readonly string[];
  actualBudgetClient?: ActualBudgetClientLike;
  now?: () => Date;
}

export class SpendsService {
  private readonly db: DatabasePort;

  private readonly encryptionKeyRaw: string | null;

  private readonly actualAllowHttp: boolean;

  private readonly actualAllowedHosts: readonly string[];

  private readonly actualClient: ActualBudgetClientLike;

  private readonly now: () => Date;

  constructor(opts: SpendsServiceOptions) {
    this.db = opts.db;
    this.encryptionKeyRaw = opts.encryptionKey ?? null;
    this.actualAllowHttp = Boolean(opts.actualAllowHttp);
    this.actualAllowedHosts = opts.actualAllowedHosts ? [...opts.actualAllowedHosts] : [];
    this.actualClient =
      opts.actualBudgetClient ??
      new ActualBudgetClient({
        cacheDir: opts.cacheDir,
        allowHttp: this.actualAllowHttp,
        allowedHosts: this.actualAllowedHosts,
      });
    this.now = opts.now ?? (() => new Date());
  }

  private resolveAsOfDate(raw?: string): string {
    return toIsoDate(raw) ?? this.now().toISOString().slice(0, 10);
  }

  private requireEncryptionKey(): Buffer {
    if (!this.encryptionKeyRaw) {
      throw new SpendsServiceError(
        'WEALTH_ENCRYPTION_KEY must be configured in .env before storing Actual Budget credentials',
        503,
      );
    }
    try {
      return parseEncryptionKey(this.encryptionKeyRaw);
    } catch (err) {
      if (err instanceof SecretCryptoError) {
        throw new SpendsServiceError(err.message, 503);
      }
      throw err;
    }
  }

  private isEncryptionKeyConfigured(): boolean {
    if (!this.encryptionKeyRaw) return false;
    try {
      parseEncryptionKey(this.encryptionKeyRaw);
      return true;
    } catch {
      return false;
    }
  }

  private async loadCategorizationEngine() {
    const [categories, rules, payees] = await Promise.all([
      this.db.listSpendCategories({ includeHidden: true, includeIncome: true }),
      this.db.listSpendCategorizationRules({ enabledOnly: true }),
      this.db.listActualBudgetPayees(),
    ]);
    return buildCategorizationEngine({ categories, rules, payees });
  }

  /**
   * Categorize a batch of newly upserted transactions (e.g., post-SimpleFIN sync).
   * Locked transactions are skipped automatically.
   */
  async categorizeTransactions(
    transactions: readonly WealthTransactionRecord[],
  ): Promise<SpendRecategorizeResponse> {
    const countsBySource: Record<SpendCategorySource, number> = {
      none: 0,
      manual: 0,
      custom_rule: 0,
      actual_rule: 0,
      mcc: 0,
      keyword: 0,
    };
    if (transactions.length === 0) {
      return {
        evaluated_count: 0,
        updated_count: 0,
        locked_skipped_count: 0,
        counts_by_source: countsBySource,
      };
    }

    const engine = await this.loadCategorizationEngine();
    const updates: BatchUpdateWealthTransactionCategoryInput[] = [];
    let lockedSkipped = 0;

    for (const tx of transactions) {
      if (tx.duplicate_of_tx_id != null) continue;
      const outcome = engine.categorize(tx);
      countsBySource[outcome.source] = (countsBySource[outcome.source] ?? 0) + 1;
      if (outcome.skippedLocked) {
        lockedSkipped += 1;
        continue;
      }
      const changed =
        (tx.spend_category_id ?? null) !== outcome.categoryId ||
        (tx.spend_category_source ?? 'none') !== outcome.source ||
        (tx.normalized_payee ?? '') !== outcome.normalizedPayee ||
        (tx.mcc_code ?? '') !== outcome.mccCode;
      if (changed) {
        updates.push({
          tx_id: tx.id,
          spend_category_id: outcome.categoryId,
          spend_category_source: outcome.source,
          normalized_payee: outcome.normalizedPayee,
          mcc_code: outcome.mccCode,
        });
      }
    }

    const updatedCount =
      updates.length > 0 ? await this.db.batchUpdateWealthTransactionCategories(updates) : 0;

    return {
      evaluated_count: transactions.length,
      updated_count: updatedCount,
      locked_skipped_count: lockedSkipped,
      counts_by_source: countsBySource,
    };
  }

  /**
   * Re-evaluate all unlocked transactions across active accounts.
   */
  async recategorizeAllUnlocked(): Promise<SpendRecategorizeResponse> {
    const allTxs: WealthTransactionRecord[] = [];
    const pageSize = 500;
    let offset = 0;
    while (true) {
      const page = await this.db.listWealthTransactions({
        includeTransfers: true,
        includeTrades: false,
        limit: pageSize,
        offset,
      });
      allTxs.push(...page.transactions);
      offset += page.transactions.length;
      if (page.transactions.length < pageSize || offset >= page.totalCount) {
        break;
      }
    }
    return this.categorizeTransactions(allTxs);
  }

  // --- Overview & Ledger ---

  async getOverview(query?: SpendsOverviewQuery): Promise<SpendOverviewResponse> {
    const owner = normalizeOwnerScope(query?.owner);
    const includeHalfJoint = Boolean(query?.includeHalfJoint);
    const period = normalizeSpendPeriod(query?.period);
    const asOfDate = this.resolveAsOfDate(query?.asOfDate);
    const { startDate, endDate, windowDays } = resolveSpendPeriodWindow(period, asOfDate);
    const prior = resolvePriorWindow(startDate, endDate);

    const [accounts, categories, actualConnection] = await Promise.all([
      this.db.listAccounts({ activeOnly: true }),
      this.db.listSpendCategories({ includeHidden: true, includeIncome: true }),
      this.db.getActualBudgetConnection(),
    ]);
    const categoryById = new Map<number, SpendCategoryRecord>(categories.map((c) => [c.id, c]));

    const [currentWindow, priorWindow] = await Promise.all([
      filterSpendingWindow({
        db: this.db,
        owner,
        includeHalfJoint,
        startDate,
        endDate,
        accounts,
      }),
      filterSpendingWindow({
        db: this.db,
        owner,
        includeHalfJoint,
        startDate: prior.startDate,
        endDate: prior.endDate,
        accounts,
      }),
    ]);

    let categorizedCount = 0;
    let uncategorizedCount = 0;

    interface CategoryAccum {
      category_id: number | null;
      name: string;
      group_name: string;
      color: string;
      source: SpendCategoryBreakdownItem['source'];
      total_cents: number;
      tx_count: number;
    }

    const catMap = new Map<string, CategoryAccum>();

    for (const item of currentWindow.qualifyingOutflows) {
      const catId = item.tx.spend_category_id ?? null;
      const cat = catId !== null ? (categoryById.get(catId) ?? null) : null;
      if (cat) {
        categorizedCount += 1;
      } else {
        uncategorizedCount += 1;
      }

      const key = cat ? `cat:${cat.id}` : 'uncategorized';
      const existing = catMap.get(key);
      if (existing) {
        existing.total_cents += item.weightedOutflowCents;
        existing.tx_count += 1;
      } else {
        catMap.set(key, {
          category_id: cat ? cat.id : null,
          name: cat ? cat.name : 'Uncategorized',
          group_name: cat ? cat.group_name : 'Needs Review',
          color: cat?.color || UNCATEGORIZED_COLOR,
          source: cat ? cat.source : 'uncategorized',
          total_cents: item.weightedOutflowCents,
          tx_count: 1,
        });
      }
    }

    const byCategory: SpendCategoryBreakdownItem[] = Array.from(catMap.values())
      .sort((a, b) => {
        if (b.total_cents !== a.total_cents) return b.total_cents - a.total_cents;
        return a.name.localeCompare(b.name);
      })
      .map((entry) => ({
        ...entry,
        pct: roundPct(entry.total_cents, currentWindow.grossSpendCents),
      }));

    const topCategory = byCategory.find((c) => c.category_id !== null) ?? byCategory[0] ?? null;

    // Build monthly stacked trend (top 5 categories + Other)
    const top5Keys = new Set<string>(
      byCategory
        .slice(0, 5)
        .map((c) => (c.category_id !== null ? `cat:${c.category_id}` : 'uncategorized')),
    );
    const top5Meta = byCategory.slice(0, 5);
    const monthKeys = buildMonthKeysBetween(startDate, endDate);
    const monthBuckets = new Map<string, Map<string, number>>();
    for (const mk of monthKeys) {
      monthBuckets.set(mk, new Map());
    }

    for (const item of currentWindow.qualifyingOutflows) {
      const mk = item.postedDate.slice(0, 7);
      let bucket = monthBuckets.get(mk);
      if (!bucket) {
        bucket = new Map();
        monthBuckets.set(mk, bucket);
      }
      const catId = item.tx.spend_category_id ?? null;
      const cat = catId !== null ? (categoryById.get(catId) ?? null) : null;
      const rawKey = cat ? `cat:${cat.id}` : 'uncategorized';
      const sliceKey = top5Keys.has(rawKey) ? rawKey : '__other__';
      bucket.set(sliceKey, (bucket.get(sliceKey) ?? 0) + item.weightedOutflowCents);
    }

    const sortedMonths = Array.from(monthBuckets.keys()).sort();
    const monthlyTrend: SpendMonthlyTrendPoint[] = sortedMonths.map((mk) => {
      const bucket = monthBuckets.get(mk)!;
      const slices: SpendMonthlyTrendPoint['slices'] = [];
      let total = 0;
      for (const meta of top5Meta) {
        const key = meta.category_id !== null ? `cat:${meta.category_id}` : 'uncategorized';
        const val = bucket.get(key) ?? 0;
        if (val > 0) {
          slices.push({
            category_id: meta.category_id,
            name: meta.name,
            color: meta.color,
            total_cents: val,
          });
          total += val;
        }
      }
      const otherVal = bucket.get('__other__') ?? 0;
      if (otherVal > 0) {
        slices.push({
          category_id: null,
          name: 'Other Categories',
          color: OTHER_TREND_COLOR,
          total_cents: otherVal,
        });
        total += otherVal;
      }
      return {
        month: mk,
        label: formatMonthLabel(mk),
        total_cents: total,
        slices,
      };
    });

    const txCount = currentWindow.transactionCount;
    const spanDays =
      currentWindow.minDate && currentWindow.maxDate
        ? Math.max(1, diffDaysIso(currentWindow.maxDate, currentWindow.minDate) + 1)
        : 0;
    const observedDays =
      txCount > 0 && currentWindow.minDate
        ? Math.min(windowDays, Math.max(spanDays, diffDaysIso(asOfDate, currentWindow.minDate) + 1))
        : 0;
    const monthlyAvgCents =
      observedDays > 0
        ? roundCents(
            new Decimal(currentWindow.totalSpendCents).div(observedDays).times(DAYS_PER_MONTH),
          )
        : 0;

    const priorTotal = priorWindow.totalSpendCents;
    const deltaPct =
      priorTotal > 0 ? roundPct(currentWindow.totalSpendCents - priorTotal, priorTotal) : null;

    return {
      owner,
      include_half_joint: includeHalfJoint,
      period,
      as_of_date: asOfDate,
      window_start: startDate,
      window_end: endDate,
      gross_spend_cents: currentWindow.grossSpendCents,
      refund_offset_cents: currentWindow.refundOffsetCents,
      total_spend_cents: currentWindow.totalSpendCents,
      prior_period_spend_cents: priorTotal,
      delta_pct: deltaPct,
      monthly_avg_cents: monthlyAvgCents,
      observed_days: observedDays,
      transaction_count: txCount,
      categorized_count: categorizedCount,
      uncategorized_count: uncategorizedCount,
      coverage_pct: txCount > 0 ? roundPct(categorizedCount, txCount) : 100,
      excluded_count: currentWindow.excludedCount,
      top_category: topCategory,
      by_category: byCategory,
      monthly_trend: monthlyTrend,
      actual_connection: actualConnection,
    };
  }

  async getTransactions(query?: SpendsTransactionsQuery): Promise<SpendTransactionsResponse> {
    const owner = normalizeOwnerScope(query?.owner);
    const includeHalfJoint = Boolean(query?.includeHalfJoint);
    const period = normalizeSpendPeriod(query?.period);
    const asOfDate = this.resolveAsOfDate(query?.asOfDate);
    const { startDate, endDate } = resolveSpendPeriodWindow(period, asOfDate);
    const categoryIdFilter = query?.categoryId ?? null;
    const search = (query?.q ?? '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(Math.trunc(query?.limit ?? 50), 200));
    const offset = Math.max(0, Math.trunc(query?.offset ?? 0));

    const [categories, filtered] = await Promise.all([
      this.db.listSpendCategories({ includeHidden: true, includeIncome: true }),
      filterSpendingWindow({
        db: this.db,
        owner,
        includeHalfJoint,
        startDate,
        endDate,
      }),
    ]);
    const categoryById = new Map<number, SpendCategoryRecord>(categories.map((c) => [c.id, c]));

    const items: SpendTransactionItem[] = [];
    for (const entry of filtered.qualifyingOutflows) {
      const { tx } = entry;
      const catId = tx.spend_category_id ?? null;
      const cat = catId !== null ? (categoryById.get(catId) ?? null) : null;

      if (categoryIdFilter === 'uncategorized') {
        if (cat !== null) continue;
      } else if (typeof categoryIdFilter === 'number') {
        if (!cat || cat.id !== categoryIdFilter) continue;
      }

      if (search) {
        const hay = [
          tx.normalized_payee ?? '',
          tx.payee,
          tx.description,
          tx.mcc_code ?? '',
          entry.account.account_label,
          cat?.name ?? 'uncategorized',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) continue;
      }

      items.push({
        ...tx,
        account_label: entry.account.account_label,
        account_owner: entry.account.owner,
        tax_wrapper: entry.account.tax_wrapper,
        spend_category_id: cat ? cat.id : null,
        spend_category_source: tx.spend_category_source ?? 'none',
        spend_category_locked: Boolean(tx.spend_category_locked),
        normalized_payee: tx.normalized_payee ?? '',
        mcc_code: tx.mcc_code ?? '',
        category_name: cat?.name ?? null,
        category_group_name: cat?.group_name ?? null,
        category_color: cat?.color ?? null,
        category_source: cat?.source ?? null,
        effective_amount_cents: entry.weightedOutflowCents,
      });
    }

    const pageItems = items.slice(offset, offset + limit);
    return {
      owner,
      include_half_joint: includeHalfJoint,
      period,
      as_of_date: asOfDate,
      category_id: categoryIdFilter,
      total_count: items.length,
      limit,
      offset,
      transactions: pageItems,
    };
  }

  // --- Manual Categorization & Quick Rule Creation ---

  async updateTransactionCategory(
    txId: number,
    opts: {
      categoryId: number | null;
      resetToAuto?: boolean;
      createRule?: { matchText: string } | null;
    },
  ): Promise<SpendCategoryUpdateResponse> {
    const existing = await this.db.getWealthTransaction(txId);
    if (!existing) {
      throw new SpendsServiceError('Transaction not found', 404);
    }
    const account = await this.db.getAccount(existing.account_id);

    let resolvedCategory: SpendCategoryRecord | null = null;
    if (!opts.resetToAuto && opts.categoryId !== null) {
      resolvedCategory = await this.db.getSpendCategory(opts.categoryId);
      if (!resolvedCategory) {
        throw new SpendsServiceError('Spend category not found', 404);
      }
    }

    let updatedTx: WealthTransactionRecord | null = null;
    let ruleCreated: SpendCategorizationRuleRecord | null = null;
    let ruleAppliedCount = 0;

    if (opts.resetToAuto) {
      // Unlock first, then re-evaluate with current engine
      const unlocked: WealthTransactionRecord = {
        ...existing,
        spend_category_locked: false,
      };
      const engine = await this.loadCategorizationEngine();
      const outcome = engine.categorize(unlocked);
      updatedTx = await this.db.updateWealthTransactionCategory(txId, {
        spend_category_id: outcome.categoryId,
        spend_category_source: outcome.source,
        spend_category_locked: false,
        normalized_payee: outcome.normalizedPayee,
        mcc_code: outcome.mccCode,
      });
      resolvedCategory =
        outcome.categoryId !== null ? await this.db.getSpendCategory(outcome.categoryId) : null;
    } else {
      updatedTx = await this.db.updateWealthTransactionCategory(txId, {
        spend_category_id: resolvedCategory ? resolvedCategory.id : null,
        spend_category_source: resolvedCategory ? 'manual' : 'none',
        spend_category_locked: true,
      });

      if (opts.createRule && resolvedCategory) {
        const matchText = opts.createRule.matchText.trim();
        if (matchText.length < 2 || matchText.length > 120) {
          throw new SpendsServiceError('Rule match_text must be between 2 and 120 characters', 400);
        }
        const conditions: SpendRuleCondition[] = [
          { field: 'payee_or_description', op: 'contains', value: matchText },
        ];
        ruleCreated = await this.db.createSpendCategorizationRule({
          source: 'custom',
          stage: 'main',
          conditions_op: 'and',
          conditions_json: conditions,
          target_category_id: resolvedCategory.id,
          priority: 100,
          enabled: true,
        });
        const recat = await this.recategorizeAllUnlocked();
        ruleAppliedCount = recat.updated_count;
      }
    }

    if (!updatedTx) {
      throw new SpendsServiceError('Transaction not found', 404);
    }

    const item: SpendTransactionItem = {
      ...updatedTx,
      account_label: account?.account_label ?? `Account #${updatedTx.account_id}`,
      account_owner: account?.owner ?? 'joint',
      tax_wrapper: account?.tax_wrapper ?? 'taxable',
      spend_category_id: updatedTx.spend_category_id ?? null,
      spend_category_source: updatedTx.spend_category_source ?? 'none',
      spend_category_locked: Boolean(updatedTx.spend_category_locked),
      normalized_payee: updatedTx.normalized_payee ?? '',
      mcc_code: updatedTx.mcc_code ?? '',
      category_name: resolvedCategory?.name ?? null,
      category_group_name: resolvedCategory?.group_name ?? null,
      category_color: resolvedCategory?.color ?? null,
      category_source: resolvedCategory?.source ?? null,
      effective_amount_cents: Math.abs(Number(updatedTx.amount_cents || 0)),
    };

    return {
      transaction: item,
      rule_created: ruleCreated,
      rule_applied_count: ruleAppliedCount,
    };
  }

  // --- Categories & Rules ---

  async listCategories(opts?: {
    includeHidden?: boolean;
    includeIncome?: boolean;
  }): Promise<SpendCategoriesResponse> {
    const categories = await this.db.listSpendCategories(opts);
    return { categories };
  }

  async createCategory(input: {
    name: string;
    groupName?: string;
    color?: string;
  }): Promise<SpendCategoryRecord> {
    const name = input.name.trim();
    if (name.length < 1 || name.length > 80) {
      throw new SpendsServiceError('Category name must be between 1 and 80 characters', 400);
    }
    const groupName = (input.groupName ?? 'Custom').trim().slice(0, 80) || 'Custom';
    const color = (input.color ?? '').trim();
    if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) {
      throw new SpendsServiceError('Category color must be a #RRGGBB hex string', 400);
    }
    return this.db.createSpendCategory({
      name,
      group_name: groupName,
      color,
      source: 'custom',
    });
  }

  async listRules(): Promise<SpendRulesResponse> {
    const [actualConnection, categories, allRules] = await Promise.all([
      this.db.getActualBudgetConnection(),
      this.db.listSpendCategories({ includeHidden: false, includeIncome: false }),
      this.db.listSpendCategorizationRules(),
    ]);
    return {
      actual_connection: actualConnection,
      categories,
      actual_rules: allRules.filter((r) => r.source === 'actual'),
      custom_rules: allRules.filter((r) => r.source === 'custom'),
    };
  }

  async createCustomRule(input: {
    conditionsOp?: 'and' | 'or';
    conditions: SpendRuleCondition[];
    targetCategoryId: number;
    priority?: number;
    enabled?: boolean;
    applyNow?: boolean;
  }): Promise<{
    rule: SpendCategorizationRuleRecord;
    recategorized: SpendRecategorizeResponse | null;
  }> {
    const cat = await this.db.getSpendCategory(input.targetCategoryId);
    if (!cat) {
      throw new SpendsServiceError('Target category not found', 404);
    }
    if (
      !Array.isArray(input.conditions) ||
      input.conditions.length === 0 ||
      input.conditions.length > 10
    ) {
      throw new SpendsServiceError('Rule must include between 1 and 10 conditions', 400);
    }

    const rule = await this.db.createSpendCategorizationRule({
      source: 'custom',
      stage: 'main',
      conditions_op: input.conditionsOp ?? 'and',
      conditions_json: input.conditions,
      target_category_id: cat.id,
      priority: input.priority ?? 100,
      enabled: input.enabled ?? true,
    });

    const recategorized = input.applyNow !== false ? await this.recategorizeAllUnlocked() : null;

    return { rule, recategorized };
  }

  async deleteCustomRule(ruleId: number): Promise<{ deleted: boolean }> {
    const deleted = await this.db.deleteSpendCategorizationRule(ruleId);
    if (!deleted) {
      throw new SpendsServiceError('Custom rule not found', 404);
    }
    return { deleted: true };
  }

  // --- Actual Budget Read-Only Rules Connection ---

  async getActualConfig(): Promise<ActualBudgetConfigResponse> {
    const connection = await this.db.getActualBudgetConnection();
    return {
      encryption_key_configured: this.isEncryptionKeyConfigured(),
      allow_http: this.actualAllowHttp,
      allowed_hosts: [...this.actualAllowedHosts],
      connection,
    };
  }

  async saveActualConfig(input: {
    label?: string;
    serverUrl: string;
    serverPassword?: string;
    budgetSyncId: string;
    encryptionPassword?: string | null;
  }): Promise<ActualBudgetConnectionRecord> {
    const key = this.requireEncryptionKey();
    let validatedUrl: string;
    let validatedSyncId: string;
    try {
      validatedUrl = this.actualClient.validateServerUrl(input.serverUrl);
      validatedSyncId = validateActualSyncId(input.budgetSyncId);
    } catch (err) {
      if (err instanceof ActualBudgetValidationError) {
        throw new SpendsServiceError(err.message, 400);
      }
      throw err;
    }

    const existing = await this.db.getActualBudgetConnectionWithCredentials();
    let serverPassword = (input.serverPassword ?? '').trim();
    let encryptionPassword =
      input.encryptionPassword !== undefined && input.encryptionPassword !== null
        ? input.encryptionPassword.trim()
        : undefined;

    if (!serverPassword) {
      if (!existing) {
        throw new SpendsServiceError('Actual Budget server password is required', 400);
      }
      try {
        const prevPayload = JSON.parse(
          decryptSecret(existing.encrypted_credentials, key, actualConnectionAad(existing.id)),
        ) as ActualCredentialsPayload;
        serverPassword = prevPayload.serverPassword;
        if (encryptionPassword === undefined) {
          encryptionPassword = prevPayload.encryptionPassword ?? undefined;
        }
      } catch {
        throw new SpendsServiceError(
          'Existing Actual Budget credentials could not be decrypted; please re-enter the server password',
          400,
        );
      }
    }

    const label =
      (input.label ?? existing?.label ?? 'Actual Budget').trim().slice(0, 100) || 'Actual Budget';
    const hasEncryptionPassword = Boolean(encryptionPassword && encryptionPassword.length > 0);
    const secretJson = JSON.stringify({
      serverPassword,
      ...(hasEncryptionPassword ? { encryptionPassword } : {}),
    } satisfies ActualCredentialsPayload);

    if (existing) {
      const ciphertext = encryptSecret(secretJson, key, actualConnectionAad(existing.id));
      return this.db.upsertActualBudgetConnection({
        id: existing.id,
        label,
        server_url: validatedUrl,
        budget_sync_id: validatedSyncId,
        has_encryption_password: hasEncryptionPassword,
        encrypted_credentials: ciphertext,
        status: 'active',
      });
    }

    // Two-step insert so AAD binds to the generated primary key `actual:<id>`
    const created = await this.db.upsertActualBudgetConnection({
      label,
      server_url: validatedUrl,
      budget_sync_id: validatedSyncId,
      has_encryption_password: hasEncryptionPassword,
      encrypted_credentials: 'pending',
      status: 'active',
    });

    try {
      const ciphertext = encryptSecret(secretJson, key, actualConnectionAad(created.id));
      return await this.db.upsertActualBudgetConnection({
        id: created.id,
        label,
        server_url: validatedUrl,
        budget_sync_id: validatedSyncId,
        has_encryption_password: hasEncryptionPassword,
        encrypted_credentials: ciphertext,
        status: 'active',
      });
    } catch (err) {
      await this.db.deleteActualBudgetConnection(created.id).catch(() => {});
      throw err;
    }
  }

  async syncActualRules(): Promise<ActualBudgetSyncResponse> {
    const key = this.requireEncryptionKey();
    const conn = await this.db.getActualBudgetConnectionWithCredentials();
    if (!conn) {
      throw new SpendsServiceError('No Actual Budget connection configured', 404);
    }

    let creds: ActualCredentialsPayload;
    try {
      creds = JSON.parse(
        decryptSecret(conn.encrypted_credentials, key, actualConnectionAad(conn.id)),
      ) as ActualCredentialsPayload;
    } catch {
      throw new SpendsServiceError(
        'Failed to decrypt Actual Budget credentials. Verify WEALTH_ENCRYPTION_KEY or reconnect.',
        503,
      );
    }

    try {
      const snapshot = await this.actualClient.fetchRulesSnapshot({
        connectionId: conn.id,
        serverUrl: conn.server_url,
        serverPassword: creds.serverPassword,
        budgetSyncId: conn.budget_sync_id,
        encryptionPassword: creds.encryptionPassword ?? null,
      });

      const dbSnapshot: SyncActualBudgetSnapshotInput = {
        categories: snapshot.categories.map((c, idx) => ({
          external_id: c.id,
          name: c.name,
          group_name: c.group_name,
          is_income: c.is_income,
          is_hidden: c.hidden,
          sort_order: idx * 10,
        })),
        payees: snapshot.payees.map((p) => ({
          external_id: p.id,
          name: p.name,
          transfer_acct: p.transfer_acct,
        })),
        rules: snapshot.rules.map((r, idx) => {
          const catAction = r.actions.find(
            (a) => a.op === 'set' && (a.field ?? '').toLowerCase() === 'category',
          );
          const targetCatExtId =
            typeof catAction?.value === 'string' && catAction.value.trim()
              ? catAction.value.trim()
              : null;
          return {
            external_id: r.id,
            stage: r.stage,
            conditions_op: r.conditions_op,
            conditions_json: r.conditions,
            actions_json: r.actions,
            target_category_external_id: targetCatExtId,
            priority: idx * 10,
          };
        }),
      };

      const persisted = await this.db.syncActualBudgetSnapshot(conn.id, dbSnapshot);
      const updatedConn = await this.db.updateActualBudgetConnectionSyncState(conn.id, {
        status: 'active',
        last_synced_at: this.now(),
        last_error: null,
        categories_synced_count: persisted.categoriesSynced,
        payees_synced_count: persisted.payeesSynced,
        rules_synced_count: persisted.rulesSynced,
      });

      const recategorized = await this.recategorizeAllUnlocked();

      return {
        connection: updatedConn ?? {
          id: conn.id,
          label: conn.label,
          server_url: conn.server_url,
          budget_sync_id: conn.budget_sync_id,
          has_encryption_password: conn.has_encryption_password,
          status: 'active',
          last_synced_at: this.now().toISOString(),
          last_error: null,
          categories_synced_count: persisted.categoriesSynced,
          rules_synced_count: persisted.rulesSynced,
          payees_synced_count: persisted.payeesSynced,
          created_at: conn.created_at,
          updated_at: this.now().toISOString(),
        },
        categories_synced: persisted.categoriesSynced,
        payees_synced: persisted.payeesSynced,
        rules_synced: persisted.rulesSynced,
        promoted_locked_categories_count: persisted.promotedLockedCategoriesCount,
        recategorized,
      };
    } catch (err) {
      const msg =
        err instanceof ActualBudgetValidationError || err instanceof ActualBudgetUpstreamError
          ? err.message
          : 'Actual Budget sync failed';
      await this.db
        .updateActualBudgetConnectionSyncState(conn.id, {
          status: 'error',
          last_error: msg.slice(0, 300),
        })
        .catch(() => {});
      if (err instanceof ActualBudgetValidationError) {
        throw new SpendsServiceError(err.message, 400);
      }
      if (err instanceof ActualBudgetUpstreamError) {
        throw new SpendsServiceError(err.message, 502);
      }
      throw err;
    }
  }

  async deleteActualConnection(): Promise<ActualBudgetDeleteResponse> {
    const existing = await this.db.getActualBudgetConnection();
    if (!existing) {
      return {
        deleted: false,
        promoted_locked_categories_count: 0,
        recategorized: {
          evaluated_count: 0,
          updated_count: 0,
          locked_skipped_count: 0,
          counts_by_source: {
            none: 0,
            manual: 0,
            custom_rule: 0,
            actual_rule: 0,
            mcc: 0,
            keyword: 0,
          },
        },
      };
    }

    const res = await this.db.deleteActualBudgetConnection(existing.id);
    const recategorized = await this.recategorizeAllUnlocked();
    return {
      deleted: res.deleted,
      promoted_locked_categories_count: res.promotedLockedCategoriesCount,
      recategorized,
    };
  }
}
