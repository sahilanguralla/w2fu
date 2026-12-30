import {
  resolvePrimaryDataSource,
  type AccountKind,
  type AccountRecord,
  type AccountSourceKind,
  type AccountSubtype,
  type CostBasisMode,
  type HistoryCoverage,
  type LinkedWealthProvider,
  type PrimaryDataSource,
  type RsuBalanceMode,
  type SourcePriority,
  type TaxWrapper,
  type WealthAccountTreeItem,
  type WealthBucketScope,
  type WealthDataSource,
  type WealthOverviewResponse,
  type WealthPeriod,
} from '@w2fu/shared';
import type { WealthHistoryPointInput } from '../../api/client';
import { formatCurrency } from '../../shared/formatters';
import { formatPrimarySourceBadge } from '../accounts/account-helpers';

export type WealthTreeGroupKey =
  'cash_taxable' | 'retirement_hsa' | 'real_estate_other' | 'equity_comp' | 'credit_debt';

export interface WealthTreeGroup {
  key: WealthTreeGroupKey;
  label: string;
  items: WealthAccountTreeItem[];
  total_cents: number;
  delta_cents: number | null;
  delta_pct: number | null;
}

const TREE_GROUP_DEFS: { key: WealthTreeGroupKey; label: string }[] = [
  { key: 'cash_taxable', label: 'Cash & Taxable' },
  { key: 'retirement_hsa', label: 'Retirement & HSA' },
  { key: 'real_estate_other', label: 'Real Estate & Other Assets' },
  { key: 'equity_comp', label: 'Equity Comp & Unvested' },
  { key: 'credit_debt', label: 'Credit Cards & Debt' },
];

export const RSU_BALANCE_MODE_OPTIONS: { value: RsuBalanceMode; label: string; helper: string }[] =
  [
    {
      value: 'full_balance',
      label: 'Full Balance',
      helper: 'Count the full provider balance toward Net Worth.',
    },
    {
      value: 'available_only',
      label: 'Vested / Available Balance Only',
      helper: 'Use SimpleFIN available-balance for vested shares and exclude the unvested portion.',
    },
    {
      value: 'exclude_unvested',
      label: 'Exclude Unvested Account',
      helper: 'Keep account visible for tracking without counting it toward baseline Net Worth.',
    },
  ];

export function formatRsuBalanceModeLabel(
  mode: RsuBalanceMode | string | null | undefined,
): string {
  switch (mode) {
    case 'available_only':
      return 'Vested Only';
    case 'exclude_unvested':
      return 'Unvested Excluded';
    default:
      return 'Full Balance';
  }
}

export function isEquityPlanLikeAccount(
  account: Pick<AccountRecord, 'institution' | 'account_subtype'>,
): boolean {
  if (account.account_subtype === 'equity_plan' || account.account_subtype === 'rsu_vesting') {
    return true;
  }
  return /\b(shareworks|solium|morgan stanley at work|stockplan connect|carta|pulley)\b/i.test(
    account.institution || '',
  );
}

export function isAccountInWealthScope(
  account: Pick<
    AccountRecord,
    'account_kind' | 'tax_wrapper' | 'account_subtype' | 'include_in_net_worth'
  >,
  scope: WealthBucketScope,
  deductCardsFromAccessible = true,
): boolean {
  if (scope === 'total') return true;
  if (account.include_in_net_worth === false) return false;
  const isCard = account.tax_wrapper === 'credit_card' || account.account_subtype === 'credit_card';
  const bucket: 'accessible' | 'retirement' = isCard
    ? deductCardsFromAccessible
      ? 'accessible'
      : 'retirement'
    : account.account_kind !== 'liability' &&
        account.tax_wrapper === 'taxable' &&
        account.account_subtype !== 'rsu_vesting'
      ? 'accessible'
      : 'retirement';
  return bucket === scope;
}

export const TAX_WRAPPER_OPTIONS: { value: TaxWrapper; label: string }[] = [
  { value: 'taxable', label: 'Taxable' },
  { value: 'tax_deferred_401k_ira', label: '401(k) / IRA' },
  { value: 'roth', label: 'Roth' },
  { value: 'hsa', label: 'HSA' },
  { value: '529', label: '529' },
  { value: 'real_estate', label: 'Real Estate' },
  { value: 'other_asset', label: 'Other Asset' },
  { value: 'credit_card', label: 'Credit Card' },
  { value: 'loan_mortgage', label: 'Mortgage / Loan' },
  { value: 'other_liability', label: 'Other Liability' },
];

export const ACCOUNT_SUBTYPE_OPTIONS: { value: AccountSubtype; label: string }[] = [
  { value: 'checking', label: 'Checking' },
  { value: 'savings', label: 'Savings' },
  { value: 'money_market', label: 'Money Market' },
  { value: 'brokerage', label: 'Brokerage' },
  { value: 'equity_plan', label: 'Equity Plan (Stock Plan / Vested)' },
  { value: 'rsu_vesting', label: 'RSU Vesting (Unvested)' },
  { value: 'retirement', label: 'Retirement' },
  { value: 'hsa', label: 'HSA' },
  { value: '529', label: '529 Plan' },
  { value: 'real_estate', label: 'Real Estate' },
  { value: 'credit_card', label: 'Credit Card' },
  { value: 'mortgage', label: 'Mortgage' },
  { value: 'loan', label: 'Loan' },
  { value: 'general', label: 'General' },
];

export const SOURCE_PRIORITY_OPTIONS: { value: SourcePriority; label: string }[] = [
  { value: 'snaptrade_first', label: 'SnapTrade First' },
  { value: 'simplefin_first', label: 'SimpleFIN First' },
  { value: 'manual_only', label: 'Manual Only' },
];

export const INVESTMENT_SUBTYPES = new Set<AccountSubtype>([
  'brokerage',
  'equity_plan',
  'rsu_vesting',
  'retirement',
  'hsa',
  '529',
]);

export const INVESTMENT_WRAPPERS = new Set<TaxWrapper>([
  'tax_deferred_401k_ira',
  'roth',
  'hsa',
  '529',
]);

const TAX_WRAPPER_LABELS: Record<TaxWrapper, string> = {
  taxable: 'Taxable',
  hsa: 'HSA',
  tax_deferred_401k_ira: '401(k) / IRA',
  roth: 'Roth',
  '529': '529',
  credit_card: 'Credit Card',
  real_estate: 'Real Estate',
  loan_mortgage: 'Mortgage / Loan',
  other_asset: 'Other Asset',
  other_liability: 'Other Liability',
};

const ACCOUNT_SUBTYPE_LABELS: Record<AccountSubtype, string> = {
  checking: 'Checking',
  savings: 'Savings',
  money_market: 'Money Market',
  brokerage: 'Brokerage',
  equity_plan: 'Equity Plan',
  rsu_vesting: 'RSU Vesting',
  retirement: 'Retirement',
  hsa: 'HSA',
  '529': '529 Plan',
  credit_card: 'Credit Card',
  mortgage: 'Mortgage',
  loan: 'Loan',
  real_estate: 'Real Estate',
  general: 'General',
};

export function formatTaxWrapperLabel(wrapper: TaxWrapper | string | null | undefined): string {
  if (!wrapper) return 'Other';
  return TAX_WRAPPER_LABELS[wrapper as TaxWrapper] ?? wrapper;
}

export function formatAccountSubtypeLabel(
  subtype: AccountSubtype | string | null | undefined,
): string {
  if (!subtype) return 'General';
  return ACCOUNT_SUBTYPE_LABELS[subtype as AccountSubtype] ?? subtype;
}

export function inferAccountKindForWrapper(wrapper: TaxWrapper): AccountKind {
  if (wrapper === 'credit_card' || wrapper === 'loan_mortgage' || wrapper === 'other_liability') {
    return 'liability';
  }
  return 'asset';
}

export function buildDefaultSubtypeForWrapper(wrapper: TaxWrapper): AccountSubtype {
  switch (wrapper) {
    case 'taxable':
      return 'checking';
    case 'tax_deferred_401k_ira':
    case 'roth':
      return 'retirement';
    case 'hsa':
      return 'hsa';
    case '529':
      return '529';
    case 'credit_card':
      return 'credit_card';
    case 'real_estate':
      return 'real_estate';
    case 'loan_mortgage':
      return 'mortgage';
    case 'other_asset':
    case 'other_liability':
      return 'general';
  }
}

export function classifyAccountTreeGroup(account: AccountRecord): WealthTreeGroupKey {
  if (
    account.account_subtype === 'rsu_vesting' ||
    (account.account_subtype === 'equity_plan' && account.include_in_net_worth === false)
  ) {
    return 'equity_comp';
  }
  if (
    account.account_kind === 'liability' ||
    account.tax_wrapper === 'credit_card' ||
    account.tax_wrapper === 'loan_mortgage' ||
    account.tax_wrapper === 'other_liability' ||
    account.account_subtype === 'credit_card' ||
    account.account_subtype === 'mortgage' ||
    account.account_subtype === 'loan'
  ) {
    return 'credit_debt';
  }
  if (
    account.tax_wrapper === 'tax_deferred_401k_ira' ||
    account.tax_wrapper === 'roth' ||
    account.tax_wrapper === 'hsa' ||
    account.tax_wrapper === '529' ||
    account.account_subtype === 'retirement' ||
    account.account_subtype === 'hsa' ||
    account.account_subtype === '529'
  ) {
    return 'retirement_hsa';
  }
  if (
    account.tax_wrapper === 'real_estate' ||
    account.tax_wrapper === 'other_asset' ||
    account.account_subtype === 'real_estate'
  ) {
    return 'real_estate_other';
  }
  return 'cash_taxable';
}

export function isUsdCurrency(currency: string | null | undefined): boolean {
  return (currency || 'USD').trim().toUpperCase() === 'USD';
}

export function groupWealthAccounts(items: readonly WealthAccountTreeItem[]): WealthTreeGroup[] {
  const buckets = new Map<WealthTreeGroupKey, WealthAccountTreeItem[]>();
  for (const def of TREE_GROUP_DEFS) {
    buckets.set(def.key, []);
  }
  for (const item of items) {
    const key = classifyAccountTreeGroup(item.account);
    buckets.get(key)?.push(item);
  }

  return TREE_GROUP_DEFS.map((def) => {
    const groupItems = buckets.get(def.key) ?? [];
    let totalCents = 0;
    let deltaSum = 0;
    let hasDelta = false;

    for (const item of groupItems) {
      if (item.account.include_in_net_worth === false) {
        continue;
      }
      if (!isUsdCurrency(item.account.currency)) {
        continue;
      }
      totalCents += Number(item.balance_cents) || 0;
      if (item.delta_cents !== null && item.delta_cents !== undefined) {
        deltaSum += Number(item.delta_cents) || 0;
        hasDelta = true;
      }
    }

    const deltaCents = hasDelta ? deltaSum : null;
    const baseline = deltaCents !== null ? totalCents - deltaCents : 0;
    const deltaPct =
      deltaCents !== null && baseline !== 0 ? (deltaCents / Math.abs(baseline)) * 100 : null;

    return {
      key: def.key,
      label: def.label,
      items: groupItems,
      total_cents: totalCents,
      delta_cents: deltaCents,
      delta_pct: deltaPct,
    };
  });
}

export function formatNativeOrUsd(
  cents: number | string | null | undefined,
  currency = 'USD',
  { showSign = false }: { showSign?: boolean } = {},
): string {
  const code = (currency || 'USD').trim().toUpperCase();
  if (code === 'USD') {
    return formatCurrency(cents, { showSign });
  }
  if (cents === null || cents === undefined || Number.isNaN(Number(cents))) {
    return `${code} 0.00`;
  }
  const num = Number(cents) / 100;
  const absFormatted = Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (num < 0) {
    return `-${code} ${absFormatted}`;
  }
  if (showSign && num > 0) {
    return `+${code} ${absFormatted}`;
  }
  return `${code} ${absFormatted}`;
}

export function formatCompactCurrency(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || Number.isNaN(Number(cents))) {
    return '$0';
  }
  const dollars = Number(cents) / 100;
  const sign = dollars < 0 ? '-' : '';
  const abs = Math.abs(dollars);
  if (abs >= 1_000_000) {
    return `${sign}$${(abs / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2)}M`;
  }
  if (abs >= 1_000) {
    return `${sign}$${(abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}K`;
  }
  return `${sign}$${abs.toFixed(0)}`;
}

export function formatDeltaPercent(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) {
    return '—';
  }
  const num = Number(pct);
  const rounded = Object.is(num, -0) ? 0 : num;
  if (rounded > 0) {
    return `+${rounded.toFixed(2)}%`;
  }
  return `${rounded.toFixed(2)}%`;
}

export function formatPeriodDeltaLabel(
  period: WealthPeriod,
  coverage: HistoryCoverage,
  baselineDate: string | null,
): string {
  if (coverage === 'partial' && baselineDate) {
    return `${period} · since ${baselineDate}`;
  }
  if (coverage === 'none') {
    return `${period} · no history yet`;
  }
  return period;
}

export function formatSourceBadge(
  sources: readonly WealthDataSource[],
  accountSourceKind?: string,
  primarySource?: PrimaryDataSource,
  balanceSourcePriority?: SourcePriority,
): {
  label: string;
  color: 'default' | 'primary' | 'secondary' | 'warning';
} {
  if (primarySource) {
    return formatPrimarySourceBadge(primarySource);
  }
  const linkedProviders = sources.filter(
    (src): src is LinkedWealthProvider => src === 'simplefin' || src === 'snaptrade',
  );
  const resolved = resolvePrimaryDataSource(
    {
      source_kind: (accountSourceKind as AccountSourceKind | undefined) ?? 'manual',
      balance_source_priority: balanceSourcePriority ?? 'snaptrade_first',
    },
    linkedProviders,
    { hasWealthData: sources.length > 0 },
  );
  return formatPrimarySourceBadge(resolved);
}

function isValidIsoDate(raw: string): boolean {
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function splitCsvRow(line: string): string[] {
  if (line.includes('\t') && !line.includes(',')) {
    return line.split('\t').map((cell) => cell.trim());
  }
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? '';
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

const MAX_HISTORY_IMPORT_POINTS = 1500;

export function parseBalanceHistoryCsv(
  input: string,
  options: { isLiability?: boolean } = {},
): {
  points: WealthHistoryPointInput[];
  errors: string[];
} {
  const isLiability = Boolean(options.isLiability);
  const lines = String(input || '').split(/\r?\n/);
  const errors: string[] = [];
  const byDate = new Map<string, number>();

  let sawFirstNonEmpty = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = (lines[idx] ?? '').trim();
    if (!rawLine) {
      continue;
    }
    const lineNum = idx + 1;
    const cells = splitCsvRow(rawLine);
    const dateCell = (cells[0] ?? '').replace(/^["']|["']$/g, '').trim();
    const amountCell = (cells[1] ?? '').replace(/^["']|["']$/g, '').trim();

    if (!sawFirstNonEmpty) {
      sawFirstNonEmpty = true;
      if (
        /^date$/i.test(dateCell) ||
        /^snapshot_date$/i.test(dateCell) ||
        (/amount|balance|value/i.test(amountCell) && !/^-?\$?\d/.test(amountCell))
      ) {
        continue;
      }
    }

    if (cells.length < 2) {
      errors.push(`Line ${lineNum}: expected "YYYY-MM-DD,amount".`);
      continue;
    }
    if (!isValidIsoDate(dateCell)) {
      errors.push(`Line ${lineNum}: invalid date "${dateCell}".`);
      continue;
    }

    const cleanedAmount = amountCell.replaceAll('$', '').replaceAll(',', '').trim();
    const numeric = Number(cleanedAmount);
    if (!cleanedAmount || !Number.isFinite(numeric)) {
      errors.push(`Line ${lineNum}: invalid amount "${amountCell}".`);
      continue;
    }

    const rawCents = Math.round(numeric * 100);
    const normalizedCents = rawCents === 0 ? 0 : isLiability && rawCents > 0 ? -rawCents : rawCents;
    byDate.set(dateCell, normalizedCents);
  }

  let points = Array.from(byDate.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, balance_cents]) => ({ date, balance_cents }));

  if (points.length > MAX_HISTORY_IMPORT_POINTS) {
    errors.push(
      `Too many rows (${points.length}). Maximum ${MAX_HISTORY_IMPORT_POINTS.toLocaleString('en-US')} points per import; showing first ${MAX_HISTORY_IMPORT_POINTS.toLocaleString('en-US')}.`,
    );
    points = points.slice(0, MAX_HISTORY_IMPORT_POINTS);
  }

  return { points, errors };
}

export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isInvestmentAccount(account: AccountRecord): boolean {
  if (account.account_subtype && INVESTMENT_SUBTYPES.has(account.account_subtype)) {
    return true;
  }
  return INVESTMENT_WRAPPERS.has(account.tax_wrapper);
}

export interface AllAccountsSummary {
  netWorthCents: number;
  deltaCents: number | null;
  deltaPct: number | null;
  coverage: HistoryCoverage;
  baselineDate: string | null;
}

export function resolveAllAccountsSummary(overview: WealthOverviewResponse): AllAccountsSummary {
  if (overview.account_id === null) {
    return {
      netWorthCents: overview.net_worth_cents,
      deltaCents: overview.delta_cents,
      deltaPct: overview.delta_pct,
      coverage: overview.coverage,
      baselineDate: overview.baseline_date,
    };
  }

  const { user, spouse, joint } = overview.individuals;
  const parts: { item: typeof user; weight: number }[] = [];
  if (overview.owner === 'overall') {
    parts.push({ item: user, weight: 1 }, { item: spouse, weight: 1 }, { item: joint, weight: 1 });
  } else if (overview.owner === 'user') {
    parts.push({ item: user, weight: 1 });
    if (overview.include_half_joint) parts.push({ item: joint, weight: 0.5 });
  } else if (overview.owner === 'spouse') {
    parts.push({ item: spouse, weight: 1 });
    if (overview.include_half_joint) parts.push({ item: joint, weight: 0.5 });
  } else {
    parts.push({ item: joint, weight: 1 });
  }

  const netWorthCents = parts.reduce(
    (sum, p) => sum + Math.round(p.item.net_worth_cents * p.weight),
    0,
  );
  let deltaSum = 0;
  let hasDelta = false;
  let hasPartial = false;
  let hasFull = false;
  let baselineDate: string | null = null;

  for (const p of parts) {
    if (p.item.delta_cents !== null) {
      deltaSum += Math.round(p.item.delta_cents * p.weight);
      hasDelta = true;
    }
    if (p.item.coverage === 'partial') hasPartial = true;
    else if (p.item.coverage === 'full') hasFull = true;
    if (p.item.baseline_date && (!baselineDate || p.item.baseline_date < baselineDate)) {
      baselineDate = p.item.baseline_date;
    }
  }

  const deltaCents = hasDelta ? deltaSum : null;
  const baseline = deltaCents !== null ? netWorthCents - deltaCents : 0;
  const deltaPct =
    deltaCents !== null && baseline !== 0 ? (deltaCents / Math.abs(baseline)) * 100 : null;
  const coverage: HistoryCoverage = hasPartial ? 'partial' : hasFull ? 'full' : 'none';

  return { netWorthCents, deltaCents, deltaPct, coverage, baselineDate };
}

export const SYNCED_COST_BASIS_MODE_OPTIONS: { value: CostBasisMode; label: string }[] = [
  { value: 'auto', label: 'Auto (provider heuristic)' },
  { value: 'per_share', label: 'Per share' },
  { value: 'total', label: 'Total position cost' },
  { value: 'manual', label: 'Manual total cost basis' },
];

export const MANUAL_COST_BASIS_MODE_OPTIONS: { value: CostBasisMode; label: string }[] = [
  { value: 'manual', label: 'Manual total cost basis' },
  { value: 'unavailable', label: 'Unavailable (no cost basis)' },
];

export function getCostBasisModeOptions(
  source: WealthDataSource,
): { value: CostBasisMode; label: string }[] {
  return source === 'manual' ? MANUAL_COST_BASIS_MODE_OPTIONS : SYNCED_COST_BASIS_MODE_OPTIONS;
}

export function resolveInitialCostBasisMode(
  source: WealthDataSource,
  currentMode: CostBasisMode,
): CostBasisMode {
  if (source === 'manual') {
    return currentMode === 'unavailable' ? 'unavailable' : 'manual';
  }
  return currentMode === 'unavailable' ? 'manual' : currentMode;
}

export interface HoldingEditValidationInput {
  source: WealthDataSource;
  costBasisMode: CostBasisMode;
  manualBasisInput: string;
  symbol: string;
  securityName: string;
  sharesInput: string;
  marketValueInput: string;
}

export type HoldingEditValidationResult =
  | {
      ok: true;
      payload: {
        cost_basis_mode: CostBasisMode;
        cost_basis_total_cents?: number | null;
        symbol?: string;
        security_name?: string;
        shares?: string;
        market_value_cents?: number;
      };
    }
  | { ok: false; error: string };

export function validateHoldingEditInput(
  input: HoldingEditValidationInput,
): HoldingEditValidationResult {
  const payload: {
    cost_basis_mode: CostBasisMode;
    cost_basis_total_cents?: number | null;
    symbol?: string;
    security_name?: string;
    shares?: string;
    market_value_cents?: number;
  } = {
    cost_basis_mode: input.costBasisMode,
  };

  if (input.costBasisMode === 'manual') {
    const cleaned = input.manualBasisInput.replaceAll('$', '').replaceAll(',', '').trim();
    const numeric = Number(cleaned);
    if (!cleaned || !Number.isFinite(numeric) || numeric < 0) {
      return { ok: false, error: 'Enter a valid non-negative total cost basis amount.' };
    }
    payload.cost_basis_total_cents = Math.round(numeric * 100);
  } else if (input.costBasisMode === 'unavailable') {
    payload.cost_basis_total_cents = null;
  }

  if (input.source === 'manual') {
    if (input.costBasisMode !== 'manual' && input.costBasisMode !== 'unavailable') {
      return {
        ok: false,
        error: 'Manual holdings only support manual or unavailable cost basis modes.',
      };
    }
    const sharesTrimmed = input.sharesInput.trim();
    const sharesNum = Number(sharesTrimmed);
    if (!sharesTrimmed || !Number.isFinite(sharesNum) || sharesNum <= 0) {
      return { ok: false, error: 'Enter a positive number of shares.' };
    }
    const cleanedVal = input.marketValueInput.replaceAll('$', '').replaceAll(',', '').trim();
    const numericVal = Number(cleanedVal);
    if (!cleanedVal || !Number.isFinite(numericVal) || numericVal < 0) {
      return { ok: false, error: 'Enter a valid non-negative market value.' };
    }
    payload.symbol = input.symbol.trim().toUpperCase();
    payload.security_name = input.securityName.trim();
    payload.shares = sharesTrimmed;
    payload.market_value_cents = Math.round(numericVal * 100);
  }

  return { ok: true, payload };
}
