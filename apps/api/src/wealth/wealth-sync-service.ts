import { randomUUID } from 'node:crypto';
import type {
  AccountKind,
  AccountRecord,
  AccountSubtype,
  CostBasisMode,
  HouseholdSettings,
  OwnerRole,
  RsuBalanceMode,
  SourcePriority,
  TaxWrapper,
  WealthConnectionRecord,
  WealthProvider,
  WealthProviderAccountRecord,
  WealthSyncAsyncAcceptedResponse,
  WealthSyncJobRecord,
  WealthSyncResult,
  WealthSyncRunRecord,
  WealthSyncServicePort,
  WealthTransactionRecord,
  WealthTxType,
} from '@w2fu/shared';
import type { DatabasePort } from '../types/db.js';
import { inferOwnerFromText } from '../account-registry.js';
import {
  SecretCryptoError,
  decryptSecret,
  encryptSecret,
  parseEncryptionKey,
  redactUrlCredentials,
} from '../crypto-secrets.js';
import { Decimal, ZERO, roundCents } from '../decimal.js';
import { reconcileAllAddonCardDuplicates } from './addon-card-dedup.js';
import {
  SimpleFinTimeoutError,
  SimpleFinUpstreamError,
  SimpleFinValidationError,
  type SimpleFinAccountPayload,
  type SimpleFinFetchResult,
  type SimpleFinHoldingPayload,
  type SimpleFinTransactionPayload,
} from './simplefin-client.js';
import {
  isSnapTradePersonalKeyError,
  SnapTradeConfigError,
  SnapTradeUpstreamError,
  type SnapTradeAccountPayload,
  type SnapTradeActivityPayload,
  type SnapTradeBalancePayload,
  type SnapTradePositionPayload,
} from './snaptrade-client.js';

export const SIMPLEFIN_DAILY_REQUEST_LIMIT = 20;
export const SIMPLEFIN_MANUAL_COOLDOWN_MS = 15 * 60 * 1000;
const SNAPTRADE_PERSONAL_EXTERNAL_USER_ID = 'personal';
const SNAPTRADE_PERSONAL_SECRET_SENTINEL = '__snaptrade_personal_key__';
const DEFAULT_INITIAL_LOOKBACK_DAYS = 60;
const DEFAULT_INCREMENTAL_LOOKBACK_DAYS = 14;
const DEFAULT_SIMPLEFIN_TIMEOUT_MS = 90_000;
const MAX_FINISHED_SYNC_JOBS = 20;
const TRANSFER_MATCH_WINDOW_DAYS = 5;
const FUZZY_BALANCE_ABS_TOLERANCE_CENTS = 10_000; // $100
const FUZZY_BALANCE_REL_TOLERANCE = 0.01; // 1%
const DEFAULT_SIMPLEFIN_INTERVAL_SECONDS = 21_600;
const DEFAULT_SNAPTRADE_INTERVAL_SECONDS = 14_400;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const TX_PAGE_SIZE = 500;

const VALID_OWNERS = new Set<OwnerRole>(['user', 'spouse', 'joint']);
const SECRET_PARAM_RE = /(userSecret|consumerKey|signature)=[^&\s]+/gi;

const INSTITUTION_SUFFIXES = [
  'national association',
  'federal credit union',
  'card services',
  'credit union',
  'investments',
  'investment',
  'brokerage',
  'securities',
  'corporation',
  'financial',
  'services',
  'service',
  'holdings',
  'company',
  'online',
  'trust',
  'group',
  'cards',
  'bank',
  'corp',
  'inc',
  'llc',
  'fcu',
  'fsb',
  'usa',
  'n a',
  'na',
  'co',
  'us',
  'and',
];

const INSTITUTION_ALIASES = new Map<string, string>([
  ['jpmorgan chase', 'chase'],
  ['jp morgan chase', 'chase'],
  ['jpmorgan', 'chase'],
  ['jp morgan', 'chase'],
  ['charles schwab', 'schwab'],
  ['bofa', 'bank of america'],
  ['american express', 'amex'],
  ['citibank', 'citi'],
  ['fidelity netbenefits', 'fidelity'],
  ['netbenefits', 'fidelity'],
  ['goldman sachs apple card', 'apple card'],
  ['shareworks by morgan stanley', 'shareworks'],
  ['morgan stanley at work', 'shareworks'],
  ['morgan stanley shareworks', 'shareworks'],
  ['solium shareworks', 'shareworks'],
  ['solium', 'shareworks'],
  ['morgan stanley stockplan connect', 'shareworks'],
  ['stockplan connect', 'shareworks'],
]);

const INSTITUTION_DOMAIN_MAP = new Map<string, string>([
  ['fidelity.com', 'fidelity'],
  ['netbenefits.com', 'fidelity'],
  ['chase.com', 'chase'],
  ['citi.com', 'citi'],
  ['citibank.com', 'citi'],
  ['americanexpress.com', 'amex'],
  ['amex.com', 'amex'],
  ['card.apple.com', 'apple card'],
  ['vanguard.com', 'vanguard'],
  ['schwab.com', 'schwab'],
  ['bankofamerica.com', 'bank of america'],
  ['wellsfargo.com', 'wells fargo'],
  ['capitalone.com', 'capital one'],
  ['discover.com', 'discover'],
  ['robinhood.com', 'robinhood'],
  ['etrade.com', 'etrade'],
  ['wealthfront.com', 'wealthfront'],
  ['betterment.com', 'betterment'],
  ['sofi.com', 'sofi'],
  ['ally.com', 'ally'],
  ['coinbase.com', 'coinbase'],
  ['interactivebrokers.com', 'interactive brokers'],
  ['ibkr.com', 'interactive brokers'],
  ['marcus.com', 'marcus'],
  ['shareworks.com', 'shareworks'],
  ['solium.com', 'shareworks'],
  ['shareworks.solium.com', 'shareworks'],
  ['stockplanconnect.com', 'shareworks'],
  ['atwork.morganstanley.com', 'shareworks'],
]);

function normalizeInstitutionFromDomain(rawDomain: string | null | undefined): string {
  if (typeof rawDomain !== 'string') return '';
  const cleaned = rawDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  if (!cleaned) return '';
  const direct = INSTITUTION_DOMAIN_MAP.get(cleaned);
  if (direct) return direct;
  const parts = cleaned.split('.');
  if (parts.length >= 2) {
    const root = parts.slice(-2).join('.');
    const fromRoot = INSTITUTION_DOMAIN_MAP.get(root);
    if (fromRoot) return fromRoot;
  }
  return '';
}

const TRANSFER_KEYWORD_RE =
  /\b(transfer|xfer|zelle|venmo|ach transfer|wire transfer|internal transfer|external transfer|online transfer|credit card payment|credit crd|crcardpmt|card pmt|card payment|autopay|online payment|mobile pmt|epayment|e-payment|epay|payment thank you|thank you - payment|applecard gsbank|moneyline|moneylink|fid bkg|vanguard buy|schwab brokerage|treasurydirect|treasury direct|robinhood|wealthfront|betterment|sofi invest|coinbase|interactive brokers|ibkr)\b/i;
const TRADE_KEYWORD_RE =
  /\b(you bought|you sold|purchase into core|redemption from core|reinvestment|stock purchase|etf purchase|mutual fund|shares of|sell to cover|rsu vest)\b/i;
const PAYROLL_OR_DEPOSIT_RE = /\b(payroll|direct deposit|salary|paycheck)\b/i;
const DIVIDEND_KEYWORD_RE = /\b(dividend|div reinvest|drip)\b/i;
const INTEREST_KEYWORD_RE = /\b(interest|apy|int paid)\b/i;
const TAX_KEYWORD_RE =
  /\b(irs|usataxpymt|eftps|tax payment|franchise tax|ftb|nys tax|estimated tax|us treasury)\b/i;

export interface SimpleFinClientLike {
  claimSetupToken(setupToken: string): Promise<string>;
  fetchAccounts(
    accessUrl: string,
    opts?: { startDateUnix?: number; includePending?: boolean; balancesOnly?: boolean },
  ): Promise<SimpleFinFetchResult>;
}

export interface SnapTradeClientLike {
  registerUser(userId: string): Promise<{ userId: string; userSecret: string }>;
  createConnectionPortalUrl(
    userId?: string | null,
    userSecret?: string | null,
    opts?: { customRedirect?: string },
  ): Promise<string>;
  deleteUser(userId: string): Promise<{ deleted: boolean; alreadyMissing: boolean }>;
  listAccounts(
    userId?: string | null,
    userSecret?: string | null,
  ): Promise<SnapTradeAccountPayload[]>;
  getAccountBalances(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
  ): Promise<SnapTradeBalancePayload[]>;
  getAccountPositions(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
  ): Promise<SnapTradePositionPayload[]>;
  getAccountActivities(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
    opts?: { startDate?: string; endDate?: string },
  ): Promise<SnapTradeActivityPayload[]>;
}

export interface WealthSyncServiceOptions {
  db: DatabasePort;
  simpleFinClient?: SimpleFinClientLike | null;
  snapTradeClient?: SnapTradeClientLike | null;
  encryptionKey?: string | null;
  wealthSyncEnabled?: boolean;
  snaptradeConsumerKeyForRedaction?: string | null;
  simplefinSyncIntervalSeconds?: number;
  simplefinTimeoutMs?: number;
  simplefinInitialLookbackDays?: number;
  simplefinIncrementalLookbackDays?: number;
  snaptradeSyncIntervalSeconds?: number;
  onTransactionsUpserted?: (transactions: WealthTransactionRecord[]) => Promise<void> | void;
  now?: () => Date;
}

/**
 * Error thrown by WealthSyncService with an HTTP-aligned `statusCode`.
 */
export class WealthSyncError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 500) {
    super(message);
    this.name = 'WealthSyncError';
    this.statusCode = statusCode;
  }
}

/**
 * Normalize an institution name into a stable comparison key across aggregators.
 */
export function normalizeInstitutionKey(
  raw: string,
  opts?: { orgDomain?: string | null; ownerKeywords?: readonly string[] },
): string {
  const fromDomain = normalizeInstitutionFromDomain(opts?.orgDomain);
  if (fromDomain) {
    return fromDomain;
  }

  let base = raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!base) {
    return '';
  }

  // Strip custom household owner suffixes appended in aggregator labels
  // (e.g. "Fidelity Investments Sahil", "American Express Monali").
  if (opts?.ownerKeywords && opts.ownerKeywords.length > 0) {
    const ownerTokens = opts.ownerKeywords
      .map((kw) =>
        kw
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .trim(),
      )
      .filter((kw) => kw.length >= 2)
      .sort((a, b) => b.length - a.length);
    for (const token of ownerTokens) {
      if (base.endsWith(` ${token}`)) {
        const candidate = base.slice(0, -(token.length + 1)).trim();
        if (candidate.length > 0) {
          base = candidate;
        }
      }
    }
  }

  let normalized = base.startsWith('the ') ? base.slice(4).trim() : base;
  const preStrip = normalized;

  let changed = true;
  while (changed && normalized.length > 0) {
    changed = false;
    for (const suffix of INSTITUTION_SUFFIXES) {
      if (normalized === suffix) {
        break;
      }
      if (normalized.endsWith(` ${suffix}`)) {
        const candidate = normalized.slice(0, -(suffix.length + 1)).trim();
        if (candidate.length > 0) {
          normalized = candidate;
          changed = true;
          break;
        }
      }
    }
  }

  const finalKey = normalized || preStrip;
  return INSTITUTION_ALIASES.get(finalKey) ?? finalKey;
}

/**
 * Detect individual/joint owner for a synced SimpleFIN/SnapTrade account.
 * Checks account name first (so e.g. "Joint Checking" under "Chase Bank (Sahil)" resolves to joint),
 * then institution name (e.g. "American Express (Monali)" -> spouse), then falls back to defaultOwner.
 */
export function inferSyncedAccountOwner(
  desc: { accountName: string; institutionName: string },
  defaultOwner: OwnerRole,
  householdSettings?: HouseholdSettings | null,
): { owner: OwnerRole; matchedFromText: boolean } {
  const fromAccountName = inferOwnerFromText(desc.accountName, householdSettings);
  if (fromAccountName) {
    return { owner: fromAccountName, matchedFromText: true };
  }
  const fromInstitution = inferOwnerFromText(desc.institutionName, householdSettings);
  if (fromInstitution) {
    return { owner: fromInstitution, matchedFromText: true };
  }
  return { owner: defaultOwner, matchedFromText: false };
}

export interface InferredAccountClassification {
  taxWrapper: TaxWrapper;
  accountKind: AccountKind;
  accountSubtype: AccountSubtype;
}

export interface InferredAccountClassificationWithRsu extends InferredAccountClassification {
  includeInNetWorth: boolean;
  rsuBalanceMode: RsuBalanceMode;
}

const EQUITY_PLAN_CUSTODIAN_RE =
  /\b(shareworks|solium|morgan stanley at work|stockplan connect|carta|pulley)\b/;

export function isEquityPlanCustodian(institution: string): boolean {
  const instLower = institution.toLowerCase();
  if (EQUITY_PLAN_CUSTODIAN_RE.test(instLower)) {
    return true;
  }
  return normalizeInstitutionKey(institution) === 'shareworks';
}

/**
 * Infer canonical tax wrapper, asset/liability kind, subtype, Net Worth inclusion,
 * and RSU balance mode from remote metadata.
 */
export function inferAccountClassificationWithRsu(
  institution: string,
  accountName: string,
  rawType: string,
  rawBalanceCents?: number | null,
  opts?: { availableBalanceCents?: number | null; provider?: WealthProvider | null },
): InferredAccountClassificationWithRsu {
  // Intentionally inspect account name + raw type separately from institution name
  // so terms like "Credit Union" do not trigger credit_card liability classification.
  const nameLower = accountName.toLowerCase();
  const text = `${accountName} ${rawType}`.toLowerCase();
  const rawTypeLower = rawType.trim().toLowerCase();
  const instLower = institution.toLowerCase();
  const defaultMeta = {
    includeInNetWorth: true,
    rsuBalanceMode: 'full_balance' as RsuBalanceMode,
  };

  // Liabilities
  if (
    rawTypeLower === 'credit' ||
    rawTypeLower === 'credit_card' ||
    rawTypeLower === 'cc' ||
    /\b(credit card|creditcard|visa|mastercard|amex|sapphire|freedom|platinum card|gold card|green card|blue cash|custom cash|double cash|venture card|united explorer|quicksilver|savor|active cash|autograph|everyday card)\b/.test(
      text,
    ) ||
    (/\bcredit\b/.test(text) && !/\bcredit union\b/.test(text)) ||
    instLower.includes('apple card') ||
    (instLower.includes('american express') && !/\b(checking|savings|hysa)\b/.test(text)) ||
    (typeof rawBalanceCents === 'number' &&
      rawBalanceCents < 0 &&
      (/\bcard\b/.test(text) || /\bexplorer\b/.test(text)) &&
      !/\b(debit|checking|savings)\b/.test(text))
  ) {
    return {
      taxWrapper: 'credit_card',
      accountKind: 'liability',
      accountSubtype: 'credit_card',
      ...defaultMeta,
    };
  }
  if (/\b(mortgage|home loan|heloc)\b/.test(text)) {
    return {
      taxWrapper: 'loan_mortgage',
      accountKind: 'liability',
      accountSubtype: 'mortgage',
      ...defaultMeta,
    };
  }
  if (/\b(auto loan|car loan|student loan|personal loan|loan|installment)\b/.test(text)) {
    return {
      taxWrapper: 'loan_mortgage',
      accountKind: 'liability',
      accountSubtype: 'loan',
      ...defaultMeta,
    };
  }
  if (/\b(liability|debt|margin balance|line of credit)\b/.test(text)) {
    return {
      taxWrapper: 'other_liability',
      accountKind: 'liability',
      accountSubtype: 'general',
      ...defaultMeta,
    };
  }

  // Tax-advantaged wrappers
  if (/\b(hsa|health savings)\b/.test(text)) {
    return { taxWrapper: 'hsa', accountKind: 'asset', accountSubtype: 'hsa', ...defaultMeta };
  }
  if (/\b(529|college savings|education savings)\b/.test(text)) {
    return { taxWrapper: '529', accountKind: 'asset', accountSubtype: '529', ...defaultMeta };
  }
  if (/\broth\b/.test(text)) {
    return {
      taxWrapper: 'roth',
      accountKind: 'asset',
      accountSubtype: 'retirement',
      ...defaultMeta,
    };
  }
  if (
    /\b(401\s*\(?k\)?|403\s*\(?b\)?|457|traditional ira|rollover ira|sep ira|simple ira|ira|retirement|pension|tsp|thrift savings)\b/.test(
      text,
    )
  ) {
    return {
      taxWrapper: 'tax_deferred_401k_ira',
      accountKind: 'asset',
      accountSubtype: 'retirement',
      ...defaultMeta,
    };
  }

  // Real estate
  if (
    /\b(real estate|primary home|primary residence|rental property|property value)\b/.test(text)
  ) {
    return {
      taxWrapper: 'real_estate',
      accountKind: 'asset',
      accountSubtype: 'real_estate',
      ...defaultMeta,
    };
  }

  // Equity compensation / RSU vesting plans (Shareworks, Morgan Stanley at Work, StockPlan Connect, etc.)
  const isCustodian = isEquityPlanCustodian(institution);
  const availableCents = opts?.availableBalanceCents ?? null;
  const isBundledSimpleFinEquity =
    opts?.provider === 'simplefin' &&
    isCustodian &&
    typeof rawBalanceCents === 'number' &&
    typeof availableCents === 'number' &&
    availableCents >= 0 &&
    rawBalanceCents > availableCents;

  const hasExplicitUnvestedName = /\b(unvested|vesting)\b/.test(nameLower);
  const hasUnvestedMarker =
    hasExplicitUnvestedName ||
    /\b(rsus?|gsus?|restricted stock|equity award|stock award|stock grant|lti|long term incentive)\b/.test(
      nameLower,
    );
  // Check vested/cash markers against accountName (not rawType) so SimpleFIN rawType='brokerage'
  // never overrides an explicitly named "Unvested RSUs" account.
  const hasVestedOrCashNameMarker =
    !hasExplicitUnvestedName &&
    /\b(vested|cash|checking|savings|money market|espp|brokerage|individual|joint)\b/.test(
      nameLower,
    );
  const hasEquityPlanNameMarker =
    /\b(shareworks|stock plan|equity plan|espp|vested shares?|employee stock|equity comp)\b/.test(
      text,
    );

  // Pure unvested RSU account: auto-excluded from baseline Net Worth so unvested RSUs don't inflate wealth
  // or double-count with the + Unvested RSUs overlay. If a SimpleFIN equity custodian bundles vested + unvested
  // into one account (available > 0 and raw > available), treat it as a bundled equity_plan using available_only.
  if (
    hasUnvestedMarker &&
    !hasVestedOrCashNameMarker &&
    !(isBundledSimpleFinEquity && availableCents !== null && availableCents > 0)
  ) {
    return {
      taxWrapper: 'taxable',
      accountKind: 'asset',
      accountSubtype: 'rsu_vesting',
      includeInNetWorth: false,
      rsuBalanceMode: 'exclude_unvested',
    };
  }

  if (
    (isCustodian && !/\b(checking|savings|money market|hysa|credit)\b/.test(nameLower)) ||
    hasEquityPlanNameMarker
  ) {
    return {
      taxWrapper: 'taxable',
      accountKind: 'asset',
      accountSubtype: 'equity_plan',
      includeInNetWorth: true,
      rsuBalanceMode: isBundledSimpleFinEquity ? 'available_only' : 'full_balance',
    };
  }

  // Cash & taxable
  if (/\b(money market|mmf|settlement fund|sweep)\b/.test(text)) {
    return {
      taxWrapper: 'taxable',
      accountKind: 'asset',
      accountSubtype: 'money_market',
      ...defaultMeta,
    };
  }
  if (/\b(checking|debit|cash management|cma)\b/.test(text)) {
    return {
      taxWrapper: 'taxable',
      accountKind: 'asset',
      accountSubtype: 'checking',
      ...defaultMeta,
    };
  }
  if (/\b(savings|hysa|high yield|high-yield|certificate of deposit|cd)\b/.test(text)) {
    return {
      taxWrapper: 'taxable',
      accountKind: 'asset',
      accountSubtype: 'savings',
      ...defaultMeta,
    };
  }
  if (
    /\b(brokerage|individual|joint|investment|taxable|trading|equit|stock|trust|margin)\b/.test(
      text,
    )
  ) {
    return {
      taxWrapper: 'taxable',
      accountKind: 'asset',
      accountSubtype: 'brokerage',
      ...defaultMeta,
    };
  }

  return { taxWrapper: 'taxable', accountKind: 'asset', accountSubtype: 'general', ...defaultMeta };
}

/**
 * Backward-compatible wrapper returning taxWrapper, accountKind, and accountSubtype.
 */
export function inferAccountClassification(
  institution: string,
  accountName: string,
  rawType: string,
  rawBalanceCents?: number | null,
): InferredAccountClassification {
  const full = inferAccountClassificationWithRsu(
    institution,
    accountName,
    rawType,
    rawBalanceCents,
  );
  return {
    taxWrapper: full.taxWrapper,
    accountKind: full.accountKind,
    accountSubtype: full.accountSubtype,
  };
}

function divideBasisPerShare(
  totalCents: number,
  sharesDec: InstanceType<typeof Decimal>,
): number | null {
  if (sharesDec.lte(ZERO)) {
    return null;
  }
  return roundCents(new Decimal(totalCents).div(sharesDec));
}

function multiplyBasisTotal(
  perShareCents: number,
  sharesDec: InstanceType<typeof Decimal>,
): number {
  return roundCents(new Decimal(perShareCents).mul(sharesDec));
}

function isBasisOutlier(opts: {
  chosenTotalCents: number | null;
  alternateTotalCents: number | null;
  marketValueCents: number;
  sharesPositive: boolean;
}): boolean {
  if (
    !opts.sharesPositive ||
    opts.marketValueCents <= 0 ||
    opts.chosenTotalCents === null ||
    opts.alternateTotalCents === null ||
    opts.chosenTotalCents <= 0 ||
    opts.alternateTotalCents <= 0
  ) {
    return false;
  }

  const mv = new Decimal(opts.marketValueCents);
  const chosen = new Decimal(opts.chosenTotalCents);
  const alt = new Decimal(opts.alternateTotalCents);

  // > 500% gain (mv / total > 6) or > 85% loss (mv / total < 0.15)
  const extremeChosen = chosen.mul(6).lt(mv) || chosen.mul('0.15').gt(mv);
  if (!extremeChosen) {
    return false;
  }

  // Alternate interpretation within 0.25x - 4x of market value
  return alt.gte(mv.mul('0.25')) && alt.lte(mv.mul(4));
}

/**
 * Normalize SimpleFIN cost basis using institution conventions (Vanguard = per-share,
 * Fidelity/default = total), outlier detection, and preservation of explicit user overrides.
 */
export function normalizeSimpleFinCostBasis(opts: {
  institution: string;
  shares: number;
  marketValueCents: number;
  rawCostBasisCents: number | null;
  existingMode?: CostBasisMode;
  existingManualTotalCents?: number | null;
}): {
  costBasisTotalCents: number | null;
  costBasisPerShareCents: number | null;
  mode: CostBasisMode;
  needsReview: boolean;
} {
  const sharesDec =
    Number.isFinite(opts.shares) && opts.shares > 0 ? new Decimal(opts.shares) : ZERO;
  const sharesPositive = sharesDec.gt(ZERO);

  if (opts.existingMode === 'manual') {
    const total =
      opts.existingManualTotalCents !== undefined && opts.existingManualTotalCents !== null
        ? Math.trunc(opts.existingManualTotalCents)
        : null;
    return {
      costBasisTotalCents: total,
      costBasisPerShareCents: total !== null ? divideBasisPerShare(total, sharesDec) : null,
      mode: 'manual',
      needsReview: false,
    };
  }

  if (opts.existingMode === 'unavailable') {
    return {
      costBasisTotalCents: null,
      costBasisPerShareCents: null,
      mode: 'unavailable',
      needsReview: false,
    };
  }

  if (opts.existingMode === 'total') {
    if (opts.rawCostBasisCents === null || !Number.isFinite(opts.rawCostBasisCents)) {
      return {
        costBasisTotalCents: null,
        costBasisPerShareCents: null,
        mode: 'total',
        needsReview: false,
      };
    }
    const total = Math.trunc(opts.rawCostBasisCents);
    return {
      costBasisTotalCents: total,
      costBasisPerShareCents: divideBasisPerShare(total, sharesDec),
      mode: 'total',
      needsReview: false,
    };
  }

  if (opts.existingMode === 'per_share') {
    if (opts.rawCostBasisCents === null || !Number.isFinite(opts.rawCostBasisCents)) {
      return {
        costBasisTotalCents: null,
        costBasisPerShareCents: null,
        mode: 'per_share',
        needsReview: false,
      };
    }
    const perShare = Math.trunc(opts.rawCostBasisCents);
    return {
      costBasisTotalCents: sharesPositive ? multiplyBasisTotal(perShare, sharesDec) : null,
      costBasisPerShareCents: perShare,
      mode: 'per_share',
      needsReview: false,
    };
  }

  if (opts.rawCostBasisCents === null || !Number.isFinite(opts.rawCostBasisCents)) {
    return {
      costBasisTotalCents: null,
      costBasisPerShareCents: null,
      mode: 'unavailable',
      needsReview: false,
    };
  }

  const rawCents = Math.trunc(opts.rawCostBasisCents);
  const instKey = normalizeInstitutionKey(opts.institution);
  const isPerShareInstitution = instKey === 'vanguard';

  if (isPerShareInstitution) {
    const perShare = rawCents;
    const total = sharesPositive ? multiplyBasisTotal(perShare, sharesDec) : null;
    const needsReview = isBasisOutlier({
      chosenTotalCents: total,
      alternateTotalCents: rawCents,
      marketValueCents: opts.marketValueCents,
      sharesPositive,
    });
    return {
      costBasisTotalCents: total,
      costBasisPerShareCents: perShare,
      mode: 'auto',
      needsReview,
    };
  }

  const total = rawCents;
  const perShare = divideBasisPerShare(total, sharesDec);
  const altTotal = sharesPositive ? multiplyBasisTotal(rawCents, sharesDec) : null;
  const needsReview = isBasisOutlier({
    chosenTotalCents: total,
    alternateTotalCents: altTotal,
    marketValueCents: opts.marketValueCents,
    sharesPositive,
  });
  return {
    costBasisTotalCents: total,
    costBasisPerShareCents: perShare,
    mode: 'auto',
    needsReview,
  };
}

function normalizeSignedCents(rawCents: number, isLiability: boolean): number {
  const truncated = Math.trunc(rawCents);
  if (isLiability && truncated > 0) {
    return -truncated;
  }
  return truncated === 0 ? 0 : truncated;
}

function shouldProviderWrite(
  priority: SourcePriority | undefined,
  provider: WealthProvider,
  activeLinkedProviders: Set<WealthProvider>,
): boolean {
  const effectivePriority = priority ?? 'snaptrade_first';
  if (effectivePriority === 'manual_only') {
    return false;
  }
  if (effectivePriority === 'snaptrade_first') {
    return provider === 'snaptrade' || !activeLinkedProviders.has('snaptrade');
  }
  return provider === 'simplefin' || !activeLinkedProviders.has('simplefin');
}

function connectionAad(provider: WealthProvider, connectionId: number): string {
  return `wealth_connection:${provider}:${Math.trunc(connectionId)}`;
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(ms + deltaDays * MS_PER_DAY).toISOString().slice(0, 10);
}

function diffIsoDays(dateA: string, dateB: string): number {
  const msA = Date.parse(`${dateA.slice(0, 10)}T00:00:00Z`);
  const msB = Date.parse(`${dateB.slice(0, 10)}T00:00:00Z`);
  return Math.round((msA - msB) / MS_PER_DAY);
}

function isInvestmentAccountForTx(
  account?: Pick<AccountRecord, 'account_subtype' | 'tax_wrapper'>,
): boolean {
  if (!account) return false;
  if (
    account.account_subtype === 'brokerage' ||
    account.account_subtype === 'retirement' ||
    account.account_subtype === 'hsa' ||
    account.account_subtype === '529' ||
    account.account_subtype === 'equity_plan' ||
    account.account_subtype === 'rsu_vesting'
  ) {
    return true;
  }
  return (
    account.tax_wrapper === 'tax_deferred_401k_ira' ||
    account.tax_wrapper === 'roth' ||
    account.tax_wrapper === 'hsa' ||
    account.tax_wrapper === '529'
  );
}

function classifySimpleFinTx(
  tx: SimpleFinTransactionPayload,
  account?: Pick<AccountRecord, 'account_subtype' | 'tax_wrapper'>,
): {
  txType: WealthTxType;
  isTransfer: boolean;
} {
  const text = `${tx.payee} ${tx.description} ${tx.memo}`.trim();
  if (TRANSFER_KEYWORD_RE.test(text) && !PAYROLL_OR_DEPOSIT_RE.test(text)) {
    return { txType: 'transfer', isTransfer: true };
  }
  if (
    TRADE_KEYWORD_RE.test(text) ||
    (isInvestmentAccountForTx(account) && /\b(bought|sold|buy|sell|sweep|exchange)\b/i.test(text))
  ) {
    return { txType: 'trade', isTransfer: false };
  }
  if (DIVIDEND_KEYWORD_RE.test(text)) {
    return { txType: 'dividend', isTransfer: false };
  }
  if (INTEREST_KEYWORD_RE.test(text)) {
    return { txType: 'interest', isTransfer: false };
  }
  if (TAX_KEYWORD_RE.test(text)) {
    return { txType: 'tax', isTransfer: false };
  }
  if (tx.amountCents > 0) {
    return { txType: 'income', isTransfer: false };
  }
  if (tx.amountCents < 0) {
    return { txType: 'expense', isTransfer: false };
  }
  return { txType: 'other', isTransfer: false };
}

function classifySnapTradeActivity(activity: SnapTradeActivityPayload): {
  txType: WealthTxType;
  isTransfer: boolean;
} {
  const type = activity.type.trim().toUpperCase();
  switch (type) {
    case 'DIVIDEND':
    case 'REI':
      return { txType: 'dividend', isTransfer: false };
    case 'INTEREST':
      return { txType: 'interest', isTransfer: false };
    case 'BUY':
    case 'SELL':
    case 'OPTIONEXERCISE':
    case 'OPTIONASSIGNMENT':
    case 'OPTIONEXPIRATION':
    case 'SPLIT':
      return { txType: 'trade', isTransfer: false };
    case 'TAX':
      return { txType: 'tax', isTransfer: false };
    case 'CONTRIBUTION':
    case 'DEPOSIT':
      return { txType: 'income', isTransfer: false };
    case 'WITHDRAWAL':
    case 'FEE':
    case 'COMMISSION':
      return { txType: 'expense', isTransfer: false };
    case 'TRANSFER':
    case 'INTERNAL_TRANSFER':
      return { txType: 'transfer', isTransfer: true };
    default:
      return { txType: 'other', isTransfer: false };
  }
}

function enrichConnectionRecord(conn: WealthConnectionRecord): WealthConnectionRecord {
  if (conn.provider === 'simplefin') {
    return {
      ...conn,
      daily_request_limit: SIMPLEFIN_DAILY_REQUEST_LIMIT,
    };
  }
  return conn;
}

function isFuzzyBalanceMatch(candidateBalanceCents: number, remoteBalanceCents: number): boolean {
  const diff = Math.abs(candidateBalanceCents - remoteBalanceCents);
  const relTolerance = Math.max(
    Math.abs(candidateBalanceCents) * FUZZY_BALANCE_REL_TOLERANCE,
    Math.abs(remoteBalanceCents) * FUZZY_BALANCE_REL_TOLERANCE,
  );
  const tolerance = Math.max(relTolerance, FUZZY_BALANCE_ABS_TOLERANCE_CENTS);
  return diff <= tolerance;
}

function extractLast4FromAccountLabel(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return '';
  const parenMatch = /\((\d{4})\)\s*$/.exec(trimmed);
  if (parenMatch?.[1]) return parenMatch[1];
  const maskedMatch = /(?:\*{2,}|x{2,}|•{2,})(\d{4})\b/i.exec(trimmed);
  if (maskedMatch?.[1]) return maskedMatch[1];
  const dashMatch = /-(\d{4})\s*$/.exec(trimmed);
  if (dashMatch?.[1]) return dashMatch[1];
  return '';
}

function getEffectiveAccountLast4(acc: AccountRecord): string {
  return acc.account_last4 || extractLast4FromAccountLabel(acc.account_label);
}

/**
 * Strict deterministic total order for choosing the surviving canonical account when
 * auto-merging duplicates: document/snaptrade > more active links > non-empty last4 > lower id.
 */
function compareCanonicalAccountRank(
  a: AccountRecord,
  b: AccountRecord,
  linkedProviderCountByAcct: ReadonlyMap<number, number>,
): number {
  const aDocOrSnap = a.source_kind === 'document' || a.source_kind === 'snaptrade' ? 0 : 1;
  const bDocOrSnap = b.source_kind === 'document' || b.source_kind === 'snaptrade' ? 0 : 1;
  if (aDocOrSnap !== bDocOrSnap) return aDocOrSnap - bDocOrSnap;
  const aLinks = linkedProviderCountByAcct.get(a.id) ?? 0;
  const bLinks = linkedProviderCountByAcct.get(b.id) ?? 0;
  if (aLinks !== bLinks) return bLinks - aLinks;
  const aHasLast4 = a.account_last4 ? 0 : 1;
  const bHasLast4 = b.account_last4 ? 0 : 1;
  if (aHasLast4 !== bHasLast4) return aHasLast4 - bHasLast4;
  return a.id - b.id;
}

function buildEmptySyncResult(): WealthSyncResult {
  return {
    runs: [],
    status: 'success',
    accounts_synced: 0,
    snapshots_written: 0,
    holdings_synced: 0,
    transactions_synced: 0,
    pending_review_count: 0,
    warnings: [],
    errors: [],
  };
}

function mergeSyncResultStatus(result: WealthSyncResult, hadAnySuccess: boolean): void {
  if (result.errors.length > 0 && !hadAnySuccess) {
    result.status = 'error';
  } else if (result.errors.length > 0 || result.warnings.length > 0) {
    result.status = 'partial';
  } else {
    result.status = 'success';
  }
}

interface RemoteAccountDescriptor {
  externalAccountId: string;
  institutionName: string;
  accountName: string;
  accountNumberLast4: string;
  accountTypeRaw: string;
  currency: string;
  rawBalanceCents: number | null;
  availableBalanceCents: number | null;
  balanceAsOfIso: string | null;
  snapshotDate: string;
  metadataJson: Record<string, unknown>;
}

interface SyncAccumulator {
  accountsSynced: number;
  snapshotsWritten: number;
  holdingsSynced: number;
  transactionsSynced: number;
  pendingReviewCount: number;
  warnings: string[];
  minTxDate: string | null;
  maxTxDate: string | null;
}

function trackTxDate(acc: SyncAccumulator, isoDate: string): void {
  if (!acc.minTxDate || isoDate < acc.minTxDate) {
    acc.minTxDate = isoDate;
  }
  if (!acc.maxTxDate || isoDate > acc.maxTxDate) {
    acc.maxTxDate = isoDate;
  }
}

function pickSnapTradeBalance(
  balances: SnapTradeBalancePayload[],
  preferredCurrency: string,
  fallbackTotalCents: number | null,
): { totalCents: number | null; availableCents: number | null } {
  const upperPref = preferredCurrency.toUpperCase();
  const matched =
    balances.find((b) => b.currency.toUpperCase() === upperPref) ?? balances[0] ?? null;
  if (!matched) {
    return { totalCents: fallbackTotalCents, availableCents: null };
  }
  return {
    totalCents: matched.totalCents ?? fallbackTotalCents,
    availableCents: matched.cashCents ?? matched.buyingPowerCents ?? null,
  };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Orchestrates SimpleFIN Bridge and SnapTrade syncing, cross-provider account linking and
 * deduplication, cost-basis normalization, quota protection, and transfer detection.
 */
export class WealthSyncService implements WealthSyncServicePort {
  private readonly db: DatabasePort;

  private readonly simpleFinClient: SimpleFinClientLike | null;

  private readonly snapTradeClient: SnapTradeClientLike | null;

  private readonly encryptionKeyRaw: string | null;

  private readonly wealthSyncEnabled: boolean;

  private readonly snaptradeConsumerKeyForRedaction: string | null;

  private readonly simplefinSyncIntervalSeconds: number;

  private readonly simplefinTimeoutMs: number;

  private readonly simplefinInitialLookbackDays: number;

  private readonly simplefinIncrementalLookbackDays: number;

  private readonly snaptradeSyncIntervalSeconds: number;

  private readonly onTransactionsUpserted:
    ((transactions: WealthTransactionRecord[]) => Promise<void> | void) | null;

  private readonly now: () => Date;

  private readonly connectionLocks = new Map<number, Promise<void>>();

  private readonly syncJobs = new Map<string, WealthSyncJobRecord>();

  constructor(opts: WealthSyncServiceOptions) {
    this.db = opts.db;
    this.simpleFinClient = opts.simpleFinClient ?? null;
    this.snapTradeClient = opts.snapTradeClient ?? null;
    this.encryptionKeyRaw = opts.encryptionKey?.trim() || null;
    this.wealthSyncEnabled = opts.wealthSyncEnabled ?? true;
    this.snaptradeConsumerKeyForRedaction = opts.snaptradeConsumerKeyForRedaction?.trim() || null;
    this.simplefinSyncIntervalSeconds =
      opts.simplefinSyncIntervalSeconds ?? DEFAULT_SIMPLEFIN_INTERVAL_SECONDS;
    this.simplefinTimeoutMs = opts.simplefinTimeoutMs ?? DEFAULT_SIMPLEFIN_TIMEOUT_MS;
    this.simplefinInitialLookbackDays =
      opts.simplefinInitialLookbackDays ?? DEFAULT_INITIAL_LOOKBACK_DAYS;
    this.simplefinIncrementalLookbackDays =
      opts.simplefinIncrementalLookbackDays ?? DEFAULT_INCREMENTAL_LOOKBACK_DAYS;
    this.snaptradeSyncIntervalSeconds =
      opts.snaptradeSyncIntervalSeconds ?? DEFAULT_SNAPTRADE_INTERVAL_SECONDS;
    this.onTransactionsUpserted = opts.onTransactionsUpserted ?? null;
    this.now = opts.now ?? (() => new Date());
  }

  private assertSyncEnabled(): void {
    if (!this.wealthSyncEnabled) {
      throw new WealthSyncError('Wealth sync is disabled (WEALTH_SYNC_ENABLED=false)', 503);
    }
  }

  private requireEncryptionKey(): Buffer {
    if (!this.encryptionKeyRaw) {
      throw new WealthSyncError('WEALTH_ENCRYPTION_KEY is not configured', 503);
    }
    try {
      return parseEncryptionKey(this.encryptionKeyRaw);
    } catch (err) {
      if (err instanceof SecretCryptoError) {
        throw new WealthSyncError(err.message, 503);
      }
      throw new WealthSyncError('WEALTH_ENCRYPTION_KEY is invalid', 503);
    }
  }

  private sanitize(message: string, extraSecrets: readonly (string | undefined)[] = []): string {
    let cleaned = redactUrlCredentials(message).replace(SECRET_PARAM_RE, '$1=[REDACTED]');
    const secrets = [
      this.encryptionKeyRaw ?? undefined,
      this.snaptradeConsumerKeyForRedaction ?? undefined,
      ...extraSecrets,
    ]
      .filter((s): s is string => typeof s === 'string' && s.length > 0)
      .sort((a, b) => b.length - a.length);

    for (const secret of secrets) {
      cleaned = cleaned.split(secret).join('[REDACTED]');
    }
    return cleaned.slice(0, 500);
  }

  private withConnectionLock<T>(connectionId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.connectionLocks.get(connectionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.connectionLocks.set(connectionId, tail);

    return prev
      .then(() => fn())
      .finally(() => {
        release();
        if (this.connectionLocks.get(connectionId) === tail) {
          this.connectionLocks.delete(connectionId);
        }
      });
  }

  private async persistConnectionWithEncryptedSecret(opts: {
    provider: WealthProvider;
    label: string;
    defaultOwner: OwnerRole;
    externalUserId: string | null;
    secretPlaintext: string;
    key: Buffer;
  }): Promise<WealthConnectionRecord> {
    const created = await this.db.createWealthConnection({
      provider: opts.provider,
      label: opts.label.trim(),
      default_owner: opts.defaultOwner,
      status: 'active',
      external_user_id: opts.externalUserId,
      encrypted_credentials: 'pending',
    });

    try {
      const ciphertext = encryptSecret(
        opts.secretPlaintext,
        opts.key,
        connectionAad(opts.provider, created.id),
      );
      const updated = await this.db.updateWealthConnectionSyncState(created.id, {
        encrypted_credentials: ciphertext,
      });
      if (!updated) {
        throw new Error('Failed to store encrypted connection credentials');
      }
      return enrichConnectionRecord(updated);
    } catch (err) {
      await this.db.deleteWealthConnection(created.id).catch(() => {});
      throw err;
    }
  }

  private decryptConnectionSecret(
    provider: WealthProvider,
    connectionId: number,
    encryptedCredentials: string,
    key: Buffer,
  ): string {
    try {
      return decryptSecret(encryptedCredentials, key, connectionAad(provider, connectionId));
    } catch {
      throw new WealthSyncError('Failed to decrypt stored provider credentials', 500);
    }
  }

  private assertValidOwner(owner: OwnerRole): void {
    if (!VALID_OWNERS.has(owner)) {
      throw new WealthSyncError('defaultOwner must be user, spouse, or joint', 400);
    }
  }

  private async claimAndPersistSimplefinConnection(opts: {
    label: string;
    defaultOwner: OwnerRole;
    setupToken: string;
  }): Promise<WealthConnectionRecord> {
    this.assertSyncEnabled();
    const key = this.requireEncryptionKey();
    if (!this.simpleFinClient) {
      throw new WealthSyncError('SimpleFIN client is not configured', 503);
    }
    const label = opts.label.trim();
    const setupToken = opts.setupToken.trim();
    if (!label) {
      throw new WealthSyncError('Connection label is required', 400);
    }
    if (!setupToken) {
      throw new WealthSyncError('SimpleFIN setup token is required', 400);
    }
    this.assertValidOwner(opts.defaultOwner);

    let accessUrl: string;
    try {
      accessUrl = await this.simpleFinClient.claimSetupToken(setupToken);
    } catch (err) {
      const msg = this.sanitize(err instanceof Error ? err.message : String(err));
      if (err instanceof SimpleFinValidationError) {
        throw new WealthSyncError(msg, 400);
      }
      if (err instanceof SimpleFinUpstreamError) {
        throw new WealthSyncError(msg, 502);
      }
      throw new WealthSyncError(msg, 502);
    }

    return this.persistConnectionWithEncryptedSecret({
      provider: 'simplefin',
      label,
      defaultOwner: opts.defaultOwner,
      externalUserId: null,
      secretPlaintext: accessUrl,
      key,
    });
  }

  async claimSimplefinToken(opts: {
    label: string;
    defaultOwner: OwnerRole;
    setupToken: string;
  }): Promise<{ connection: WealthConnectionRecord; syncResult: WealthSyncResult }> {
    const created = await this.claimAndPersistSimplefinConnection(opts);

    // SimpleFIN setup tokens are one-time use, so preserve the saved connection even if initial sync fails.
    const syncResult = await this.syncConnection(created.id, 'manual');
    const refreshed = (await this.db.getWealthConnection(created.id)) ?? created;
    return { connection: enrichConnectionRecord(refreshed), syncResult };
  }

  async claimSimplefinTokenAsync(opts: {
    label: string;
    defaultOwner: OwnerRole;
    setupToken: string;
  }): Promise<{
    connection: WealthConnectionRecord;
    syncJob: WealthSyncAsyncAcceptedResponse;
  }> {
    const created = await this.claimAndPersistSimplefinConnection(opts);
    const syncJob = await this.startAsyncSync({ connectionId: created.id });
    return { connection: enrichConnectionRecord(created), syncJob };
  }

  async registerSnaptradeUser(opts: {
    label: string;
    defaultOwner: OwnerRole;
  }): Promise<WealthConnectionRecord> {
    this.assertSyncEnabled();
    const key = this.requireEncryptionKey();
    if (!this.snapTradeClient) {
      throw new WealthSyncError(
        'SnapTrade is not configured (set SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY)',
        503,
      );
    }
    const label = opts.label.trim();
    if (!label) {
      throw new WealthSyncError('Connection label is required', 400);
    }
    this.assertValidOwner(opts.defaultOwner);

    const proposedUserId = `w2fu-${opts.defaultOwner}-${randomUUID().slice(0, 8)}`;
    let externalUserId: string;
    let secretPlaintext: string;
    try {
      const registered = await this.snapTradeClient.registerUser(proposedUserId);
      externalUserId = registered.userId;
      secretPlaintext = registered.userSecret;
    } catch (err) {
      if (isSnapTradePersonalKeyError(err)) {
        // Personal SnapTrade keys already have a user bound to the API key;
        // verify credentials with a Personal-mode listAccounts call before persisting.
        try {
          await this.snapTradeClient.listAccounts(null, null);
        } catch (verifyErr) {
          const msg = this.sanitize(
            verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
          );
          if (verifyErr instanceof SnapTradeConfigError) {
            throw new WealthSyncError(msg, 503);
          }
          throw new WealthSyncError(msg, 502);
        }
        externalUserId = SNAPTRADE_PERSONAL_EXTERNAL_USER_ID;
        secretPlaintext = SNAPTRADE_PERSONAL_SECRET_SENTINEL;
      } else {
        const msg = this.sanitize(err instanceof Error ? err.message : String(err));
        if (err instanceof SnapTradeConfigError) {
          throw new WealthSyncError(msg, 503);
        }
        if (err instanceof SnapTradeUpstreamError) {
          throw new WealthSyncError(msg, 502);
        }
        throw new WealthSyncError(msg, 502);
      }
    }

    return this.persistConnectionWithEncryptedSecret({
      provider: 'snaptrade',
      label,
      defaultOwner: opts.defaultOwner,
      externalUserId,
      secretPlaintext,
      key,
    });
  }

  private resolveSnapTradeAuth(
    externalUserId: string | null,
    decryptedSecret: string,
  ): { userId: string | null; userSecret: string | null; isPersonal: boolean } {
    if (
      externalUserId === SNAPTRADE_PERSONAL_EXTERNAL_USER_ID ||
      decryptedSecret === SNAPTRADE_PERSONAL_SECRET_SENTINEL
    ) {
      return { userId: null, userSecret: null, isPersonal: true };
    }
    if (!externalUserId) {
      throw new WealthSyncError('SnapTrade connection is missing external_user_id', 500);
    }
    return { userId: externalUserId, userSecret: decryptedSecret, isPersonal: false };
  }

  async createSnaptradePortalUrl(
    connectionId: number,
    opts?: { customRedirect?: string },
  ): Promise<{ redirectUrl: string }> {
    this.assertSyncEnabled();
    const key = this.requireEncryptionKey();
    if (!this.snapTradeClient) {
      throw new WealthSyncError('SnapTrade is not configured', 503);
    }

    const conn = await this.db.getWealthConnectionWithCredentials(connectionId);
    if (!conn) {
      throw new WealthSyncError('Wealth connection not found', 404);
    }
    if (conn.provider !== 'snaptrade') {
      throw new WealthSyncError('Connection portal URL is only supported for SnapTrade', 400);
    }

    const decryptedSecret = this.decryptConnectionSecret(
      'snaptrade',
      conn.id,
      conn.encrypted_credentials,
      key,
    );
    const auth = this.resolveSnapTradeAuth(conn.external_user_id, decryptedSecret);

    try {
      const redirectUrl = await this.snapTradeClient.createConnectionPortalUrl(
        auth.userId,
        auth.userSecret,
        opts,
      );
      return { redirectUrl };
    } catch (err) {
      const msg = this.sanitize(
        err instanceof Error ? err.message : String(err),
        auth.userSecret ? [auth.userSecret] : [],
      );
      if (err instanceof SnapTradeConfigError) {
        throw new WealthSyncError(msg, 400);
      }
      throw new WealthSyncError(msg, 502);
    }
  }

  async deleteConnection(
    connectionId: number,
    opts?: { forceLocalDelete?: boolean },
  ): Promise<{ deleted: boolean; upstreamDeleted: boolean }> {
    const conn = await this.db.getWealthConnection(connectionId);
    if (!conn) {
      throw new WealthSyncError('Wealth connection not found', 404);
    }

    let upstreamDeleted = false;
    const isPersonalSnapTrade =
      conn.provider === 'snaptrade' &&
      conn.external_user_id === SNAPTRADE_PERSONAL_EXTERNAL_USER_ID;
    if (conn.provider === 'snaptrade' && conn.external_user_id && !isPersonalSnapTrade) {
      if (!this.snapTradeClient) {
        if (!opts?.forceLocalDelete) {
          throw new WealthSyncError(
            'SnapTrade is not configured; cannot delete upstream user (pass forceLocalDelete: true to delete locally)',
            502,
          );
        }
      } else {
        try {
          await this.snapTradeClient.deleteUser(conn.external_user_id);
          upstreamDeleted = true;
        } catch (err) {
          if (!opts?.forceLocalDelete) {
            const msg = this.sanitize(err instanceof Error ? err.message : String(err));
            throw new WealthSyncError(`Failed to delete SnapTrade user upstream: ${msg}`, 502);
          }
        }
      }
    }

    const deleted = await this.db.deleteWealthConnection(conn.id);
    return { deleted, upstreamDeleted };
  }

  private async getActiveLinkedProviders(canonicalAccountId: number): Promise<Set<WealthProvider>> {
    const links = await this.db.listWealthProviderAccounts({ canonicalAccountId });
    const providers = new Set<WealthProvider>();
    if (links.length === 0) {
      return providers;
    }
    const connections = await this.db.listWealthConnections();
    const activeConnectionIds = new Set(
      connections.filter((c) => c.status !== 'disabled').map((c) => c.id),
    );
    for (const link of links) {
      if (link.sync_status === 'linked' && activeConnectionIds.has(link.connection_id)) {
        providers.add(link.provider);
      }
    }
    return providers;
  }

  private async maybeWriteInitialSnapshotForLinkedAccount(
    providerAccount: WealthProviderAccountRecord,
    canonicalAccount: AccountRecord,
  ): Promise<void> {
    if (providerAccount.raw_balance_cents === null) {
      return;
    }
    const activeProviders = await this.getActiveLinkedProviders(canonicalAccount.id);
    if (
      !shouldProviderWrite(
        canonicalAccount.balance_source_priority,
        providerAccount.provider,
        activeProviders,
      )
    ) {
      return;
    }
    const isLiability = canonicalAccount.account_kind === 'liability';
    const snapshotDate = (providerAccount.balance_as_of ?? this.now().toISOString()).slice(0, 10);
    await this.db.upsertWealthBalanceSnapshot({
      account_id: canonicalAccount.id,
      snapshot_date: snapshotDate,
      balance_cents: normalizeSignedCents(providerAccount.raw_balance_cents, isLiability),
      available_balance_cents: providerAccount.available_balance_cents,
      source: providerAccount.provider,
      captured_at: this.now(),
    });
  }

  async linkProviderAccount(
    providerAccountId: number,
    opts: {
      action: 'link_existing' | 'create_new' | 'ignore';
      canonicalAccountId?: number | null;
      confirmMerge?: boolean;
    },
  ): Promise<{
    providerAccount: WealthProviderAccountRecord;
    canonicalAccount: AccountRecord | null;
  }> {
    const existingPa = await this.db.getWealthProviderAccount(providerAccountId);
    if (!existingPa) {
      throw new WealthSyncError('Provider account not found', 404);
    }

    if (opts.action === 'ignore') {
      const updated = await this.db.updateWealthProviderAccountLink(existingPa.id, {
        canonical_account_id: null,
        sync_status: 'ignored',
      });
      if (!updated) {
        throw new WealthSyncError('Provider account not found', 404);
      }
      return { providerAccount: updated, canonicalAccount: null };
    }

    if (opts.action === 'create_new') {
      if (existingPa.canonical_account_id !== null && !opts.confirmMerge) {
        throw new WealthSyncError(
          'Provider account is already linked; pass confirmMerge: true to detach into a new account',
          400,
        );
      }
      const conn = await this.db.getWealthConnection(existingPa.connection_id);
      const householdSettings = await this.getHouseholdSettingsSafe();
      const detected = inferSyncedAccountOwner(
        { accountName: existingPa.account_name, institutionName: existingPa.institution_name },
        conn?.default_owner ?? 'joint',
        householdSettings,
      );
      const classification = inferAccountClassificationWithRsu(
        existingPa.institution_name,
        existingPa.account_name,
        existingPa.account_type_raw,
        existingPa.raw_balance_cents,
        {
          availableBalanceCents: existingPa.available_balance_cents,
          provider: existingPa.provider,
        },
      );
      const labelSuffix = existingPa.account_number_last4
        ? ` (****${existingPa.account_number_last4})`
        : '';
      const baseDisambiguator = `${existingPa.provider}:${existingPa.external_account_id}`;
      const allAccountsForCreate = await this.db.listAccounts({ activeOnly: false });
      const instLower = (existingPa.institution_name || 'Unknown Institution').trim().toLowerCase();
      const collidesInactive = allAccountsForCreate.some(
        (acc) =>
          !acc.is_active &&
          acc.institution.trim().toLowerCase() === instLower &&
          acc.account_last4 === existingPa.account_number_last4 &&
          acc.owner === detected.owner &&
          acc.plan_number === '' &&
          (acc.disambiguator ?? '') === baseDisambiguator,
      );
      const disambiguator = collidesInactive
        ? `${baseDisambiguator}:${randomUUID().slice(0, 8)}`
        : baseDisambiguator;

      const createdAccount = await this.db.upsertAccount({
        institution: existingPa.institution_name || 'Unknown Institution',
        account_label:
          existingPa.account_name || `${existingPa.institution_name || 'Account'}${labelSuffix}`,
        account_last4: existingPa.account_number_last4,
        owner: detected.owner,
        tax_wrapper: classification.taxWrapper,
        plan_number: '',
        disambiguator,
        account_kind: classification.accountKind,
        account_subtype: classification.accountSubtype,
        rsu_balance_mode: classification.rsuBalanceMode,
        source_kind: existingPa.provider,
        include_in_net_worth: classification.includeInNetWorth,
        currency: existingPa.currency,
        is_active: true,
      });

      const updatedPa = await this.db.upsertWealthProviderAccount({
        connection_id: existingPa.connection_id,
        provider: existingPa.provider,
        external_account_id: existingPa.external_account_id,
        institution_name: existingPa.institution_name,
        account_name: existingPa.account_name,
        account_number_last4: existingPa.account_number_last4,
        account_type_raw: existingPa.account_type_raw,
        currency: existingPa.currency,
        canonical_account_id: createdAccount.id,
        sync_status: 'linked',
        raw_balance_cents: existingPa.raw_balance_cents,
        available_balance_cents: existingPa.available_balance_cents,
        balance_as_of: existingPa.balance_as_of,
        last_synced_at: existingPa.last_synced_at,
        metadata_json: {
          ...(existingPa.metadata_json ?? {}),
          user_detached: true,
        },
      });
      await this.maybeWriteInitialSnapshotForLinkedAccount(updatedPa, createdAccount);
      return { providerAccount: updatedPa, canonicalAccount: createdAccount };
    }

    // action === 'link_existing'
    const targetAccountId = opts.canonicalAccountId;
    if (
      typeof targetAccountId !== 'number' ||
      !Number.isSafeInteger(targetAccountId) ||
      targetAccountId <= 0
    ) {
      throw new WealthSyncError('canonicalAccountId must be a positive integer', 400);
    }

    const targetAccount = await this.db.getAccount(targetAccountId);
    if (!targetAccount) {
      throw new WealthSyncError('Target canonical account not found', 404);
    }
    if (!targetAccount.is_active) {
      throw new WealthSyncError('Cannot link to an inactive account', 400);
    }

    if (
      existingPa.canonical_account_id !== null &&
      existingPa.canonical_account_id !== targetAccount.id
    ) {
      if (!opts.confirmMerge) {
        throw new WealthSyncError(
          'Moving an already-linked provider account requires confirmMerge: true',
          400,
        );
      }
      await this.db.mergeCanonicalAccounts(existingPa.canonical_account_id, targetAccount.id);
      const updatedPa = await this.db.updateWealthProviderAccountLink(existingPa.id, {
        canonical_account_id: targetAccount.id,
        sync_status: 'linked',
      });
      const freshTarget = (await this.db.getAccount(targetAccount.id)) ?? targetAccount;
      if (!updatedPa) {
        throw new WealthSyncError('Provider account not found after merge', 500);
      }
      return { providerAccount: updatedPa, canonicalAccount: freshTarget };
    }

    const updatedPa = await this.db.updateWealthProviderAccountLink(existingPa.id, {
      canonical_account_id: targetAccount.id,
      sync_status: 'linked',
    });
    if (!updatedPa) {
      throw new WealthSyncError('Provider account not found', 404);
    }

    let effectiveTarget = targetAccount;
    if (targetAccount.balance_source_priority === 'manual_only') {
      const [existingSnaps, existingHoldings] = await Promise.all([
        this.db.listWealthBalanceSnapshots({ accountIds: [targetAccount.id] }),
        this.db.listWealthHoldings({ accountIds: [targetAccount.id] }),
      ]);
      if (existingSnaps.length === 0 && existingHoldings.length === 0) {
        const promotedPriority: SourcePriority =
          existingPa.provider === 'snaptrade' ? 'snaptrade_first' : 'simplefin_first';
        const promoted = await this.db.updateAccount(targetAccount.id, {
          balance_source_priority: promotedPriority,
          holdings_source_priority: promotedPriority,
          transactions_source_priority: promotedPriority,
        });
        if (promoted) {
          effectiveTarget = promoted;
        }
      }
    }

    await this.maybeWriteInitialSnapshotForLinkedAccount(updatedPa, effectiveTarget);
    return { providerAccount: updatedPa, canonicalAccount: effectiveTarget };
  }

  private async getLatestBalanceByAccount(accountIds: number[]): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (accountIds.length === 0) {
      return out;
    }
    const snapshots = await this.db.listWealthBalanceSnapshots({ accountIds });
    // listWealthBalanceSnapshots is ordered ASC by snapshot_date, so later entries overwrite earlier ones.
    for (const snap of snapshots) {
      out.set(snap.account_id, snap.balance_cents);
    }
    return out;
  }

  private async getHouseholdSettingsSafe(): Promise<HouseholdSettings | null> {
    try {
      return await this.db.getHouseholdSettings();
    } catch {
      return null;
    }
  }

  private extractOwnerKeywords(settings: HouseholdSettings | null): string[] {
    if (!settings) return [];
    const keywords: string[] = [];
    for (const role of ['user', 'spouse', 'joint'] as const) {
      const entry = settings.owners?.[role];
      if (!entry) continue;
      if (typeof entry.display_name === 'string' && entry.display_name.trim()) {
        keywords.push(entry.display_name.trim());
        for (const part of entry.display_name.trim().split(/\s+/)) {
          if (part.length >= 3) {
            keywords.push(part);
          }
        }
      }
      if (Array.isArray(entry.keywords)) {
        for (const kw of entry.keywords) {
          if (typeof kw === 'string' && kw.trim()) {
            keywords.push(kw.trim());
          }
        }
      }
    }
    return keywords;
  }

  private async resolveOrLinkProviderAccount(
    connection: WealthConnectionRecord,
    desc: RemoteAccountDescriptor,
    syncedAtIso: string,
  ): Promise<{
    providerAccount: WealthProviderAccountRecord;
    canonicalAccount: AccountRecord | null;
    isPendingReview: boolean;
  }> {
    const [connLinks, householdSettings] = await Promise.all([
      this.db.listWealthProviderAccounts({ connectionId: connection.id }),
      this.getHouseholdSettingsSafe(),
    ]);
    const ownerKeywords = this.extractOwnerKeywords(householdSettings);
    const { owner: detectedOwner, matchedFromText: ownerMatchedFromText } = inferSyncedAccountOwner(
      { accountName: desc.accountName, institutionName: desc.institutionName },
      connection.default_owner,
      householdSettings,
    );
    const existing = connLinks.find((pa) => pa.external_account_id === desc.externalAccountId);
    const orgDomain =
      typeof desc.metadataJson.org_domain === 'string' ? desc.metadataJson.org_domain : null;
    const normInst = normalizeInstitutionKey(desc.institutionName, { orgDomain, ownerKeywords });
    const remoteCurrency = desc.currency.toUpperCase();
    const expectedDisambiguator = `${connection.provider}:${desc.externalAccountId}`;

    if (existing) {
      const preservedUserDetached = existing.metadata_json?.user_detached === true;
      const preservedOwnerEdited = existing.metadata_json?.owner_user_edited === true;
      const preservedArchivedFrom = existing.metadata_json?.archived_from_account_id;
      const preservedClassificationEdited =
        existing.metadata_json?.classification_user_edited === true;
      const mergedMeta: Record<string, unknown> = {
        ...desc.metadataJson,
        ...(preservedUserDetached ? { user_detached: true } : {}),
        ...(preservedOwnerEdited ? { owner_user_edited: true } : {}),
        ...(preservedArchivedFrom !== undefined && preservedArchivedFrom !== null
          ? { archived_from_account_id: preservedArchivedFrom }
          : {}),
        ...(preservedClassificationEdited ? { classification_user_edited: true } : {}),
      };

      let updated = await this.db.upsertWealthProviderAccount({
        connection_id: connection.id,
        provider: connection.provider,
        external_account_id: desc.externalAccountId,
        institution_name: desc.institutionName,
        account_name: desc.accountName,
        account_number_last4: desc.accountNumberLast4,
        account_type_raw: desc.accountTypeRaw,
        currency: remoteCurrency,
        canonical_account_id: existing.canonical_account_id,
        sync_status: existing.sync_status,
        raw_balance_cents: desc.rawBalanceCents,
        available_balance_cents: desc.availableBalanceCents,
        balance_as_of: desc.balanceAsOfIso,
        last_synced_at: syncedAtIso,
        metadata_json: mergedMeta,
      });

      if (updated.sync_status !== 'linked' || updated.canonical_account_id === null) {
        return {
          providerAccount: updated,
          canonicalAccount: null,
          isPendingReview: updated.sync_status === 'pending_review',
        };
      }

      // Self-heal orphaned accounts from prior disconnect/reconnect and duplicate canonical accounts.
      if (!preservedUserDetached) {
        const currentCanonical = await this.db.getAccount(updated.canonical_account_id);
        if (currentCanonical) {
          const [allActive, allLinks] = await Promise.all([
            this.db.listAccounts({ activeOnly: true }),
            this.db.listWealthProviderAccounts(),
          ]);
          const linkedProviderCountByAcct = new Map<number, number>();
          for (const link of allLinks) {
            if (link.sync_status === 'linked' && link.canonical_account_id !== null) {
              linkedProviderCountByAcct.set(
                link.canonical_account_id,
                (linkedProviderCountByAcct.get(link.canonical_account_id) ?? 0) + 1,
              );
            }
          }

          // A. Merge any orphaned (0 active provider links) accounts from the same provider
          //    that match this account by exact disambiguator or (institution + last4 + currency).
          const orphanedDuplicates = allActive.filter((acc) => {
            if (acc.id === currentCanonical.id) return false;
            if ((linkedProviderCountByAcct.get(acc.id) ?? 0) > 0) return false;
            if (acc.source_kind !== connection.provider) return false;
            if ((acc.currency ?? 'USD').toUpperCase() !== remoteCurrency) return false;
            if (acc.disambiguator === expectedDisambiguator) return true;
            if (!normInst || !desc.accountNumberLast4) return false;
            return (
              normalizeInstitutionKey(acc.institution, { ownerKeywords }) === normInst &&
              getEffectiveAccountLast4(acc) === desc.accountNumberLast4
            );
          });
          for (const orphan of orphanedDuplicates) {
            await this.db.mergeCanonicalAccounts(orphan.id, currentCanonical.id);
          }

          // B. Merge this provider-owned canonical account into a strictly higher-ranked active
          //    canonical account matching (institution + last4 + compatible owner + currency).
          const activeCurrentLinkCount = linkedProviderCountByAcct.get(currentCanonical.id) ?? 0;
          if (
            normInst &&
            desc.accountNumberLast4 &&
            currentCanonical.source_kind === connection.provider &&
            activeCurrentLinkCount === 1
          ) {
            const orphanIdSet = new Set(orphanedDuplicates.map((o) => o.id));
            const dupTargets = allActive.filter((acc) => {
              if (acc.id === currentCanonical.id || orphanIdSet.has(acc.id)) return false;
              if (normalizeInstitutionKey(acc.institution, { ownerKeywords }) !== normInst) {
                return false;
              }
              if (getEffectiveAccountLast4(acc) !== desc.accountNumberLast4) return false;
              if ((acc.currency ?? 'USD').toUpperCase() !== remoteCurrency) return false;
              const ownerCompatible =
                acc.owner === detectedOwner || acc.owner === 'joint' || detectedOwner === 'joint';
              if (!ownerCompatible) return false;
              return (
                compareCanonicalAccountRank(acc, currentCanonical, linkedProviderCountByAcct) < 0
              );
            });
            dupTargets.sort((a, b) => compareCanonicalAccountRank(a, b, linkedProviderCountByAcct));

            const mergeTarget = dupTargets[0];
            if (mergeTarget) {
              await this.db.mergeCanonicalAccounts(currentCanonical.id, mergeTarget.id);
              const refreshedPa = await this.db.getWealthProviderAccount(updated.id);
              if (refreshedPa) {
                updated = refreshedPa;
              }
              const freshTarget = (await this.db.getAccount(mergeTarget.id)) ?? mergeTarget;
              return {
                providerAccount: updated,
                canonicalAccount: freshTarget,
                isPendingReview: false,
              };
            }
          }
        }
      }

      let canonical = await this.db.getAccount(updated.canonical_account_id);
      // Self-heal previously miscategorized equity-plan / RSU vesting accounts on re-sync
      // unless the user explicitly customized classification/mode.
      if (
        canonical &&
        !preservedClassificationEdited &&
        canonical.source_kind === connection.provider
      ) {
        const reclass = inferAccountClassificationWithRsu(
          desc.institutionName,
          desc.accountName,
          desc.accountTypeRaw,
          desc.rawBalanceCents,
          {
            availableBalanceCents: desc.availableBalanceCents,
            provider: connection.provider,
          },
        );
        const isGenericOrCustodianBrokerage =
          canonical.account_subtype === 'general' ||
          (canonical.account_subtype === 'brokerage' &&
            isEquityPlanCustodian(desc.institutionName));
        if (
          isGenericOrCustodianBrokerage &&
          (reclass.accountSubtype === 'equity_plan' || reclass.accountSubtype === 'rsu_vesting')
        ) {
          const healed = await this.db.updateAccount(canonical.id, {
            account_subtype: reclass.accountSubtype,
            rsu_balance_mode: reclass.rsuBalanceMode,
            include_in_net_worth:
              reclass.accountSubtype === 'rsu_vesting' ? false : canonical.include_in_net_worth,
          });
          if (healed) {
            canonical = healed;
          }
        }
      }

      // Auto-assign detected individual owner on existing provider-owned accounts that
      // still have connection.default_owner and have not been manually overridden.
      if (
        canonical &&
        ownerMatchedFromText &&
        !preservedOwnerEdited &&
        canonical.source_kind === connection.provider &&
        canonical.owner === connection.default_owner &&
        canonical.owner !== detectedOwner
      ) {
        try {
          const reassigned = await this.db.updateAccount(canonical.id, { owner: detectedOwner });
          if (reassigned) {
            canonical = reassigned;
          }
        } catch {
          // Preserve existing owner if updating would collide with an existing identity key.
        }
      }

      return {
        providerAccount: updated,
        canonicalAccount: canonical,
        isPendingReview: false,
      };
    }

    const [activeAccounts, allProviderLinks] = await Promise.all([
      this.db.listAccounts({ activeOnly: true }),
      this.db.listWealthProviderAccounts(),
    ]);
    const linkedProviderCountByAcct = new Map<number, number>();
    for (const link of allProviderLinks) {
      if (link.sync_status === 'linked' && link.canonical_account_id !== null) {
        linkedProviderCountByAcct.set(
          link.canonical_account_id,
          (linkedProviderCountByAcct.get(link.canonical_account_id) ?? 0) + 1,
        );
      }
    }

    const classification = inferAccountClassificationWithRsu(
      desc.institutionName,
      desc.accountName,
      desc.accountTypeRaw,
      desc.rawBalanceCents,
      {
        availableBalanceCents: desc.availableBalanceCents,
        provider: connection.provider,
      },
    );
    const signedRemoteBalance =
      desc.rawBalanceCents !== null
        ? normalizeSignedCents(desc.rawBalanceCents, classification.accountKind === 'liability')
        : null;

    // 0. Exact reconnect match: same provider external_account_id (disambiguator) + currency.
    //    Reuses the existing canonical account after disconnect/reconnect even when last4 is absent.
    const reconnectCandidates = activeAccounts.filter(
      (acc) =>
        acc.disambiguator === expectedDisambiguator &&
        (acc.currency ?? 'USD').toUpperCase() === remoteCurrency,
    );
    reconnectCandidates.sort((a, b) => {
      // Prefer orphaned (0 active links) accounts first, then lower id
      const aOrphan = (linkedProviderCountByAcct.get(a.id) ?? 0) === 0 ? 0 : 1;
      const bOrphan = (linkedProviderCountByAcct.get(b.id) ?? 0) === 0 ? 0 : 1;
      if (aOrphan !== bOrphan) return aOrphan - bOrphan;
      return a.id - b.id;
    });
    const reconnectMatch = reconnectCandidates[0];
    if (reconnectMatch) {
      const linked = await this.db.upsertWealthProviderAccount({
        connection_id: connection.id,
        provider: connection.provider,
        external_account_id: desc.externalAccountId,
        institution_name: desc.institutionName,
        account_name: desc.accountName,
        account_number_last4: desc.accountNumberLast4,
        account_type_raw: desc.accountTypeRaw,
        currency: remoteCurrency,
        canonical_account_id: reconnectMatch.id,
        sync_status: 'linked',
        raw_balance_cents: desc.rawBalanceCents,
        available_balance_cents: desc.availableBalanceCents,
        balance_as_of: desc.balanceAsOfIso,
        last_synced_at: syncedAtIso,
        metadata_json: desc.metadataJson,
      });
      return { providerAccount: linked, canonicalAccount: reconnectMatch, isPendingReview: false };
    }

    // 1. Exact auto-link: normalized institution + non-empty last4 + compatible owner + currency
    if (normInst && desc.accountNumberLast4) {
      const exactCandidates = activeAccounts.filter((acc) => {
        if (normalizeInstitutionKey(acc.institution, { ownerKeywords }) !== normInst) return false;
        if (getEffectiveAccountLast4(acc) !== desc.accountNumberLast4) return false;
        if ((acc.currency ?? 'USD').toUpperCase() !== remoteCurrency) return false;
        return acc.owner === detectedOwner || acc.owner === 'joint' || detectedOwner === 'joint';
      });

      exactCandidates.sort((a, b) => {
        const aExactOwner = a.owner === detectedOwner ? 0 : 1;
        const bExactOwner = b.owner === detectedOwner ? 0 : 1;
        if (aExactOwner !== bExactOwner) return aExactOwner - bExactOwner;
        return compareCanonicalAccountRank(a, b, linkedProviderCountByAcct);
      });

      const exactMatch = exactCandidates[0];
      if (exactMatch) {
        const linked = await this.db.upsertWealthProviderAccount({
          connection_id: connection.id,
          provider: connection.provider,
          external_account_id: desc.externalAccountId,
          institution_name: desc.institutionName,
          account_name: desc.accountName,
          account_number_last4: desc.accountNumberLast4,
          account_type_raw: desc.accountTypeRaw,
          currency: remoteCurrency,
          canonical_account_id: exactMatch.id,
          sync_status: 'linked',
          raw_balance_cents: desc.rawBalanceCents,
          available_balance_cents: desc.availableBalanceCents,
          balance_as_of: desc.balanceAsOfIso,
          last_synced_at: syncedAtIso,
          metadata_json: desc.metadataJson,
        });
        return { providerAccount: linked, canonicalAccount: exactMatch, isPendingReview: false };
      }
    }

    // 2. Fuzzy duplicate review: missing last4 on either side + same institution + same owner + balance within 1% / $100
    if (normInst && signedRemoteBalance !== null) {
      const sameInstOwner = activeAccounts.filter(
        (acc) =>
          (!desc.accountNumberLast4 || !acc.account_last4) &&
          normalizeInstitutionKey(acc.institution, { ownerKeywords }) === normInst &&
          acc.owner === detectedOwner &&
          (acc.currency ?? 'USD').toUpperCase() === remoteCurrency,
      );
      const latestBalances = await this.getLatestBalanceByAccount(sameInstOwner.map((a) => a.id));
      const fuzzyCandidateIds = sameInstOwner
        .filter((acc) => {
          const bal = latestBalances.get(acc.id);
          return bal !== undefined && isFuzzyBalanceMatch(bal, signedRemoteBalance);
        })
        .map((acc) => acc.id);

      if (fuzzyCandidateIds.length > 0) {
        const pending = await this.db.upsertWealthProviderAccount({
          connection_id: connection.id,
          provider: connection.provider,
          external_account_id: desc.externalAccountId,
          institution_name: desc.institutionName,
          account_name: desc.accountName,
          account_number_last4: desc.accountNumberLast4,
          account_type_raw: desc.accountTypeRaw,
          currency: remoteCurrency,
          canonical_account_id: null,
          sync_status: 'pending_review',
          raw_balance_cents: desc.rawBalanceCents,
          available_balance_cents: desc.availableBalanceCents,
          balance_as_of: desc.balanceAsOfIso,
          last_synced_at: syncedAtIso,
          metadata_json: {
            ...desc.metadataJson,
            match_reason: 'fuzzy_balance',
            candidate_account_ids: fuzzyCandidateIds,
          },
        });
        return { providerAccount: pending, canonicalAccount: null, isPendingReview: true };
      }
    }

    // 2.5. Respect user-archived accounts on reconnect or second-provider sync:
    //      auto-ignore matching feeds with archived_from_account_id so removed accounts
    //      are never recreated as zombies, while restoring the account re-links them cleanly.
    const allAccountsForArchiveCheck = await this.db.listAccounts({ activeOnly: false });
    const archivedMatch = allAccountsForArchiveCheck.find((acc) => {
      if (acc.is_active) return false;
      if (acc.assumptions_json?.archived_reason !== 'user') return false;
      if (
        acc.assumptions_json?.merged_into_account_id !== undefined &&
        acc.assumptions_json?.merged_into_account_id !== null
      ) {
        return false;
      }
      if ((acc.currency ?? 'USD').toUpperCase() !== remoteCurrency) return false;
      if ((acc.disambiguator ?? '') === expectedDisambiguator) return true;
      if (!normInst || !desc.accountNumberLast4) return false;
      const sameInstAndLast4 =
        normalizeInstitutionKey(acc.institution, { ownerKeywords }) === normInst &&
        getEffectiveAccountLast4(acc) === desc.accountNumberLast4;
      if (!sameInstAndLast4) return false;
      return acc.owner === detectedOwner || acc.owner === 'joint' || detectedOwner === 'joint';
    });
    if (archivedMatch) {
      const autoIgnored = await this.db.upsertWealthProviderAccount({
        connection_id: connection.id,
        provider: connection.provider,
        external_account_id: desc.externalAccountId,
        institution_name: desc.institutionName,
        account_name: desc.accountName,
        account_number_last4: desc.accountNumberLast4,
        account_type_raw: desc.accountTypeRaw,
        currency: remoteCurrency,
        canonical_account_id: null,
        sync_status: 'ignored',
        raw_balance_cents: desc.rawBalanceCents,
        available_balance_cents: desc.availableBalanceCents,
        balance_as_of: desc.balanceAsOfIso,
        last_synced_at: syncedAtIso,
        metadata_json: {
          ...desc.metadataJson,
          archived_from_account_id: archivedMatch.id,
        },
      });
      return { providerAccount: autoIgnored, canonicalAccount: null, isPendingReview: false };
    }

    // 3. Create new canonical account (avoid colliding with hidden inactive rows)
    const labelSuffix = desc.accountNumberLast4 ? ` (****${desc.accountNumberLast4})` : '';
    const newInst = desc.institutionName || 'Unknown Institution';
    const newInstLower = newInst.trim().toLowerCase();
    const collidesInactive = allAccountsForArchiveCheck.some(
      (acc) =>
        !acc.is_active &&
        acc.institution.trim().toLowerCase() === newInstLower &&
        acc.account_last4 === desc.accountNumberLast4 &&
        acc.owner === detectedOwner &&
        acc.plan_number === '' &&
        (acc.disambiguator ?? '') === expectedDisambiguator,
    );
    const createDisambiguator = collidesInactive
      ? `${expectedDisambiguator}:${randomUUID().slice(0, 8)}`
      : expectedDisambiguator;

    const canonicalAccount = await this.db.upsertAccount({
      institution: newInst,
      account_label: desc.accountName || `${desc.institutionName || 'Account'}${labelSuffix}`,
      account_last4: desc.accountNumberLast4,
      owner: detectedOwner,
      tax_wrapper: classification.taxWrapper,
      plan_number: '',
      disambiguator: createDisambiguator,
      account_kind: classification.accountKind,
      account_subtype: classification.accountSubtype,
      rsu_balance_mode: classification.rsuBalanceMode,
      source_kind: connection.provider,
      include_in_net_worth: classification.includeInNetWorth,
      currency: remoteCurrency,
      balance_source_priority: 'snaptrade_first',
      holdings_source_priority: 'snaptrade_first',
      transactions_source_priority: 'snaptrade_first',
      is_active: true,
    });

    const linked = await this.db.upsertWealthProviderAccount({
      connection_id: connection.id,
      provider: connection.provider,
      external_account_id: desc.externalAccountId,
      institution_name: desc.institutionName,
      account_name: desc.accountName,
      account_number_last4: desc.accountNumberLast4,
      account_type_raw: desc.accountTypeRaw,
      currency: remoteCurrency,
      canonical_account_id: canonicalAccount.id,
      sync_status: 'linked',
      raw_balance_cents: desc.rawBalanceCents,
      available_balance_cents: desc.availableBalanceCents,
      balance_as_of: desc.balanceAsOfIso,
      last_synced_at: syncedAtIso,
      metadata_json: desc.metadataJson,
    });

    return { providerAccount: linked, canonicalAccount, isPendingReview: false };
  }

  private async getWinningTransactionSources(
    accountIds: number[],
  ): Promise<Map<number, Set<string>>> {
    const out = new Map<number, Set<string>>();
    if (accountIds.length === 0) {
      return out;
    }
    const [accounts, connections, allLinks] = await Promise.all([
      this.db.listAccounts(),
      this.db.listWealthConnections(),
      this.db.listWealthProviderAccounts(),
    ]);
    const accountMap = new Map(accounts.map((a) => [a.id, a]));
    const activeConnIds = new Set(
      connections.filter((c) => c.status !== 'disabled').map((c) => c.id),
    );
    const providersByAccount = new Map<number, Set<WealthProvider>>();
    for (const link of allLinks) {
      if (
        link.sync_status === 'linked' &&
        link.canonical_account_id !== null &&
        activeConnIds.has(link.connection_id)
      ) {
        const set = providersByAccount.get(link.canonical_account_id) ?? new Set<WealthProvider>();
        set.add(link.provider);
        providersByAccount.set(link.canonical_account_id, set);
      }
    }

    for (const accountId of accountIds) {
      const allowed = new Set<string>(['manual']);
      const acc = accountMap.get(accountId);
      const linked = providersByAccount.get(accountId) ?? new Set<WealthProvider>();
      const priority = acc?.transactions_source_priority ?? 'snaptrade_first';
      if (priority === 'snaptrade_first') {
        if (linked.has('snaptrade')) allowed.add('snaptrade');
        else if (linked.has('simplefin')) allowed.add('simplefin');
      } else if (priority === 'simplefin_first') {
        if (linked.has('simplefin')) allowed.add('simplefin');
        else if (linked.has('snaptrade')) allowed.add('snaptrade');
      }
      out.set(accountId, allowed);
    }
    return out;
  }

  private async detectCrossAccountTransfers(minDate: string, maxDate: string): Promise<void> {
    const windowStart = shiftIsoDate(minDate, -TRANSFER_MATCH_WINDOW_DAYS);
    const windowEnd = shiftIsoDate(maxDate, TRANSFER_MATCH_WINDOW_DAYS);

    const allTxs: WealthTransactionRecord[] = [];
    let offset = 0;
    while (true) {
      const page = await this.db.listWealthTransactions({
        fromDate: windowStart,
        toDate: windowEnd,
        includeTransfers: true,
        includeTrades: false,
        limit: TX_PAGE_SIZE,
        offset,
      });
      allTxs.push(...page.transactions);
      offset += page.transactions.length;
      if (page.transactions.length < TX_PAGE_SIZE || offset >= page.totalCount) {
        break;
      }
    }

    const accountIds = Array.from(new Set(allTxs.map((tx) => tx.account_id)));
    const winningSources = await this.getWinningTransactionSources(accountIds);
    const candidates = allTxs.filter((tx) => {
      if (
        tx.amount_cents === 0 ||
        tx.user_edited ||
        tx.tx_type === 'trade' ||
        tx.duplicate_of_tx_id != null
      ) {
        return false;
      }
      const allowed = winningSources.get(tx.account_id);
      return allowed ? allowed.has(tx.provider) : true;
    });
    const byMagnitude = new Map<string, WealthTransactionRecord[]>();
    for (const tx of candidates) {
      const key = `${tx.currency.toUpperCase()}|${Math.abs(tx.amount_cents)}`;
      const bucket = byMagnitude.get(key);
      if (bucket) bucket.push(tx);
      else byMagnitude.set(key, [tx]);
    }

    const pairedIds = new Set<number>();
    const toMark: WealthTransactionRecord[] = [];

    for (const bucket of byMagnitude.values()) {
      const positives = bucket.filter((tx) => tx.amount_cents > 0);
      const negatives = bucket.filter((tx) => tx.amount_cents < 0);
      const pairs: { pos: WealthTransactionRecord; neg: WealthTransactionRecord; gap: number }[] =
        [];

      for (const pos of positives) {
        for (const neg of negatives) {
          if (pos.account_id === neg.account_id) continue;
          const gap = Math.abs(diffIsoDays(pos.posted_date, neg.posted_date));
          if (gap <= TRANSFER_MATCH_WINDOW_DAYS) {
            pairs.push({ pos, neg, gap });
          }
        }
      }

      pairs.sort((a, b) => {
        if (a.gap !== b.gap) return a.gap - b.gap;
        if (a.pos.id !== b.pos.id) return a.pos.id - b.pos.id;
        return a.neg.id - b.neg.id;
      });

      for (const pair of pairs) {
        if (pairedIds.has(pair.pos.id) || pairedIds.has(pair.neg.id)) continue;
        pairedIds.add(pair.pos.id);
        pairedIds.add(pair.neg.id);
        if (!pair.pos.is_transfer) toMark.push(pair.pos);
        if (!pair.neg.is_transfer) toMark.push(pair.neg);
      }
    }

    for (const tx of toMark) {
      await this.db.updateWealthTransaction(tx.id, {
        is_transfer: true,
        tx_type: 'transfer',
        user_edited: false,
      });
    }
  }

  private async ingestSimpleFinHoldings(
    canonicalAccount: AccountRecord,
    institutionName: string,
    holdings: SimpleFinHoldingPayload[],
    writeHoldingSnapshots: boolean,
    snapshotDate: string,
    capturedAtIso: string,
  ): Promise<number> {
    const existingHoldings = await this.db.listWealthHoldings({
      accountIds: [canonicalAccount.id],
      sources: ['simplefin'],
    });
    const existingByKey = new Map(existingHoldings.map((h) => [h.external_holding_key, h]));
    const keepKeys: string[] = [];

    for (const h of holdings) {
      keepKeys.push(h.id);
      const existing = existingByKey.get(h.id);
      const sharesNum = Number(h.shares);
      const sharesDec = Number.isFinite(sharesNum) && sharesNum > 0 ? new Decimal(h.shares) : ZERO;
      const marketPriceCents = sharesDec.gt(ZERO)
        ? roundCents(new Decimal(h.marketValueCents).div(sharesDec))
        : null;

      const normalized = normalizeSimpleFinCostBasis({
        institution: institutionName,
        shares: sharesNum,
        marketValueCents: h.marketValueCents,
        rawCostBasisCents: h.costBasisCents,
        existingMode: existing?.cost_basis_mode,
        existingManualTotalCents: existing?.cost_basis_total_cents,
      });

      const saved = await this.db.upsertWealthHolding({
        account_id: canonicalAccount.id,
        source: 'simplefin',
        external_holding_key: h.id,
        symbol: h.symbol,
        security_name: h.description || h.symbol,
        asset_type: 'equity',
        currency: h.currency,
        shares: h.shares,
        market_price_cents: marketPriceCents,
        market_value_cents: h.marketValueCents,
        raw_cost_basis_cents: h.costBasisCents,
        cost_basis_total_cents: normalized.costBasisTotalCents,
        cost_basis_per_share_cents: normalized.costBasisPerShareCents,
        // Persist 'auto' on new holdings so future auto-syncs fill basis once providers supply it.
        cost_basis_mode: existing ? existing.cost_basis_mode : 'auto',
        cost_basis_needs_review: normalized.needsReview,
        as_of: capturedAtIso,
      });

      if (writeHoldingSnapshots) {
        await this.db.upsertWealthHoldingSnapshot({
          account_id: canonicalAccount.id,
          snapshot_date: snapshotDate,
          holding_key: `simplefin:${h.id}`,
          symbol: saved.symbol,
          shares: saved.shares,
          market_value_cents: saved.market_value_cents,
          cost_basis_total_cents: saved.cost_basis_total_cents,
        });
      }
    }

    await this.db.deleteMissingProviderHoldings(canonicalAccount.id, 'simplefin', keepKeys);
    return holdings.length;
  }

  private async ingestSnapTradePositions(
    canonicalAccount: AccountRecord,
    positions: SnapTradePositionPayload[],
    writeHoldingSnapshots: boolean,
    snapshotDate: string,
    capturedAtIso: string,
  ): Promise<number> {
    const existingHoldings = await this.db.listWealthHoldings({
      accountIds: [canonicalAccount.id],
      sources: ['snaptrade'],
    });
    const existingByKey = new Map(existingHoldings.map((h) => [h.external_holding_key, h]));
    const keepKeys: string[] = [];

    for (const pos of positions) {
      keepKeys.push(pos.externalHoldingKey);
      const existing = existingByKey.get(pos.externalHoldingKey);
      const unitsDec = new Decimal(pos.units);
      const avgPerShare = pos.averagePurchasePriceCents;
      const isUnavailable = existing?.cost_basis_mode === 'unavailable';
      const costBasisPerShareCents = isUnavailable ? null : avgPerShare;
      const costBasisTotalCents = isUnavailable
        ? null
        : avgPerShare !== null && unitsDec.gt(ZERO)
          ? roundCents(new Decimal(avgPerShare).mul(unitsDec))
          : null;

      const saved = await this.db.upsertWealthHolding({
        account_id: canonicalAccount.id,
        source: 'snaptrade',
        external_holding_key: pos.externalHoldingKey,
        symbol: pos.symbol,
        security_name: pos.securityName || pos.symbol,
        asset_type: pos.assetType,
        currency: pos.currency,
        shares: pos.units,
        market_price_cents: pos.priceCents,
        market_value_cents: pos.marketValueCents,
        raw_cost_basis_cents: avgPerShare,
        cost_basis_total_cents: costBasisTotalCents,
        cost_basis_per_share_cents: costBasisPerShareCents,
        cost_basis_mode: isUnavailable
          ? 'unavailable'
          : existing
            ? existing.cost_basis_mode
            : 'auto',
        cost_basis_needs_review: false,
        as_of: capturedAtIso,
      });

      if (writeHoldingSnapshots) {
        await this.db.upsertWealthHoldingSnapshot({
          account_id: canonicalAccount.id,
          snapshot_date: snapshotDate,
          holding_key: `snaptrade:${pos.externalHoldingKey}`,
          symbol: saved.symbol,
          shares: saved.shares,
          market_value_cents: saved.market_value_cents,
          cost_basis_total_cents: saved.cost_basis_total_cents,
        });
      }
    }

    await this.db.deleteMissingProviderHoldings(canonicalAccount.id, 'snaptrade', keepKeys);
    return positions.length;
  }

  private async syncSimpleFinAccount(
    connection: WealthConnectionRecord,
    remote: SimpleFinAccountPayload,
    nowIso: string,
    acc: SyncAccumulator,
    opts?: { isBalancesOnlyFallback?: boolean },
  ): Promise<void> {
    const balanceAsOfIso = remote.balanceDateUnix
      ? new Date(remote.balanceDateUnix * 1000).toISOString()
      : nowIso;
    const desc: RemoteAccountDescriptor = {
      externalAccountId: remote.id,
      institutionName: remote.org.name || remote.org.domain || 'Unknown Institution',
      accountName: remote.name,
      accountNumberLast4: remote.accountNumberLast4,
      accountTypeRaw: remote.accountTypeRaw,
      currency: remote.currency,
      rawBalanceCents: remote.balanceCents,
      availableBalanceCents: remote.availableBalanceCents,
      balanceAsOfIso,
      snapshotDate: balanceAsOfIso.slice(0, 10),
      metadataJson: { org_domain: remote.org.domain, org_id: remote.org.id },
    };

    const { canonicalAccount, isPendingReview } = await this.resolveOrLinkProviderAccount(
      connection,
      desc,
      nowIso,
    );
    acc.accountsSynced += 1;
    if (isPendingReview) {
      acc.pendingReviewCount += 1;
      return;
    }
    if (!canonicalAccount) {
      return;
    }

    const activeProviders = await this.getActiveLinkedProviders(canonicalAccount.id);
    const isLiability = canonicalAccount.account_kind === 'liability';

    if (
      shouldProviderWrite(canonicalAccount.balance_source_priority, 'simplefin', activeProviders)
    ) {
      if (
        canonicalAccount.rsu_balance_mode === 'available_only' &&
        remote.availableBalanceCents === null
      ) {
        acc.warnings.push(
          `Account "${canonicalAccount.account_label}" uses Vested / Available Balance mode, but SimpleFIN omitted available-balance; displaying $0.`,
        );
      }
      await this.db.upsertWealthBalanceSnapshot({
        account_id: canonicalAccount.id,
        snapshot_date: desc.snapshotDate,
        balance_cents: normalizeSignedCents(remote.balanceCents, isLiability),
        available_balance_cents: remote.availableBalanceCents,
        source: 'simplefin',
        captured_at: nowIso,
      });
      acc.snapshotsWritten += 1;
    }

    const writeHoldingSnapshots = shouldProviderWrite(
      canonicalAccount.holdings_source_priority,
      'simplefin',
      activeProviders,
    );
    // SimpleFIN Bridge typically omits `holdings` during ?balances-only=1 fallback.
    // Preserve existing stored SimpleFIN holdings rather than deleting them when fallback returns [].
    if (!opts?.isBalancesOnlyFallback || remote.holdings.length > 0) {
      acc.holdingsSynced += await this.ingestSimpleFinHoldings(
        canonicalAccount,
        desc.institutionName,
        remote.holdings,
        writeHoldingSnapshots,
        desc.snapshotDate,
        nowIso,
      );
    }

    if (remote.transactions.length > 0) {
      const txInputs = remote.transactions.map((tx) => {
        trackTxDate(acc, tx.postedDate);
        const classified = classifySimpleFinTx(tx, canonicalAccount);
        return {
          account_id: canonicalAccount.id,
          provider: 'simplefin' as const,
          external_tx_id: tx.id,
          posted_date: tx.postedDate,
          transacted_at: tx.transactedAtUnix ? new Date(tx.transactedAtUnix * 1000) : null,
          amount_cents: tx.amountCents,
          currency: remote.currency,
          payee: tx.payee,
          description: tx.description || tx.memo,
          tx_type: classified.txType,
          is_pending: tx.pending,
          is_transfer: classified.isTransfer,
          raw_metadata_json: tx.extra,
        };
      });
      const savedTxs = await this.db.upsertWealthTransactions(txInputs);
      acc.transactionsSynced += savedTxs.length;
      if (this.onTransactionsUpserted && savedTxs.length > 0) {
        try {
          await this.onTransactionsUpserted(savedTxs);
        } catch {
          // Non-fatal: transaction categorization can be re-run independently.
        }
      }
    }
  }

  private async syncSimpleFinConnection(
    connection: WealthConnectionRecord,
    accessUrl: string,
    trigger: 'scheduled' | 'manual',
    nowDate: Date,
    acc: SyncAccumulator,
  ): Promise<void> {
    if (!this.simpleFinClient) {
      throw new WealthSyncError('SimpleFIN client is not configured', 503);
    }

    const todayUtc = nowDate.toISOString().slice(0, 10);
    await this.db.incrementWealthConnectionRequestCount(connection.id, todayUtc);

    const lookbackDays = connection.last_synced_at
      ? this.simplefinIncrementalLookbackDays
      : this.simplefinInitialLookbackDays;
    const startDateUnix = Math.floor((nowDate.getTime() - lookbackDays * MS_PER_DAY) / 1000);

    let payload: SimpleFinFetchResult;
    let isBalancesOnlyFallback = false;
    try {
      payload = await this.simpleFinClient.fetchAccounts(accessUrl, {
        startDateUnix,
        includePending: true,
      });
    } catch (err) {
      const isTimeoutErr =
        err instanceof SimpleFinTimeoutError ||
        (err instanceof SimpleFinUpstreamError && /timed out/i.test(err.message));
      if (!isTimeoutErr) {
        throw err;
      }

      const freshConn = await this.db.getWealthConnection(connection.id);
      const countAfterFirst =
        freshConn && freshConn.requests_today_date === todayUtc
          ? freshConn.requests_today_count
          : SIMPLEFIN_DAILY_REQUEST_LIMIT;

      if (countAfterFirst >= SIMPLEFIN_DAILY_REQUEST_LIMIT) {
        throw new SimpleFinTimeoutError(
          `SimpleFIN request timed out and daily quota (${SIMPLEFIN_DAILY_REQUEST_LIMIT}/day) is exhausted; try raising SIMPLEFIN_TIMEOUT_MS or lowering SIMPLEFIN_INITIAL_LOOKBACK_DAYS`,
        );
      }

      await this.db.incrementWealthConnectionRequestCount(connection.id, todayUtc);
      try {
        payload = await this.simpleFinClient.fetchAccounts(accessUrl, {
          balancesOnly: true,
        });
        isBalancesOnlyFallback = true;
        const timeoutSecs = Math.max(1, Math.round(this.simplefinTimeoutMs / 1000));
        acc.warnings.push(
          `Full SimpleFIN sync timed out after ${timeoutSecs}s; updated balances via balances-only fallback (transactions and omitted holdings unchanged).`,
        );
      } catch (fallbackErr) {
        const fbMsg = this.sanitize(
          fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          [accessUrl],
        );
        throw new SimpleFinTimeoutError(
          `SimpleFIN sync timed out and balances-only fallback failed (${fbMsg}); try increasing SIMPLEFIN_TIMEOUT_MS or lowering SIMPLEFIN_INITIAL_LOOKBACK_DAYS`,
        );
      }
    }

    for (const warning of payload.errors) {
      acc.warnings.push(this.sanitize(warning, [accessUrl]));
    }

    const nowIso = nowDate.toISOString();
    for (const remoteAccount of payload.accounts) {
      await this.syncSimpleFinAccount(connection, remoteAccount, nowIso, acc, {
        isBalancesOnlyFallback,
      });
    }
    void trigger;
  }

  private async syncSnapTradeAccount(
    connection: WealthConnectionRecord,
    userId: string | null,
    userSecret: string | null,
    remote: SnapTradeAccountPayload,
    startDate: string,
    endDate: string,
    nowIso: string,
    acc: SyncAccumulator,
  ): Promise<void> {
    if (!this.snapTradeClient) {
      throw new WealthSyncError('SnapTrade client is not configured', 503);
    }

    const balances = await this.snapTradeClient.getAccountBalances(userId, userSecret, remote.id);
    const picked = pickSnapTradeBalance(balances, remote.currency, remote.balanceCents);
    const snapshotDate = nowIso.slice(0, 10);

    const desc: RemoteAccountDescriptor = {
      externalAccountId: remote.id,
      institutionName: remote.institutionName || 'Unknown Brokerage',
      accountName: remote.name,
      accountNumberLast4: remote.accountNumberLast4,
      accountTypeRaw: remote.accountTypeRaw,
      currency: remote.currency,
      rawBalanceCents: picked.totalCents,
      availableBalanceCents: picked.availableCents,
      balanceAsOfIso: nowIso,
      snapshotDate,
      metadataJson: {
        brokerage_authorization: remote.brokerageAuthorizationId,
      },
    };

    const { canonicalAccount, isPendingReview } = await this.resolveOrLinkProviderAccount(
      connection,
      desc,
      nowIso,
    );
    acc.accountsSynced += 1;
    if (isPendingReview) {
      acc.pendingReviewCount += 1;
      return;
    }
    if (!canonicalAccount) {
      return;
    }

    const activeProviders = await this.getActiveLinkedProviders(canonicalAccount.id);
    const isLiability = canonicalAccount.account_kind === 'liability';

    if (
      picked.totalCents !== null &&
      shouldProviderWrite(canonicalAccount.balance_source_priority, 'snaptrade', activeProviders)
    ) {
      await this.db.upsertWealthBalanceSnapshot({
        account_id: canonicalAccount.id,
        snapshot_date: snapshotDate,
        balance_cents: normalizeSignedCents(picked.totalCents, isLiability),
        available_balance_cents: picked.availableCents,
        source: 'snaptrade',
        captured_at: nowIso,
      });
      acc.snapshotsWritten += 1;
    }

    const positions = await this.snapTradeClient.getAccountPositions(userId, userSecret, remote.id);
    const writeHoldingSnapshots = shouldProviderWrite(
      canonicalAccount.holdings_source_priority,
      'snaptrade',
      activeProviders,
    );
    acc.holdingsSynced += await this.ingestSnapTradePositions(
      canonicalAccount,
      positions,
      writeHoldingSnapshots,
      snapshotDate,
      nowIso,
    );

    const activities = await this.snapTradeClient.getAccountActivities(
      userId,
      userSecret,
      remote.id,
      { startDate, endDate },
    );
    if (activities.length > 0) {
      const txInputs = activities.map((activity) => {
        trackTxDate(acc, activity.postedDate);
        const classified = classifySnapTradeActivity(activity);
        return {
          account_id: canonicalAccount.id,
          provider: 'snaptrade' as const,
          external_tx_id: activity.id,
          posted_date: activity.postedDate,
          transacted_at: activity.tradeDate ? `${activity.tradeDate}T00:00:00Z` : null,
          amount_cents: activity.amountCents,
          currency: activity.currency,
          payee: activity.symbol,
          description: activity.description || `${activity.type} ${activity.symbol}`.trim(),
          tx_type: classified.txType,
          is_pending: false,
          is_transfer: classified.isTransfer,
          raw_metadata_json: activity.raw,
        };
      });
      const savedTxs = await this.db.upsertWealthTransactions(txInputs);
      acc.transactionsSynced += savedTxs.length;
      if (this.onTransactionsUpserted && savedTxs.length > 0) {
        try {
          await this.onTransactionsUpserted(savedTxs);
        } catch {
          // Non-fatal: transaction categorization can be re-run independently.
        }
      }
    }
  }

  private async syncSnapTradeConnection(
    connection: WealthConnectionRecord,
    decryptedSecret: string,
    nowDate: Date,
    acc: SyncAccumulator,
  ): Promise<void> {
    if (!this.snapTradeClient) {
      throw new WealthSyncError('SnapTrade client is not configured', 503);
    }
    const auth = this.resolveSnapTradeAuth(connection.external_user_id, decryptedSecret);

    const lookbackDays = connection.last_synced_at
      ? DEFAULT_INCREMENTAL_LOOKBACK_DAYS
      : DEFAULT_INITIAL_LOOKBACK_DAYS;
    const endDate = nowDate.toISOString().slice(0, 10);
    const startDate = shiftIsoDate(endDate, -lookbackDays);
    const nowIso = nowDate.toISOString();

    const accounts = await this.snapTradeClient.listAccounts(auth.userId, auth.userSecret);
    for (const remoteAccount of accounts) {
      await this.syncSnapTradeAccount(
        connection,
        auth.userId,
        auth.userSecret,
        remoteAccount,
        startDate,
        endDate,
        nowIso,
        acc,
      );
    }
  }

  private enforceSimpleFinQuotaAndCooldown(
    connection: WealthConnectionRecord,
    trigger: 'scheduled' | 'manual',
    nowDate: Date,
  ): void {
    const todayUtc = nowDate.toISOString().slice(0, 10);
    const effectiveCount =
      connection.requests_today_date === todayUtc ? connection.requests_today_count : 0;

    if (effectiveCount >= SIMPLEFIN_DAILY_REQUEST_LIMIT) {
      throw new WealthSyncError(
        `SimpleFIN daily request limit (${SIMPLEFIN_DAILY_REQUEST_LIMIT}/day) reached for connection ${connection.id}`,
        429,
      );
    }

    if (trigger === 'manual' && connection.last_synced_at) {
      const lastMs = Date.parse(connection.last_synced_at);
      if (Number.isFinite(lastMs) && nowDate.getTime() - lastMs < SIMPLEFIN_MANUAL_COOLDOWN_MS) {
        throw new WealthSyncError(
          'SimpleFIN manual sync cooldown active (wait 15 minutes between manual syncs)',
          429,
        );
      }
    }
  }

  /**
   * Sync a single configured connection (SimpleFIN or SnapTrade), serialized per connectionId.
   */
  async syncConnection(
    connectionId: number,
    trigger: 'scheduled' | 'manual' = 'manual',
  ): Promise<WealthSyncResult> {
    this.assertSyncEnabled();
    const key = this.requireEncryptionKey();

    return this.withConnectionLock(connectionId, async () => {
      const connWithCreds = await this.db.getWealthConnectionWithCredentials(connectionId);
      if (!connWithCreds) {
        throw new WealthSyncError('Wealth connection not found', 404);
      }
      if (connWithCreds.status === 'disabled') {
        throw new WealthSyncError('Wealth connection is disabled', 400);
      }

      const nowDate = this.now();
      if (connWithCreds.provider === 'simplefin') {
        this.enforceSimpleFinQuotaAndCooldown(connWithCreds, trigger, nowDate);
      }

      const decryptedSecret = this.decryptConnectionSecret(
        connWithCreds.provider,
        connWithCreds.id,
        connWithCreds.encrypted_credentials,
        key,
      );

      const run = await this.db.createWealthSyncRun({
        connection_id: connWithCreds.id,
        provider: connWithCreds.provider,
        trigger,
      });

      const acc: SyncAccumulator = {
        accountsSynced: 0,
        snapshotsWritten: 0,
        holdingsSynced: 0,
        transactionsSynced: 0,
        pendingReviewCount: 0,
        warnings: [],
        minTxDate: null,
        maxTxDate: null,
      };
      const result = buildEmptySyncResult();

      try {
        if (connWithCreds.provider === 'simplefin') {
          await this.syncSimpleFinConnection(connWithCreds, decryptedSecret, trigger, nowDate, acc);
        } else {
          await this.syncSnapTradeConnection(connWithCreds, decryptedSecret, nowDate, acc);
        }

        if (acc.minTxDate && acc.maxTxDate) {
          await reconcileAllAddonCardDuplicates(this.db);
          await this.detectCrossAccountTransfers(acc.minTxDate, acc.maxTxDate);
        }

        const runStatus = acc.warnings.length > 0 ? 'partial' : 'success';
        const statsJson = {
          accounts_synced: acc.accountsSynced,
          snapshots_written: acc.snapshotsWritten,
          holdings_synced: acc.holdingsSynced,
          transactions_synced: acc.transactionsSynced,
          pending_review_count: acc.pendingReviewCount,
          warnings_count: acc.warnings.length,
        };
        const finishedRun =
          (await this.db.finishWealthSyncRun(run.id, {
            status: runStatus,
            stats_json: statsJson,
            error_message: acc.warnings.length > 0 ? acc.warnings.join('; ').slice(0, 500) : null,
          })) ?? run;

        await this.db.updateWealthConnectionSyncState(connWithCreds.id, {
          status: 'active',
          last_synced_at: nowDate.toISOString(),
          last_error: acc.warnings.length > 0 ? acc.warnings.join('; ').slice(0, 500) : null,
        });

        result.runs.push(finishedRun);
        result.status = runStatus;
        result.accounts_synced = acc.accountsSynced;
        result.snapshots_written = acc.snapshotsWritten;
        result.holdings_synced = acc.holdingsSynced;
        result.transactions_synced = acc.transactionsSynced;
        result.pending_review_count = acc.pendingReviewCount;
        result.warnings = acc.warnings;
        return result;
      } catch (err) {
        const sanitizedError = this.sanitize(err instanceof Error ? err.message : String(err), [
          decryptedSecret,
        ]);
        const finishedRun =
          (await this.db.finishWealthSyncRun(run.id, {
            status: 'error',
            stats_json: {
              accounts_synced: acc.accountsSynced,
              snapshots_written: acc.snapshotsWritten,
              holdings_synced: acc.holdingsSynced,
              transactions_synced: acc.transactionsSynced,
              pending_review_count: acc.pendingReviewCount,
            },
            error_message: sanitizedError,
          })) ?? run;

        await this.db.updateWealthConnectionSyncState(connWithCreds.id, {
          status: 'error',
          last_error: sanitizedError,
        });

        result.runs.push(finishedRun);
        result.status = 'error';
        result.errors.push({
          connection_id: connWithCreds.id,
          provider: connWithCreds.provider,
          error: sanitizedError,
        });
        return result;
      }
    });
  }

  async syncAll(opts?: {
    connectionId?: number;
    trigger?: 'scheduled' | 'manual';
  }): Promise<WealthSyncResult> {
    const trigger = opts?.trigger ?? 'manual';
    if (opts?.connectionId !== undefined) {
      return this.syncConnection(opts.connectionId, trigger);
    }

    this.assertSyncEnabled();
    this.requireEncryptionKey();

    const connections = await this.db.listWealthConnections();
    const activeConnections = connections.filter((c) => c.status !== 'disabled');
    const aggregate = buildEmptySyncResult();
    let hadSuccess = false;

    for (const conn of activeConnections) {
      try {
        const res = await this.syncConnection(conn.id, trigger);
        aggregate.runs.push(...res.runs);
        aggregate.accounts_synced += res.accounts_synced;
        aggregate.snapshots_written += res.snapshots_written;
        aggregate.holdings_synced += res.holdings_synced;
        aggregate.transactions_synced += res.transactions_synced;
        aggregate.pending_review_count += res.pending_review_count;
        aggregate.warnings.push(...res.warnings);
        aggregate.errors.push(...res.errors);
        if (res.status === 'success' || res.status === 'partial') {
          hadSuccess = true;
        }
      } catch (err) {
        const msg = this.sanitize(err instanceof Error ? err.message : String(err));
        aggregate.errors.push({
          connection_id: conn.id,
          provider: conn.provider,
          error: msg,
        });
      }
    }

    mergeSyncResultStatus(aggregate, hadSuccess);
    return aggregate;
  }

  private pruneFinishedSyncJobs(): void {
    const finished = Array.from(this.syncJobs.values())
      .filter((job) => job.status !== 'running')
      .sort((a, b) => (a.finished_at ?? a.started_at).localeCompare(b.finished_at ?? b.started_at));
    const excess = finished.length - MAX_FINISHED_SYNC_JOBS;
    for (let i = 0; i < excess; i += 1) {
      const oldest = finished[i];
      if (oldest) {
        this.syncJobs.delete(oldest.job_id);
      }
    }
  }

  async startAsyncSync(opts?: { connectionId?: number }): Promise<WealthSyncAsyncAcceptedResponse> {
    this.assertSyncEnabled();
    this.requireEncryptionKey();

    const nowDate = this.now();
    const targetConnId = opts?.connectionId ?? null;

    if (targetConnId !== null) {
      const conn = await this.db.getWealthConnection(targetConnId);
      if (!conn) {
        throw new WealthSyncError('Wealth connection not found', 404);
      }
      if (conn.status === 'disabled') {
        throw new WealthSyncError('Wealth connection is disabled', 400);
      }
      if (conn.provider === 'simplefin') {
        this.enforceSimpleFinQuotaAndCooldown(conn, 'manual', nowDate);
      }
    } else {
      const connections = await this.db.listWealthConnections();
      const activeConnections = connections.filter((c) => c.status !== 'disabled');
      if (activeConnections.length > 0) {
        let firstRateLimitErr: WealthSyncError | null = null;
        let hasEligible = false;
        for (const conn of activeConnections) {
          if (conn.provider !== 'simplefin') {
            hasEligible = true;
            break;
          }
          try {
            this.enforceSimpleFinQuotaAndCooldown(conn, 'manual', nowDate);
            hasEligible = true;
            break;
          } catch (err) {
            if (!firstRateLimitErr && err instanceof WealthSyncError) {
              firstRateLimitErr = err;
            }
          }
        }
        if (!hasEligible && firstRateLimitErr) {
          throw firstRateLimitErr;
        }
      }
    }

    for (const existingJob of this.syncJobs.values()) {
      if (existingJob.status === 'running' && existingJob.connection_id === targetConnId) {
        return {
          job_id: existingJob.job_id,
          status: existingJob.status,
          connection_id: existingJob.connection_id,
          started_at: existingJob.started_at,
        };
      }
    }

    const jobId = randomUUID();
    const startedAt = nowDate.toISOString();
    const job: WealthSyncJobRecord = {
      job_id: jobId,
      connection_id: targetConnId,
      status: 'running',
      started_at: startedAt,
      finished_at: null,
      result: null,
      error: null,
    };
    this.syncJobs.set(jobId, job);

    void this.syncAll({
      connectionId: targetConnId ?? undefined,
      trigger: 'manual',
    })
      .then((result) => {
        job.status = result.status;
        job.result = result;
        job.error = result.errors.length > 0 ? result.errors.map((e) => e.error).join('; ') : null;
        job.finished_at = this.now().toISOString();
        this.pruneFinishedSyncJobs();
      })
      .catch((err: unknown) => {
        job.status = 'error';
        job.error = this.sanitize(err instanceof Error ? err.message : String(err));
        job.finished_at = this.now().toISOString();
        this.pruneFinishedSyncJobs();
      });

    return {
      job_id: job.job_id,
      status: job.status,
      connection_id: job.connection_id,
      started_at: job.started_at,
    };
  }

  getSyncJobStatus(jobId?: string | null): WealthSyncJobRecord | null {
    if (jobId) {
      const found = this.syncJobs.get(jobId);
      return found ? { ...found } : null;
    }
    const all = Array.from(this.syncJobs.values()).sort((a, b) =>
      b.started_at.localeCompare(a.started_at),
    );
    const latest = all[0];
    return latest ? { ...latest } : null;
  }

  getActiveSyncJobCount(): number {
    let count = 0;
    for (const job of this.syncJobs.values()) {
      if (job.status === 'running') {
        count += 1;
      }
    }
    return count;
  }

  private async runProviderLoop(
    provider: WealthProvider,
    intervalSeconds: number,
    signal: AbortSignal,
  ): Promise<void> {
    const safeIntervalMs = Math.max(60, intervalSeconds) * 1000;
    while (!signal.aborted) {
      try {
        const connections = await this.db.listWealthConnections({ provider });
        const nowMs = this.now().getTime();
        for (const conn of connections) {
          if (signal.aborted) break;
          if (conn.status === 'disabled') continue;
          const lastMs = conn.last_synced_at ? Date.parse(conn.last_synced_at) : null;
          if (lastMs !== null && Number.isFinite(lastMs) && nowMs - lastMs < safeIntervalMs) {
            continue;
          }
          try {
            await this.syncConnection(conn.id, 'scheduled');
          } catch (err) {
            if (signal.aborted) break;
            const msg = this.sanitize(err instanceof Error ? err.message : String(err));
            console.warn(`Background ${provider} sync error (conn ${conn.id}): ${msg}`);
          }
        }
      } catch (err) {
        if (signal.aborted) break;
        const msg = this.sanitize(err instanceof Error ? err.message : String(err));
        console.warn(`Background ${provider} loop error: ${msg}`);
      }

      if (signal.aborted) break;
      await abortableSleep(safeIntervalMs, signal);
    }
  }

  async runBackgroundLoop(signal: AbortSignal): Promise<void> {
    if (!this.wealthSyncEnabled || !this.encryptionKeyRaw) {
      return;
    }
    await Promise.all([
      this.runProviderLoop('simplefin', this.simplefinSyncIntervalSeconds, signal),
      this.runProviderLoop('snaptrade', this.snaptradeSyncIntervalSeconds, signal),
    ]);
  }
}

export type { WealthSyncRunRecord };
