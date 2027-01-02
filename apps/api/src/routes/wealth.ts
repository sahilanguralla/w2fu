import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { Router } from 'express';
import type {
  AccountKind,
  AccountRecord,
  AccountSubtype,
  AppConfig,
  CostBasisMode,
  OwnerRole,
  RsuBalanceMode,
  SourcePriority,
  TaxWrapper,
  WealthBucketScope,
  WealthConnectionRecord,
  WealthConnectionsResponse,
  WealthExpenseMode,
  WealthHoldingRecord,
  WealthOwnerScope,
  WealthPeriod,
  WealthProviderAccountWithAccount,
  WealthTxType,
} from '@w2fu/shared';
import type { UpsertWealthBalanceSnapshotInput, UpdateWealthHoldingInput } from '../types/db.js';
import { applyPostAccountUpdateEffects, resolveLockstepPriority } from '../account-management.js';
import { DEFAULT_SIMPLEFIN_ALLOWED_HOSTS } from '../config.js';
import { parseEncryptionKey, SecretCryptoError } from '../crypto-secrets.js';
import { Decimal, ZERO, roundCents } from '../decimal.js';
import { reconcileAddonCardDuplicates } from '../wealth/addon-card-dedup.js';
import { SimpleFinUpstreamError, SimpleFinValidationError } from '../wealth/simplefin-client.js';
import { SnapTradeConfigError, SnapTradeUpstreamError } from '../wealth/snaptrade-client.js';
import {
  normalizeSimpleFinCostBasis,
  SIMPLEFIN_DAILY_REQUEST_LIMIT,
  WealthSyncError,
} from '../wealth/wealth-sync-service.js';
import {
  type AppContext,
  parseDecimalStr,
  parseOptionalDate,
  parsePosInt,
  parseTaxYearParam,
  parseUuid,
  readJsonBody,
  sanitizeLogMessage,
  sendJson,
  wrapAsync,
} from './context.js';

const MAX_HISTORY_BODY_BYTES = 256 * 1024;
const MAX_HISTORY_POINTS = 1500;
const MAX_TX_LIMIT = 500;
const DEFAULT_TX_LIMIT = 50;
const MAX_LABEL_LEN = 120;
const MAX_ACCOUNT_LABEL_LEN = 160;
const MAX_SETUP_TOKEN_LEN = 4096;
const MAX_REDIRECT_URL_LEN = 500;
const MAX_TAG_LEN = 100;
const MAX_SEARCH_LEN = 200;
const MAX_SECURITY_NAME_LEN = 200;
const MAX_SYMBOL_LEN = 32;

const CURRENCY_RE = /^[A-Z]{3}$/;
const SECRET_PARAM_RE = /(userSecret|consumerKey|signature)=[^&\s]+/gi;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const ALLOWED_OWNERS = new Set<OwnerRole>(['user', 'spouse', 'joint']);
const ALLOWED_OWNER_SCOPES = new Set<WealthOwnerScope>(['overall', 'user', 'spouse', 'joint']);
const ALLOWED_WEALTH_SCOPES = new Set<WealthBucketScope>(['total', 'accessible', 'retirement']);
const ALLOWED_EXPENSE_MODES = new Set<WealthExpenseMode>(['off', 'history', 'custom']);
const ALLOWED_PERIODS = new Set<WealthPeriod>(['1D', '1W', '1M', '1Y']);
const ALLOWED_HOLDINGS_SORTS = new Set<string>(['value', 'period', 'gain']);
const ALLOWED_WRAPPERS = new Set<TaxWrapper>([
  'taxable',
  'hsa',
  'tax_deferred_401k_ira',
  'roth',
  '529',
  'credit_card',
  'real_estate',
  'loan_mortgage',
  'other_asset',
  'other_liability',
]);
const ALLOWED_ACCOUNT_KINDS = new Set<AccountKind>(['asset', 'liability']);
const ALLOWED_ACCOUNT_SUBTYPES = new Set<AccountSubtype>([
  'checking',
  'savings',
  'money_market',
  'brokerage',
  'equity_plan',
  'rsu_vesting',
  'retirement',
  'hsa',
  '529',
  'credit_card',
  'mortgage',
  'loan',
  'real_estate',
  'general',
]);
const ALLOWED_RSU_BALANCE_MODES = new Set<RsuBalanceMode>([
  'full_balance',
  'available_only',
  'exclude_unvested',
]);
const ALLOWED_SOURCE_PRIORITIES = new Set<SourcePriority>([
  'snaptrade_first',
  'simplefin_first',
  'manual_only',
]);
const ALLOWED_COST_BASIS_MODES = new Set<CostBasisMode>([
  'auto',
  'per_share',
  'total',
  'manual',
  'unavailable',
]);
const ALLOWED_MANUAL_COST_BASIS_MODES = new Set<CostBasisMode>(['manual', 'unavailable']);
const ALLOWED_ASSET_TYPES = new Set<string>([
  'equity',
  'etf',
  'mutual_fund',
  'cash',
  'crypto',
  'fixed_income',
  'option',
  'real_estate',
  'other',
]);
const ALLOWED_TX_TYPES = new Set<WealthTxType>([
  'income',
  'expense',
  'dividend',
  'interest',
  'trade',
  'tax',
  'transfer',
  'other',
]);
const ALLOWED_LINK_ACTIONS = new Set<'link_existing' | 'create_new' | 'ignore'>([
  'link_existing',
  'create_new',
  'ignore',
]);

const SYNCED_HOLDING_IMMUTABLE_KEYS = [
  'account_id',
  'source',
  'external_holding_key',
  'symbol',
  'security_name',
  'asset_type',
  'currency',
  'shares',
  'market_price_cents',
  'market_value_cents',
  'as_of',
] as const;

function sanitizeWealthError(message: string, config: AppConfig): string {
  const withoutParams = String(message).replace(SECRET_PARAM_RE, '$1=[REDACTED]');
  return sanitizeLogMessage(withoutParams, config);
}

function handleWealthError(err: unknown, res: Response, config: AppConfig): boolean {
  if (err instanceof WealthSyncError) {
    sendJson(res, { error: sanitizeWealthError(err.message, config) }, err.statusCode);
    return true;
  }
  if (err instanceof SimpleFinValidationError) {
    sendJson(res, { error: sanitizeWealthError(err.message, config) }, 400);
    return true;
  }
  if (err instanceof SimpleFinUpstreamError) {
    sendJson(res, { error: sanitizeWealthError(err.message, config) }, 502);
    return true;
  }
  if (err instanceof SnapTradeConfigError) {
    sendJson(res, { error: sanitizeWealthError(err.message, config) }, 503);
    return true;
  }
  if (err instanceof SnapTradeUpstreamError) {
    const status = err.statusCode === 429 ? 429 : 502;
    sendJson(res, { error: sanitizeWealthError(err.message, config) }, status);
    return true;
  }
  if (err instanceof SecretCryptoError) {
    sendJson(res, { error: sanitizeWealthError(err.message, config) }, 503);
    return true;
  }
  return false;
}

function isSafeInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isSafeInteger(val);
}

function isEncryptionKeyConfigured(config: AppConfig): boolean {
  if (!config.wealthEncryptionKey) {
    return false;
  }
  try {
    parseEncryptionKey(config.wealthEncryptionKey);
    return true;
  } catch {
    return false;
  }
}

function stripConnectionCredentials(conn: WealthConnectionRecord): WealthConnectionRecord {
  const copy = { ...(conn as WealthConnectionRecord & { encrypted_credentials?: unknown }) };
  delete copy.encrypted_credentials;
  if (copy.provider === 'simplefin') {
    copy.daily_request_limit = SIMPLEFIN_DAILY_REQUEST_LIMIT;
  }
  return copy;
}

function getSingleQueryString(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} must be a single string query parameter`);
  }
  return raw;
}

function parseBoolQuery(raw: unknown, defaultVal: boolean, fieldName: string): boolean {
  const str = getSingleQueryString(raw, fieldName);
  if (str === undefined || str.trim() === '') return defaultVal;
  const lowered = str.trim().toLowerCase();
  if (lowered === '1' || lowered === 'true') return true;
  if (lowered === '0' || lowered === 'false') return false;
  throw new Error(`${fieldName} must be a boolean (0/1/true/false)`);
}

function parseEnum<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<T>,
  fieldName: string,
  opts?: { lowercase?: boolean; uppercase?: boolean; message?: string },
): T {
  const errMsg = opts?.message ?? `Invalid ${fieldName}`;
  if (typeof raw !== 'string') {
    throw new Error(errMsg);
  }
  let normalized = raw.trim();
  if (opts?.lowercase) {
    normalized = normalized.toLowerCase();
  } else if (opts?.uppercase) {
    normalized = normalized.toUpperCase();
  }
  if (!allowed.has(normalized as T)) {
    throw new Error(errMsg);
  }
  return normalized as T;
}

function parseOwnerScopeQuery(raw: unknown): WealthOwnerScope {
  const str = getSingleQueryString(raw, 'owner');
  if (str === undefined || str.trim() === '') return 'overall';
  return parseEnum(str, ALLOWED_OWNER_SCOPES, 'owner', {
    lowercase: true,
    message: 'Invalid owner scope',
  });
}

function parseWealthScopeQuery(raw: unknown): WealthBucketScope {
  const str = getSingleQueryString(raw, 'wealth_scope');
  if (str === undefined || str.trim() === '') return 'total';
  return parseEnum(str, ALLOWED_WEALTH_SCOPES, 'wealth_scope', {
    lowercase: true,
    message: 'wealth_scope must be total, accessible, or retirement',
  });
}

function parsePeriodQuery(raw: unknown): WealthPeriod {
  const str = getSingleQueryString(raw, 'period');
  if (str === undefined || str.trim() === '') return '1M';
  return parseEnum(str, ALLOWED_PERIODS, 'period', {
    uppercase: true,
    message: 'period must be 1D, 1W, 1M, or 1Y',
  });
}

function parseOptionalAccountIdQuery(raw: unknown): number | null {
  const str = getSingleQueryString(raw, 'account_id');
  if (str === undefined || str.trim() === '') return null;
  const parsed = parsePosInt(str.trim());
  if (parsed === null) {
    throw new Error('Invalid account_id');
  }
  return parsed;
}

function parseCurrency(raw: unknown, fallback = 'USD'): string {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') {
    throw new Error('currency must be a 3-letter ISO code');
  }
  const normalized = raw.trim().toUpperCase();
  if (!CURRENCY_RE.test(normalized)) {
    throw new Error('currency must be a 3-letter ISO code');
  }
  return normalized;
}

function parseBoundedText(
  raw: unknown,
  fieldName: string,
  maxLen: number,
  opts?: { required?: boolean; trimBeforeControlCheck?: boolean },
): string {
  if (raw === undefined || raw === null) {
    if (opts?.required) throw new Error(`${fieldName} is required`);
    return '';
  }
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} must be a string`);
  }
  const trimmed = raw.trim();
  if (CONTROL_CHAR_RE.test(opts?.trimBeforeControlCheck ? trimmed : raw)) {
    throw new Error(`${fieldName} contains invalid control characters`);
  }
  if (opts?.required && !trimmed) {
    throw new Error(`${fieldName} is required`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(`${fieldName} must be at most ${maxLen} characters`);
  }
  return trimmed;
}

function inferDefaultKind(wrapper: TaxWrapper): AccountKind {
  if (wrapper === 'credit_card' || wrapper === 'loan_mortgage' || wrapper === 'other_liability') {
    return 'liability';
  }
  return 'asset';
}

function inferDefaultSubtype(wrapper: TaxWrapper): AccountSubtype {
  switch (wrapper) {
    case 'credit_card':
      return 'credit_card';
    case 'hsa':
      return 'hsa';
    case '529':
      return '529';
    case 'tax_deferred_401k_ira':
    case 'roth':
      return 'retirement';
    case 'real_estate':
      return 'real_estate';
    case 'loan_mortgage':
      return 'loan';
    default:
      return 'general';
  }
}

function normalizeSignedCents(cents: number, kind: AccountKind | undefined): number {
  if (kind === 'liability' && cents > 0) {
    return -cents;
  }
  return cents === 0 ? 0 : cents;
}

function todayUtcIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function validateCustomRedirectUrl(raw: unknown, appOrigin: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) {
    throw new Error('custom_redirect must be a valid URL string');
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_REDIRECT_URL_LEN) {
    throw new Error(`custom_redirect must be at most ${MAX_REDIRECT_URL_LEN} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('custom_redirect is not a valid URL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('custom_redirect must not contain credentials');
  }
  if (parsed.protocol === 'https:') {
    return parsed.toString();
  }
  if (parsed.protocol === 'http:') {
    try {
      const originUrl = new URL(appOrigin);
      if (originUrl.protocol === 'http:' && originUrl.origin === parsed.origin) {
        return parsed.toString();
      }
    } catch {
      // fall through to error
    }
  }
  throw new Error('custom_redirect must use HTTPS');
}

function parseNonNegDecimalString(
  raw: unknown,
  fieldName: string,
): {
  str: string;
  dec: InstanceType<typeof Decimal>;
} {
  const dec = parseDecimalStr(raw);
  if (dec === null || !dec.isFinite() || dec.lt(ZERO)) {
    throw new Error(`${fieldName} must be a non-negative finite number`);
  }
  return { str: dec.toFixed(), dec };
}

function computeBasisFields(opts: {
  sharesDec: InstanceType<typeof Decimal>;
  totalCents: number | null;
  perShareCents: number | null;
}): { totalCents: number | null; perShareCents: number | null } {
  let { totalCents, perShareCents } = opts;
  if (totalCents !== null && perShareCents === null && opts.sharesDec.gt(ZERO)) {
    perShareCents = roundCents(new Decimal(totalCents).div(opts.sharesDec));
  } else if (perShareCents !== null && totalCents === null && opts.sharesDec.gt(ZERO)) {
    totalCents = roundCents(new Decimal(perShareCents).mul(opts.sharesDec));
  }
  return { totalCents, perShareCents };
}

function buildSyncedHoldingBasisUpdate(
  existing: WealthHoldingRecord,
  account: AccountRecord | null,
  payload: Record<string, unknown>,
): UpdateWealthHoldingInput {
  let mode: CostBasisMode;
  if ('cost_basis_mode' in payload && payload.cost_basis_mode !== undefined) {
    mode = parseEnum(payload.cost_basis_mode, ALLOWED_COST_BASIS_MODES, 'cost_basis_mode');
  } else if ('cost_basis_total_cents' in payload || 'cost_basis_per_share_cents' in payload) {
    mode = 'manual';
  } else {
    throw new Error('cost_basis_mode or manual cost basis is required');
  }

  const sharesDec = parseDecimalStr(existing.shares) ?? ZERO;

  if (mode === 'unavailable') {
    return {
      cost_basis_mode: 'unavailable',
      cost_basis_total_cents: null,
      cost_basis_per_share_cents: null,
      cost_basis_needs_review: false,
    };
  }

  if (mode === 'manual') {
    const rawTotal = payload.cost_basis_total_cents;
    const rawPerShare = payload.cost_basis_per_share_cents;
    let totalCents: number | null = null;
    let perShareCents: number | null = null;

    if (rawTotal !== undefined && rawTotal !== null) {
      if (!isSafeInt(rawTotal) || rawTotal < 0) {
        throw new Error('cost_basis_total_cents must be a non-negative integer');
      }
      totalCents = rawTotal;
    }
    if (rawPerShare !== undefined && rawPerShare !== null) {
      if (!isSafeInt(rawPerShare) || rawPerShare < 0) {
        throw new Error('cost_basis_per_share_cents must be a non-negative integer');
      }
      perShareCents = rawPerShare;
    }
    if (totalCents === null && perShareCents === null) {
      throw new Error(
        'manual cost_basis_mode requires cost_basis_total_cents or cost_basis_per_share_cents',
      );
    }

    const computed = computeBasisFields({ sharesDec, totalCents, perShareCents });
    return {
      cost_basis_mode: 'manual',
      cost_basis_total_cents: computed.totalCents,
      cost_basis_per_share_cents: computed.perShareCents,
      cost_basis_needs_review: false,
    };
  }

  if (mode === 'per_share' || mode === 'total') {
    if (existing.raw_cost_basis_cents === null) {
      return {
        cost_basis_mode: mode,
        cost_basis_total_cents: null,
        cost_basis_per_share_cents: null,
        cost_basis_needs_review: false,
      };
    }
    const raw = Math.trunc(existing.raw_cost_basis_cents);
    const computed = computeBasisFields({
      sharesDec,
      totalCents: mode === 'total' ? raw : null,
      perShareCents: mode === 'per_share' ? raw : null,
    });
    return {
      cost_basis_mode: mode,
      cost_basis_total_cents: computed.totalCents,
      cost_basis_per_share_cents: computed.perShareCents,
      cost_basis_needs_review: false,
    };
  }

  // mode === 'auto'
  if (existing.source === 'snaptrade') {
    if (existing.raw_cost_basis_cents === null) {
      return {
        cost_basis_mode: 'auto',
        cost_basis_total_cents: null,
        cost_basis_per_share_cents: null,
        cost_basis_needs_review: false,
      };
    }
    const perShare = Math.trunc(existing.raw_cost_basis_cents);
    const computed = computeBasisFields({ sharesDec, totalCents: null, perShareCents: perShare });
    return {
      cost_basis_mode: 'auto',
      cost_basis_total_cents: computed.totalCents,
      cost_basis_per_share_cents: computed.perShareCents,
      cost_basis_needs_review: false,
    };
  }

  const normalized = normalizeSimpleFinCostBasis({
    institution: account?.institution ?? '',
    shares: Number(existing.shares),
    marketValueCents: existing.market_value_cents,
    rawCostBasisCents: existing.raw_cost_basis_cents,
  });
  return {
    cost_basis_mode: 'auto',
    cost_basis_total_cents: normalized.costBasisTotalCents,
    cost_basis_per_share_cents: normalized.costBasisPerShareCents,
    cost_basis_needs_review: normalized.needsReview,
  };
}

export function createWealthRouter(ctx: AppContext): Router {
  const router = Router();

  // 1. GET /api/wealth/overview
  router.get(
    '/api/wealth/overview',
    wrapAsync(async (req, res) => {
      let owner: WealthOwnerScope;
      let includeHalfJoint: boolean;
      let period: WealthPeriod;
      let wealthScope: WealthBucketScope;
      let deductCardsFromAccessible: boolean;
      let includeRsu: boolean;
      let includeTax: boolean;
      let taxYear: number | undefined;
      let accountId: number | null;
      try {
        owner = parseOwnerScopeQuery(req.query.owner);
        includeHalfJoint = parseBoolQuery(
          req.query.include_half_joint,
          false,
          'include_half_joint',
        );
        period = parsePeriodQuery(req.query.period);
        wealthScope = parseWealthScopeQuery(req.query.wealth_scope);
        deductCardsFromAccessible = parseBoolQuery(
          req.query.deduct_cards_from_accessible,
          true,
          'deduct_cards_from_accessible',
        );
        includeRsu = parseBoolQuery(req.query.include_rsu, false, 'include_rsu');
        includeTax = parseBoolQuery(req.query.include_tax, false, 'include_tax');
        accountId = parseOptionalAccountIdQuery(req.query.account_id);
        const taxYearStr = getSingleQueryString(req.query.tax_year, 'tax_year');
        if (taxYearStr !== undefined && taxYearStr.trim() !== '') {
          const parsedYear = parseTaxYearParam(taxYearStr.trim());
          if (parsedYear === null) {
            throw new Error('Invalid tax_year');
          }
          taxYear = parsedYear;
        }
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid overview query parameters' },
          400,
        );
        return;
      }

      if (accountId !== null) {
        const acct = await ctx.db.getAccount(accountId);
        if (!acct) {
          sendJson(res, { error: 'Account not found' }, 404);
          return;
        }
      }

      try {
        const overview = await ctx.wealthAnalyticsService.getOverview({
          owner,
          includeHalfJoint,
          period,
          wealthScope,
          deductCardsFromAccessible,
          includeRsu,
          includeTax,
          taxYear,
          accountId,
        });
        sendJson(res, overview);
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 2. GET /api/wealth/holdings
  router.get(
    '/api/wealth/holdings',
    wrapAsync(async (req, res) => {
      let owner: WealthOwnerScope;
      let includeHalfJoint: boolean;
      let period: WealthPeriod;
      let wealthScope: WealthBucketScope;
      let deductCardsFromAccessible: boolean;
      let accountId: number | null;
      let sort: string;
      try {
        owner = parseOwnerScopeQuery(req.query.owner);
        includeHalfJoint = parseBoolQuery(
          req.query.include_half_joint,
          false,
          'include_half_joint',
        );
        period = parsePeriodQuery(req.query.period);
        wealthScope = parseWealthScopeQuery(req.query.wealth_scope);
        deductCardsFromAccessible = parseBoolQuery(
          req.query.deduct_cards_from_accessible,
          true,
          'deduct_cards_from_accessible',
        );
        accountId = parseOptionalAccountIdQuery(req.query.account_id);
        const sortRaw = getSingleQueryString(req.query.sort, 'sort');
        sort = sortRaw && sortRaw.trim() ? sortRaw.trim().toLowerCase() : 'value';
        if (!ALLOWED_HOLDINGS_SORTS.has(sort)) {
          throw new Error('sort must be value, period, or gain');
        }
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid holdings query parameters' },
          400,
        );
        return;
      }

      if (accountId !== null) {
        const acct = await ctx.db.getAccount(accountId);
        if (!acct) {
          sendJson(res, { error: 'Account not found' }, 404);
          return;
        }
      }

      try {
        const holdings = await ctx.wealthAnalyticsService.getHoldings({
          owner,
          includeHalfJoint,
          period,
          wealthScope,
          deductCardsFromAccessible,
          accountId,
          sort,
        });
        sendJson(res, holdings);
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 3. POST /api/wealth/holdings/manual
  router.post(
    '/api/wealth/holdings/manual',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      if (!isSafeInt(payload.account_id) || payload.account_id <= 0) {
        sendJson(res, { error: 'account_id must be a positive integer' }, 400);
        return;
      }

      const account = await ctx.db.getAccount(payload.account_id);
      if (!account) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }

      let symbol: string;
      let securityName: string;
      let assetType: string;
      let currency: string;
      let sharesStr: string;
      let sharesDec: InstanceType<typeof Decimal>;
      let marketValueCents: number;
      let marketPriceCents: number | null = null;
      let costBasisTotalCents: number | null = null;
      let costBasisPerShareCents: number | null = null;
      let asOf: string;

      try {
        symbol = parseBoundedText(payload.symbol, 'symbol', MAX_SYMBOL_LEN).toUpperCase();
        securityName = parseBoundedText(
          payload.security_name,
          'security_name',
          MAX_SECURITY_NAME_LEN,
        );
        if (!symbol && !securityName) {
          throw new Error('Either symbol or security_name is required');
        }
        if (!securityName) {
          securityName = symbol;
        }

        const rawAssetType =
          payload.asset_type !== undefined && payload.asset_type !== null
            ? parseEnum(payload.asset_type, ALLOWED_ASSET_TYPES, 'asset_type', { lowercase: true })
            : 'equity';
        assetType = rawAssetType;

        currency = parseCurrency(payload.currency, account.currency ?? 'USD');

        const parsedShares = parseNonNegDecimalString(payload.shares, 'shares');
        sharesStr = parsedShares.str;
        sharesDec = parsedShares.dec;

        const hasMarketPrice =
          payload.market_price_cents !== undefined && payload.market_price_cents !== null;
        if (hasMarketPrice) {
          if (!isSafeInt(payload.market_price_cents) || payload.market_price_cents < 0) {
            throw new Error('market_price_cents must be a non-negative integer');
          }
          marketPriceCents = payload.market_price_cents;
        }

        if (payload.market_value_cents !== undefined && payload.market_value_cents !== null) {
          if (!isSafeInt(payload.market_value_cents) || payload.market_value_cents < 0) {
            throw new Error('market_value_cents must be a non-negative integer');
          }
          marketValueCents = payload.market_value_cents;
          if (marketPriceCents === null && sharesDec.gt(ZERO)) {
            marketPriceCents = roundCents(new Decimal(marketValueCents).div(sharesDec));
          }
        } else if (marketPriceCents !== null) {
          marketValueCents = roundCents(sharesDec.mul(marketPriceCents));
        } else {
          throw new Error('market_value_cents or market_price_cents is required');
        }

        if (
          payload.cost_basis_total_cents !== undefined &&
          payload.cost_basis_total_cents !== null
        ) {
          if (!isSafeInt(payload.cost_basis_total_cents) || payload.cost_basis_total_cents < 0) {
            throw new Error('cost_basis_total_cents must be a non-negative integer');
          }
          costBasisTotalCents = payload.cost_basis_total_cents;
        }
        if (
          payload.cost_basis_per_share_cents !== undefined &&
          payload.cost_basis_per_share_cents !== null
        ) {
          if (
            !isSafeInt(payload.cost_basis_per_share_cents) ||
            payload.cost_basis_per_share_cents < 0
          ) {
            throw new Error('cost_basis_per_share_cents must be a non-negative integer');
          }
          costBasisPerShareCents = payload.cost_basis_per_share_cents;
        }

        const computedBasis = computeBasisFields({
          sharesDec,
          totalCents: costBasisTotalCents,
          perShareCents: costBasisPerShareCents,
        });
        costBasisTotalCents = computedBasis.totalCents;
        costBasisPerShareCents = computedBasis.perShareCents;

        asOf = parseOptionalDate(payload.as_of) ?? todayUtcIso();
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid manual holding payload' },
          400,
        );
        return;
      }

      const hasBasis = costBasisTotalCents !== null || costBasisPerShareCents !== null;
      const holding = await ctx.db.upsertWealthHolding({
        account_id: account.id,
        source: 'manual',
        external_holding_key: `manual:${randomUUID()}`,
        symbol,
        security_name: securityName,
        asset_type: assetType,
        currency,
        shares: sharesStr,
        market_price_cents: marketPriceCents,
        market_value_cents: marketValueCents,
        raw_cost_basis_cents: costBasisTotalCents,
        cost_basis_total_cents: costBasisTotalCents,
        cost_basis_per_share_cents: costBasisPerShareCents,
        cost_basis_mode: hasBasis ? 'manual' : 'unavailable',
        cost_basis_needs_review: false,
        as_of: asOf,
      });
      sendJson(res, { holding });
    }),
  );

  // 4. POST /api/wealth/holdings/:holding_id/update
  router.post(
    '/api/wealth/holdings/:holding_id/update',
    wrapAsync(async (req, res) => {
      const holdingId = parsePosInt(req.params.holding_id);
      if (holdingId === null) {
        sendJson(res, { error: 'Invalid holding ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const existing = await ctx.db.getWealthHolding(holdingId);
      if (!existing) {
        sendJson(res, { error: 'Holding not found' }, 404);
        return;
      }

      let updateData: UpdateWealthHoldingInput;
      try {
        if (existing.source !== 'manual') {
          for (const key of SYNCED_HOLDING_IMMUTABLE_KEYS) {
            if (key in payload) {
              throw new Error(
                'Cannot modify synced holding market fields; only cost basis can be overridden',
              );
            }
          }
          const account = await ctx.db.getAccount(existing.account_id);
          updateData = buildSyncedHoldingBasisUpdate(existing, account, payload);
        } else {
          updateData = {};
          if ('symbol' in payload) {
            updateData.symbol = parseBoundedText(
              payload.symbol,
              'symbol',
              MAX_SYMBOL_LEN,
            ).toUpperCase();
          }
          if ('security_name' in payload) {
            updateData.security_name = parseBoundedText(
              payload.security_name,
              'security_name',
              MAX_SECURITY_NAME_LEN,
              { required: true },
            );
          }
          if ('asset_type' in payload) {
            updateData.asset_type = parseEnum(
              payload.asset_type,
              ALLOWED_ASSET_TYPES,
              'asset_type',
              { lowercase: true },
            );
          }
          if ('currency' in payload) {
            updateData.currency = parseCurrency(payload.currency);
          }

          let nextSharesDec = parseDecimalStr(existing.shares) ?? ZERO;
          const sharesChanged = 'shares' in payload;
          if (sharesChanged) {
            const parsedShares = parseNonNegDecimalString(payload.shares, 'shares');
            updateData.shares = parsedShares.str;
            nextSharesDec = parsedShares.dec;
          }

          let nextValueCents = existing.market_value_cents;
          if ('market_value_cents' in payload) {
            if (!isSafeInt(payload.market_value_cents) || payload.market_value_cents < 0) {
              throw new Error('market_value_cents must be a non-negative integer');
            }
            updateData.market_value_cents = payload.market_value_cents;
            nextValueCents = payload.market_value_cents;
          }

          if ('market_price_cents' in payload) {
            if (
              payload.market_price_cents !== null &&
              (!isSafeInt(payload.market_price_cents) || payload.market_price_cents < 0)
            ) {
              throw new Error('market_price_cents must be a non-negative integer or null');
            }
            updateData.market_price_cents = payload.market_price_cents;
          } else if ((sharesChanged || 'market_value_cents' in payload) && nextSharesDec.gt(ZERO)) {
            updateData.market_price_cents = roundCents(
              new Decimal(nextValueCents).div(nextSharesDec),
            );
          }

          if ('as_of' in payload) {
            updateData.as_of = parseOptionalDate(payload.as_of);
          }

          let explicitMode: CostBasisMode | undefined;
          if ('cost_basis_mode' in payload) {
            explicitMode = parseEnum(
              payload.cost_basis_mode,
              ALLOWED_MANUAL_COST_BASIS_MODES,
              'cost_basis_mode',
              { message: 'Manual holdings only support cost_basis_mode manual or unavailable' },
            );
          }

          const hasBasisTotal = 'cost_basis_total_cents' in payload;
          const hasBasisPerShare = 'cost_basis_per_share_cents' in payload;
          let inputTotalCents: number | null = null;
          let inputPerShareCents: number | null = null;

          if (hasBasisTotal) {
            if (
              payload.cost_basis_total_cents !== null &&
              (!isSafeInt(payload.cost_basis_total_cents) || payload.cost_basis_total_cents < 0)
            ) {
              throw new Error('cost_basis_total_cents must be a non-negative integer or null');
            }
            inputTotalCents = payload.cost_basis_total_cents;
          }
          if (hasBasisPerShare) {
            if (
              payload.cost_basis_per_share_cents !== null &&
              (!isSafeInt(payload.cost_basis_per_share_cents) ||
                payload.cost_basis_per_share_cents < 0)
            ) {
              throw new Error('cost_basis_per_share_cents must be a non-negative integer or null');
            }
            inputPerShareCents = payload.cost_basis_per_share_cents;
          }

          if (explicitMode === 'unavailable') {
            if (inputTotalCents !== null || inputPerShareCents !== null) {
              throw new Error(
                'cost_basis_total_cents and cost_basis_per_share_cents must be null when cost_basis_mode is unavailable',
              );
            }
            updateData.cost_basis_mode = 'unavailable';
            updateData.cost_basis_total_cents = null;
            updateData.cost_basis_per_share_cents = null;
            updateData.raw_cost_basis_cents = null;
            updateData.cost_basis_needs_review = false;
          } else if (explicitMode === 'manual') {
            let totalCents =
              hasBasisTotal || hasBasisPerShare ? inputTotalCents : existing.cost_basis_total_cents;
            let perShareCents =
              hasBasisTotal || hasBasisPerShare
                ? inputPerShareCents
                : existing.cost_basis_per_share_cents;
            if (totalCents === null && perShareCents === null) {
              throw new Error(
                'manual cost_basis_mode requires cost_basis_total_cents or cost_basis_per_share_cents',
              );
            }
            if (sharesChanged && !hasBasisPerShare && totalCents !== null) {
              perShareCents = null;
            } else if (sharesChanged && !hasBasisTotal && perShareCents !== null) {
              totalCents = null;
            }
            const computed = computeBasisFields({
              sharesDec: nextSharesDec,
              totalCents,
              perShareCents,
            });
            updateData.cost_basis_mode = 'manual';
            updateData.cost_basis_total_cents = computed.totalCents;
            updateData.cost_basis_per_share_cents = computed.perShareCents;
            updateData.raw_cost_basis_cents = computed.totalCents;
            updateData.cost_basis_needs_review = false;
          } else if (hasBasisTotal || hasBasisPerShare) {
            const computed = computeBasisFields({
              sharesDec: nextSharesDec,
              totalCents: inputTotalCents,
              perShareCents: inputPerShareCents,
            });
            const hasBasis = computed.totalCents !== null || computed.perShareCents !== null;
            updateData.cost_basis_mode = hasBasis ? 'manual' : 'unavailable';
            updateData.cost_basis_total_cents = computed.totalCents;
            updateData.cost_basis_per_share_cents = computed.perShareCents;
            updateData.raw_cost_basis_cents = computed.totalCents;
            updateData.cost_basis_needs_review = false;
          } else if (sharesChanged && existing.cost_basis_total_cents !== null) {
            updateData.cost_basis_per_share_cents = nextSharesDec.gt(ZERO)
              ? roundCents(new Decimal(existing.cost_basis_total_cents).div(nextSharesDec))
              : null;
          } else if (sharesChanged && existing.cost_basis_per_share_cents !== null) {
            updateData.cost_basis_total_cents = nextSharesDec.gt(ZERO)
              ? roundCents(new Decimal(existing.cost_basis_per_share_cents).mul(nextSharesDec))
              : null;
          }
        }
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid holding update payload' },
          400,
        );
        return;
      }

      const updated = await ctx.db.updateWealthHolding(holdingId, updateData);
      if (!updated) {
        sendJson(res, { error: 'Holding not found' }, 404);
        return;
      }
      sendJson(res, { holding: updated });
    }),
  );

  // 5. POST /api/wealth/holdings/:holding_id/delete
  router.post(
    '/api/wealth/holdings/:holding_id/delete',
    wrapAsync(async (req, res) => {
      const holdingId = parsePosInt(req.params.holding_id);
      if (holdingId === null) {
        sendJson(res, { error: 'Invalid holding ID' }, 400);
        return;
      }
      const existing = await ctx.db.getWealthHolding(holdingId);
      if (!existing) {
        sendJson(res, { error: 'Holding not found' }, 404);
        return;
      }
      if (existing.source !== 'manual') {
        sendJson(res, { error: 'Only manual holdings can be deleted' }, 400);
        return;
      }
      const deleted = await ctx.db.deleteManualWealthHolding(holdingId);
      if (!deleted) {
        sendJson(res, { error: 'Only manual holdings can be deleted' }, 400);
        return;
      }
      sendJson(res, { status: 'ok', deleted: true });
    }),
  );

  // 6. GET /api/wealth/transactions
  router.get(
    '/api/wealth/transactions',
    wrapAsync(async (req, res) => {
      let owner: WealthOwnerScope;
      let includeHalfJoint: boolean;
      let period: WealthPeriod;
      let accountId: number | null;
      let q: string | undefined;
      let includeTransfers: boolean;
      let includeTrades: boolean;
      let limit: number;
      let offset: number;
      try {
        owner = parseOwnerScopeQuery(req.query.owner);
        includeHalfJoint = parseBoolQuery(
          req.query.include_half_joint,
          false,
          'include_half_joint',
        );
        period = parsePeriodQuery(req.query.period);
        accountId = parseOptionalAccountIdQuery(req.query.account_id);
        const qRaw = getSingleQueryString(req.query.q, 'q');
        if (qRaw !== undefined) {
          if (CONTROL_CHAR_RE.test(qRaw) || qRaw.length > MAX_SEARCH_LEN) {
            throw new Error(`q must be at most ${MAX_SEARCH_LEN} characters`);
          }
          q = qRaw.trim();
        }
        includeTransfers = parseBoolQuery(req.query.include_transfers, true, 'include_transfers');
        includeTrades = parseBoolQuery(req.query.include_trades, true, 'include_trades');

        const limitRaw = getSingleQueryString(req.query.limit, 'limit');
        if (limitRaw !== undefined && limitRaw.trim() !== '') {
          const parsed = parsePosInt(limitRaw.trim());
          if (parsed === null || parsed > MAX_TX_LIMIT) {
            throw new Error(`limit must be an integer between 1 and ${MAX_TX_LIMIT}`);
          }
          limit = parsed;
        } else {
          limit = DEFAULT_TX_LIMIT;
        }

        const offsetRaw = getSingleQueryString(req.query.offset, 'offset');
        if (offsetRaw !== undefined && offsetRaw.trim() !== '') {
          if (!/^\d+$/.test(offsetRaw.trim())) {
            throw new Error('offset must be a non-negative integer');
          }
          const parsed = Number(offsetRaw.trim());
          if (!Number.isSafeInteger(parsed) || parsed < 0) {
            throw new Error('offset must be a non-negative integer');
          }
          offset = parsed;
        } else {
          offset = 0;
        }
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid transactions query parameters' },
          400,
        );
        return;
      }

      if (accountId !== null) {
        const acct = await ctx.db.getAccount(accountId);
        if (!acct) {
          sendJson(res, { error: 'Account not found' }, 404);
          return;
        }
      }

      try {
        const result = await ctx.wealthAnalyticsService.getTransactions({
          owner,
          includeHalfJoint,
          period,
          accountId,
          q,
          includeTransfers,
          includeTrades,
          limit,
          offset,
        });
        sendJson(res, result);
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 7. POST /api/wealth/transactions/:tx_id/update
  router.post(
    '/api/wealth/transactions/:tx_id/update',
    wrapAsync(async (req, res) => {
      const txId = parsePosInt(req.params.tx_id);
      if (txId === null) {
        sendJson(res, { error: 'Invalid transaction ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const existing = await ctx.db.getWealthTransaction(txId);
      if (!existing) {
        sendJson(res, { error: 'Transaction not found' }, 404);
        return;
      }

      let isTransfer: boolean | undefined;
      let tag: string | undefined;
      let txType: WealthTxType | undefined;
      let ignoreAddonDuplicate: boolean | undefined;

      try {
        if ('is_transfer' in payload) {
          if (typeof payload.is_transfer !== 'boolean') {
            throw new Error('is_transfer must be a boolean');
          }
          isTransfer = payload.is_transfer;
        }
        if ('tag' in payload) {
          tag = parseBoundedText(payload.tag, 'tag', MAX_TAG_LEN);
        }
        if ('tx_type' in payload) {
          txType = parseEnum(payload.tx_type, ALLOWED_TX_TYPES, 'tx_type');
        }
        if ('ignore_addon_duplicate' in payload) {
          if (typeof payload.ignore_addon_duplicate !== 'boolean')
            throw new Error('ignore_addon_duplicate must be a boolean');
          ignoreAddonDuplicate = payload.ignore_addon_duplicate;
        }
        if (
          isTransfer === undefined &&
          tag === undefined &&
          txType === undefined &&
          ignoreAddonDuplicate === undefined
        ) {
          throw new Error('At least one transaction change must be provided');
        }
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid transaction update' },
          400,
        );
        return;
      }

      const updated = await ctx.db.updateWealthTransaction(txId, {
        is_transfer: isTransfer,
        tag,
        tx_type: txType,
        user_edited: true,
        ignore_addon_duplicate: ignoreAddonDuplicate,
      });
      if (!updated) {
        sendJson(res, { error: 'Transaction not found' }, 404);
        return;
      }
      if (ignoreAddonDuplicate === true)
        await reconcileAddonCardDuplicates(ctx.db, existing.account_id);
      sendJson(res, { transaction: updated });
    }),
  );

  // 8. POST /api/wealth/accounts/manual
  router.post(
    '/api/wealth/accounts/manual',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      let institution: string;
      let accountLabel: string;
      let accountLast4: string;
      let owner: OwnerRole;
      let taxWrapper: TaxWrapper;
      let accountKind: AccountKind;
      let accountSubtype: AccountSubtype;
      let rsuBalanceMode: RsuBalanceMode;
      let currency: string;
      let includeInNetWorth: boolean;
      let initialBalanceCents: number | null = null;
      let balanceDate: string | null = null;
      let balancePriority: SourcePriority = 'manual_only';
      let holdingsPriority: SourcePriority = 'manual_only';
      let transactionsPriority: SourcePriority = 'manual_only';

      try {
        institution = parseBoundedText(payload.institution, 'institution', MAX_LABEL_LEN, {
          required: true,
        });
        accountLabel = parseBoundedText(
          payload.account_label,
          'account_label',
          MAX_ACCOUNT_LABEL_LEN,
          { required: true },
        );
        accountLast4 = parseBoundedText(payload.account_last4, 'account_last4', 12);

        owner =
          payload.owner !== undefined && payload.owner !== null
            ? parseEnum(payload.owner, ALLOWED_OWNERS, 'owner', {
                message: 'owner must be user, spouse, or joint',
              })
            : 'joint';

        taxWrapper =
          payload.tax_wrapper !== undefined && payload.tax_wrapper !== null
            ? parseEnum(payload.tax_wrapper, ALLOWED_WRAPPERS, 'tax_wrapper')
            : 'other_asset';

        accountKind =
          payload.account_kind !== undefined && payload.account_kind !== null
            ? parseEnum(payload.account_kind, ALLOWED_ACCOUNT_KINDS, 'account_kind', {
                message: 'account_kind must be asset or liability',
              })
            : inferDefaultKind(taxWrapper);

        accountSubtype =
          payload.account_subtype !== undefined && payload.account_subtype !== null
            ? parseEnum(payload.account_subtype, ALLOWED_ACCOUNT_SUBTYPES, 'account_subtype')
            : inferDefaultSubtype(taxWrapper);

        rsuBalanceMode =
          payload.rsu_balance_mode !== undefined && payload.rsu_balance_mode !== null
            ? parseEnum(payload.rsu_balance_mode, ALLOWED_RSU_BALANCE_MODES, 'rsu_balance_mode')
            : accountSubtype === 'rsu_vesting'
              ? 'exclude_unvested'
              : 'full_balance';

        currency = parseCurrency(payload.currency, 'USD');

        if (payload.include_in_net_worth !== undefined) {
          if (typeof payload.include_in_net_worth !== 'boolean') {
            throw new Error('include_in_net_worth must be a boolean');
          }
          includeInNetWorth = payload.include_in_net_worth;
        } else {
          includeInNetWorth = true;
        }

        for (const [field, setter] of [
          [
            'balance_source_priority',
            (v: SourcePriority) => {
              balancePriority = v;
            },
          ],
          [
            'holdings_source_priority',
            (v: SourcePriority) => {
              holdingsPriority = v;
            },
          ],
          [
            'transactions_source_priority',
            (v: SourcePriority) => {
              transactionsPriority = v;
            },
          ],
        ] as const) {
          if (payload[field] !== undefined && payload[field] !== null) {
            setter(parseEnum(payload[field], ALLOWED_SOURCE_PRIORITIES, field));
          }
        }

        const rawBal =
          'initial_balance_cents' in payload
            ? payload.initial_balance_cents
            : payload.balance_cents;
        if (rawBal !== undefined && rawBal !== null) {
          if (!isSafeInt(rawBal)) {
            throw new Error('balance_cents must be an integer');
          }
          initialBalanceCents = normalizeSignedCents(rawBal, accountKind);
        }

        const rawDate =
          'balance_date' in payload
            ? payload.balance_date
            : 'snapshot_date' in payload
              ? payload.snapshot_date
              : payload.date;
        balanceDate =
          parseOptionalDate(rawDate) ?? (initialBalanceCents !== null ? todayUtcIso() : null);
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid manual account payload' },
          400,
        );
        return;
      }

      const account = await ctx.db.upsertAccount({
        institution,
        account_label: accountLabel,
        account_last4: accountLast4,
        owner,
        tax_wrapper: taxWrapper,
        plan_number: '',
        disambiguator: `manual:${randomUUID()}`,
        account_kind: accountKind,
        account_subtype: accountSubtype,
        rsu_balance_mode: rsuBalanceMode,
        source_kind: 'manual',
        include_in_net_worth: includeInNetWorth,
        currency,
        balance_source_priority: balancePriority,
        holdings_source_priority: holdingsPriority,
        transactions_source_priority: transactionsPriority,
        is_active: true,
      });

      let snapshot = null;
      if (initialBalanceCents !== null && balanceDate !== null) {
        snapshot = await ctx.db.upsertWealthBalanceSnapshot({
          account_id: account.id,
          snapshot_date: balanceDate,
          balance_cents: initialBalanceCents,
          available_balance_cents: null,
          source: 'manual',
        });
      }

      sendJson(res, { account, snapshot });
    }),
  );

  // 9. POST /api/wealth/accounts/:account_id/balance
  router.post(
    '/api/wealth/accounts/:account_id/balance',
    wrapAsync(async (req, res) => {
      const accountId = parsePosInt(req.params.account_id);
      if (accountId === null) {
        sendJson(res, { error: 'Invalid account ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const account = await ctx.db.getAccount(accountId);
      if (!account) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }

      let balanceCents: number;
      let availableBalanceCents: number | null = null;
      let snapshotDate: string;
      try {
        if (!isSafeInt(payload.balance_cents)) {
          throw new Error('balance_cents must be an integer');
        }
        balanceCents = normalizeSignedCents(payload.balance_cents, account.account_kind);

        if (
          payload.available_balance_cents !== undefined &&
          payload.available_balance_cents !== null
        ) {
          if (!isSafeInt(payload.available_balance_cents)) {
            throw new Error('available_balance_cents must be an integer or null');
          }
          availableBalanceCents = payload.available_balance_cents;
        }

        const rawDate = 'snapshot_date' in payload ? payload.snapshot_date : payload.date;
        snapshotDate = parseOptionalDate(rawDate) ?? todayUtcIso();
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid balance valuation payload' },
          400,
        );
        return;
      }

      const snapshot = await ctx.db.upsertWealthBalanceSnapshot({
        account_id: account.id,
        snapshot_date: snapshotDate,
        balance_cents: balanceCents,
        available_balance_cents: availableBalanceCents,
        source: 'manual',
      });
      sendJson(res, { snapshot });
    }),
  );

  // 10. POST /api/wealth/accounts/:account_id/history (256 KiB JSON cap, <= 1,500 points)
  router.post(
    '/api/wealth/accounts/:account_id/history',
    wrapAsync(async (req, res) => {
      const accountId = parsePosInt(req.params.account_id);
      if (accountId === null) {
        sendJson(res, { error: 'Invalid account ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res, { maxBytes: MAX_HISTORY_BODY_BYTES });
      if (payload === null) return;

      const account = await ctx.db.getAccount(accountId);
      if (!account) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }

      const rawPoints = payload.points;
      if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
        sendJson(res, { error: 'points must be a non-empty array' }, 400);
        return;
      }
      if (rawPoints.length > MAX_HISTORY_POINTS) {
        sendJson(res, { error: `Maximum ${MAX_HISTORY_POINTS} history points per request` }, 400);
        return;
      }

      const dedupedByDate = new Map<string, UpsertWealthBalanceSnapshotInput>();
      try {
        for (let i = 0; i < rawPoints.length; i += 1) {
          const item = rawPoints[i];
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error(`points[${i}] must be an object`);
          }
          const rec = item as Record<string, unknown>;
          const dt = parseOptionalDate(rec.date);
          if (!dt) {
            throw new Error(`points[${i}].date must be a valid YYYY-MM-DD date`);
          }
          if (!isSafeInt(rec.balance_cents)) {
            throw new Error(`points[${i}].balance_cents must be an integer`);
          }
          let avail: number | null = null;
          if (rec.available_balance_cents !== undefined && rec.available_balance_cents !== null) {
            if (!isSafeInt(rec.available_balance_cents)) {
              throw new Error(`points[${i}].available_balance_cents must be an integer or null`);
            }
            avail = rec.available_balance_cents;
          }
          dedupedByDate.set(dt, {
            account_id: account.id,
            snapshot_date: dt,
            balance_cents: normalizeSignedCents(rec.balance_cents, account.account_kind),
            available_balance_cents: avail,
            source: 'manual',
          });
        }
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid history backfill payload' },
          400,
        );
        return;
      }

      const snapshots = await ctx.db.batchUpsertWealthBalanceSnapshots(
        Array.from(dedupedByDate.values()),
      );
      sendJson(res, { imported_count: snapshots.length, snapshots });
    }),
  );

  // 11. POST /api/wealth/accounts/:account_id/wealth-settings
  router.post(
    '/api/wealth/accounts/:account_id/wealth-settings',
    wrapAsync(async (req, res) => {
      const accountId = parsePosInt(req.params.account_id);
      if (accountId === null) {
        sendJson(res, { error: 'Invalid account ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const existing = await ctx.db.getAccount(accountId);
      if (!existing) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }

      let owner: OwnerRole | null = null;
      let accountKind: AccountKind | null = null;
      let accountSubtype: AccountSubtype | null = null;
      let rsuBalanceMode: RsuBalanceMode | null = null;
      let includeInNetWorth: boolean | null = null;
      let lockstepPriority: SourcePriority | null = null;
      let parentAccountId: number | null | undefined;

      try {
        if ('parent_account_id' in payload) {
          if (
            payload.parent_account_id !== null &&
            (!Number.isSafeInteger(payload.parent_account_id) ||
              Number(payload.parent_account_id) <= 0)
          )
            throw new Error('parent_account_id must be a positive integer or null');
          parentAccountId = payload.parent_account_id as number | null;
        }
        if ('owner' in payload && payload.owner !== null) {
          owner = parseEnum(payload.owner, ALLOWED_OWNERS, 'owner', {
            message: 'owner must be user, spouse, or joint',
          });
        }
        if ('account_kind' in payload && payload.account_kind !== null) {
          accountKind = parseEnum(payload.account_kind, ALLOWED_ACCOUNT_KINDS, 'account_kind', {
            message: 'account_kind must be asset or liability',
          });
        }
        if ('account_subtype' in payload && payload.account_subtype !== null) {
          accountSubtype = parseEnum(
            payload.account_subtype,
            ALLOWED_ACCOUNT_SUBTYPES,
            'account_subtype',
          );
        }
        if ('rsu_balance_mode' in payload && payload.rsu_balance_mode !== null) {
          rsuBalanceMode = parseEnum(
            payload.rsu_balance_mode,
            ALLOWED_RSU_BALANCE_MODES,
            'rsu_balance_mode',
            {
              message: 'rsu_balance_mode must be full_balance, available_only, or exclude_unvested',
            },
          );
        }
        if ('include_in_net_worth' in payload && payload.include_in_net_worth !== null) {
          if (typeof payload.include_in_net_worth !== 'boolean') {
            throw new Error('include_in_net_worth must be a boolean');
          }
          includeInNetWorth = payload.include_in_net_worth;
        }
        if (rsuBalanceMode === 'exclude_unvested' && includeInNetWorth === null) {
          includeInNetWorth = false;
        }
        lockstepPriority = resolveLockstepPriority(payload);
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid wealth settings payload' },
          400,
        );
        return;
      }

      let updated: AccountRecord | null;
      try {
        updated = await ctx.db.updateAccount(accountId, {
          owner,
          account_kind: accountKind,
          account_subtype: accountSubtype,
          rsu_balance_mode: rsuBalanceMode,
          include_in_net_worth: includeInNetWorth,
          balance_source_priority: lockstepPriority,
          holdings_source_priority: lockstepPriority,
          transactions_source_priority: lockstepPriority,
          parent_account_id: parentAccountId,
        });
      } catch (err) {
        const pgCode = (err as { code?: string } | null)?.code;
        if (pgCode === '23505') {
          sendJson(
            res,
            { error: 'An account with that institution, last-4, and owner already exists' },
            409,
          );
          return;
        }
        if (
          err instanceof Error &&
          /primary credit card|Primary card|add-on cards/.test(err.message)
        ) {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        throw err;
      }
      if (!updated) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }

      await applyPostAccountUpdateEffects(ctx.db, existing, updated);

      sendJson(res, { account: updated });
    }),
  );

  // 12. GET /api/wealth/connections
  router.get(
    '/api/wealth/connections',
    wrapAsync(async (_req, res) => {
      const [rawConnections, providerAccounts, allAccounts, recentSyncRuns] = await Promise.all([
        ctx.db.listWealthConnections(),
        ctx.db.listWealthProviderAccounts(),
        ctx.db.listAccounts({ activeOnly: false }),
        ctx.db.listWealthSyncRuns({ limit: 20 }),
      ]);

      const accountsById = new Map(allAccounts.map((a) => [a.id, a]));
      const connections = rawConnections.map((c) => stripConnectionCredentials(c));
      const enrichedProviderAccounts: WealthProviderAccountWithAccount[] = providerAccounts.map(
        (pa) => ({
          ...pa,
          canonical_account:
            pa.canonical_account_id !== null
              ? (accountsById.get(pa.canonical_account_id) ?? null)
              : null,
        }),
      );
      const pendingReviewCount = providerAccounts.filter(
        (pa) => pa.sync_status === 'pending_review',
      ).length;

      const body: WealthConnectionsResponse = {
        wealth_sync_enabled: ctx.config.wealthSyncEnabled ?? true,
        encryption_key_configured: isEncryptionKeyConfigured(ctx.config),
        snaptrade_configured: Boolean(
          ctx.config.snaptradeClientId?.trim() && ctx.config.snaptradeConsumerKey?.trim(),
        ),
        simplefin_allowed_hosts: [
          ...(ctx.config.simplefinAllowedHosts ?? DEFAULT_SIMPLEFIN_ALLOWED_HOSTS),
        ],
        simplefin_daily_limit: SIMPLEFIN_DAILY_REQUEST_LIMIT,
        connections,
        provider_accounts: enrichedProviderAccounts,
        recent_sync_runs: recentSyncRuns,
        pending_review_count: pendingReviewCount,
      };
      sendJson(res, body);
    }),
  );

  // 13. POST /api/wealth/connections/simplefin/claim
  router.post(
    '/api/wealth/connections/simplefin/claim',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      let label: string;
      let defaultOwner: OwnerRole;
      let setupToken: string;
      let asyncMode = false;
      try {
        label = parseBoundedText(payload.label, 'label', MAX_LABEL_LEN, { required: true });
        defaultOwner =
          payload.default_owner !== undefined && payload.default_owner !== null
            ? parseEnum(payload.default_owner, ALLOWED_OWNERS, 'default_owner', {
                message: 'default_owner must be user, spouse, or joint',
              })
            : 'joint';
        setupToken = parseBoundedText(payload.setup_token, 'setup_token', MAX_SETUP_TOKEN_LEN, {
          required: true,
          trimBeforeControlCheck: true,
        });
        if (payload.async !== undefined) {
          if (typeof payload.async !== 'boolean') {
            throw new Error('async must be a boolean');
          }
          asyncMode = payload.async;
        }
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid SimpleFIN claim payload' },
          400,
        );
        return;
      }

      try {
        if (asyncMode && ctx.wealthSyncService.claimSimplefinTokenAsync) {
          const result = await ctx.wealthSyncService.claimSimplefinTokenAsync({
            label,
            defaultOwner,
            setupToken,
          });
          sendJson(
            res,
            {
              connection: stripConnectionCredentials(result.connection),
              sync_job: result.syncJob,
            },
            202,
          );
          return;
        }
        const result = await ctx.wealthSyncService.claimSimplefinToken({
          label,
          defaultOwner,
          setupToken,
        });
        sendJson(res, {
          connection: stripConnectionCredentials(result.connection),
          sync_result: result.syncResult,
        });
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 14. POST /api/wealth/connections/snaptrade/register
  router.post(
    '/api/wealth/connections/snaptrade/register',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      let label: string;
      let defaultOwner: OwnerRole;
      try {
        label = parseBoundedText(payload.label, 'label', MAX_LABEL_LEN, { required: true });
        defaultOwner =
          payload.default_owner !== undefined && payload.default_owner !== null
            ? parseEnum(payload.default_owner, ALLOWED_OWNERS, 'default_owner', {
                message: 'default_owner must be user, spouse, or joint',
              })
            : 'joint';
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid SnapTrade registration payload' },
          400,
        );
        return;
      }

      try {
        const connection = await ctx.wealthSyncService.registerSnaptradeUser({
          label,
          defaultOwner,
        });
        sendJson(res, { connection: stripConnectionCredentials(connection) });
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 15. POST /api/wealth/connections/snaptrade/:connection_id/portal
  router.post(
    '/api/wealth/connections/snaptrade/:connection_id/portal',
    wrapAsync(async (req, res) => {
      const connectionId = parsePosInt(req.params.connection_id);
      if (connectionId === null) {
        sendJson(res, { error: 'Invalid connection ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res, { allowEmpty: true });
      if (payload === null) return;

      let customRedirect: string | undefined;
      try {
        customRedirect = validateCustomRedirectUrl(payload.custom_redirect, ctx.config.appOrigin);
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid custom_redirect' },
          400,
        );
        return;
      }

      try {
        const result = await ctx.wealthSyncService.createSnaptradePortalUrl(
          connectionId,
          customRedirect ? { customRedirect } : undefined,
        );
        sendJson(res, { redirect_url: result.redirectUrl });
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 16. POST /api/wealth/connections/:connection_id/delete
  router.post(
    '/api/wealth/connections/:connection_id/delete',
    wrapAsync(async (req, res) => {
      const connectionId = parsePosInt(req.params.connection_id);
      if (connectionId === null) {
        sendJson(res, { error: 'Invalid connection ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res, { allowEmpty: true });
      if (payload === null) return;

      let forceLocalDelete = false;
      if (payload.force_local_delete !== undefined) {
        if (typeof payload.force_local_delete !== 'boolean') {
          sendJson(res, { error: 'force_local_delete must be a boolean' }, 400);
          return;
        }
        forceLocalDelete = payload.force_local_delete;
      }

      try {
        const result = await ctx.wealthSyncService.deleteConnection(connectionId, {
          forceLocalDelete,
        });
        sendJson(res, {
          deleted: result.deleted,
          upstream_deleted: result.upstreamDeleted,
        });
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 17. POST /api/wealth/provider-accounts/:provider_account_id/link
  router.post(
    '/api/wealth/provider-accounts/:provider_account_id/link',
    wrapAsync(async (req, res) => {
      const providerAccountId = parsePosInt(req.params.provider_account_id);
      if (providerAccountId === null) {
        sendJson(res, { error: 'Invalid provider_account_id' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      let rawAction: 'link_existing' | 'create_new' | 'ignore';
      try {
        rawAction = parseEnum(payload.action, ALLOWED_LINK_ACTIONS, 'action', {
          message: 'action must be link_existing, create_new, or ignore',
        });
      } catch (err) {
        sendJson(
          res,
          {
            error:
              err instanceof Error
                ? err.message
                : 'action must be link_existing, create_new, or ignore',
          },
          400,
        );
        return;
      }

      let canonicalAccountId: number | null = null;
      if (rawAction === 'link_existing') {
        if (!isSafeInt(payload.canonical_account_id) || payload.canonical_account_id <= 0) {
          sendJson(res, { error: 'canonical_account_id must be a positive integer' }, 400);
          return;
        }
        canonicalAccountId = payload.canonical_account_id;
      } else if (
        payload.canonical_account_id !== undefined &&
        payload.canonical_account_id !== null
      ) {
        if (!isSafeInt(payload.canonical_account_id) || payload.canonical_account_id <= 0) {
          sendJson(res, { error: 'canonical_account_id must be a positive integer or null' }, 400);
          return;
        }
        canonicalAccountId = payload.canonical_account_id;
      }

      let confirmMerge = false;
      if (payload.confirm_merge !== undefined) {
        if (typeof payload.confirm_merge !== 'boolean') {
          sendJson(res, { error: 'confirm_merge must be a boolean' }, 400);
          return;
        }
        confirmMerge = payload.confirm_merge;
      }

      try {
        const result = await ctx.wealthSyncService.linkProviderAccount(providerAccountId, {
          action: rawAction,
          canonicalAccountId,
          confirmMerge,
        });
        sendJson(res, {
          provider_account: result.providerAccount,
          canonical_account: result.canonicalAccount,
        });
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 18. POST /api/wealth/sync
  router.post(
    '/api/wealth/sync',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res, { allowEmpty: true });
      if (payload === null) return;

      let connectionId: number | undefined;
      let asyncMode = false;
      if (payload.connection_id !== undefined && payload.connection_id !== null) {
        if (!isSafeInt(payload.connection_id) || payload.connection_id <= 0) {
          sendJson(res, { error: 'connection_id must be a positive integer' }, 400);
          return;
        }
        connectionId = payload.connection_id;
      }
      if (payload.async !== undefined) {
        if (typeof payload.async !== 'boolean') {
          sendJson(res, { error: 'async must be a boolean' }, 400);
          return;
        }
        asyncMode = payload.async;
      }

      try {
        if (asyncMode && ctx.wealthSyncService.startAsyncSync) {
          const job = await ctx.wealthSyncService.startAsyncSync({ connectionId });
          sendJson(res, job, 202);
          return;
        }
        const result = await ctx.wealthSyncService.syncAll({
          connectionId,
          trigger: 'manual',
        });
        sendJson(res, result);
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // 19. GET /api/wealth/sync/status
  router.get(
    '/api/wealth/sync/status',
    wrapAsync(async (req, res) => {
      let jobId: string | null = null;
      try {
        const rawJobId = getSingleQueryString(req.query.job_id, 'job_id');
        if (rawJobId !== undefined && rawJobId.trim() !== '') {
          const parsed = parseUuid(rawJobId.trim());
          if (!parsed) {
            throw new Error('Invalid job_id');
          }
          jobId = parsed;
        }
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid sync status query parameters' },
          400,
        );
        return;
      }

      const job = ctx.wealthSyncService.getSyncJobStatus
        ? ctx.wealthSyncService.getSyncJobStatus(jobId)
        : null;
      const activeJobCount = ctx.wealthSyncService.getActiveSyncJobCount
        ? ctx.wealthSyncService.getActiveSyncJobCount()
        : 0;
      const recentSyncRuns = await ctx.db.listWealthSyncRuns({ limit: 10 });
      sendJson(res, {
        job,
        active_job_count: activeJobCount,
        recent_sync_runs: recentSyncRuns,
      });
    }),
  );

  // 20. GET /api/wealth/projection
  router.get(
    '/api/wealth/projection',
    wrapAsync(async (req, res) => {
      if (!ctx.wealthProjectionService) {
        sendJson(res, { error: 'Wealth projection service is not configured' }, 503);
        return;
      }

      const parseOptionalBoundedInt = (
        raw: unknown,
        field: string,
        min: number,
        max: number,
      ): number | null => {
        const str = getSingleQueryString(raw, field);
        if (str === undefined || str.trim() === '') return null;
        if (!/^-?\d+$/.test(str.trim())) {
          throw new Error(`${field} must be an integer`);
        }
        const val = Number.parseInt(str.trim(), 10);
        if (!Number.isSafeInteger(val) || val < min || val > max) {
          throw new Error(`${field} must be between ${min} and ${max}`);
        }
        return val;
      };

      const parseOptionalBoundedNum = (
        raw: unknown,
        field: string,
        min: number,
        max: number,
      ): number | null => {
        const str = getSingleQueryString(raw, field);
        if (str === undefined || str.trim() === '') return null;
        const val = Number(str.trim());
        if (!Number.isFinite(val) || val < min || val > max) {
          throw new Error(`${field} must be between ${min} and ${max}`);
        }
        return val;
      };

      let owner: WealthOwnerScope;
      let includeHalfJoint: boolean;
      let deductCardsFromAccessible: boolean;
      let horizonYears: number;
      let annualNetPaycheckCents: number | null;
      let annualRetirementContribCents: number | null;
      let rsuPriceMultiplierPct: number | null;
      let expectedAnnualReturnPct: number | null;
      let salaryGrowthPct: number | null;
      let expenseMode: WealthExpenseMode | null = null;
      let monthlyExpenseCents: number | null;

      try {
        owner = parseOwnerScopeQuery(req.query.owner);
        includeHalfJoint = parseBoolQuery(
          req.query.include_half_joint,
          false,
          'include_half_joint',
        );
        deductCardsFromAccessible = parseBoolQuery(
          req.query.deduct_cards_from_accessible,
          true,
          'deduct_cards_from_accessible',
        );
        horizonYears =
          parseOptionalBoundedInt(req.query.horizon_years, 'horizon_years', 1, 10) ?? 4;
        annualNetPaycheckCents = parseOptionalBoundedInt(
          req.query.annual_net_paycheck_cents,
          'annual_net_paycheck_cents',
          0,
          100_000_000_000,
        );
        annualRetirementContribCents = parseOptionalBoundedInt(
          req.query.annual_retirement_contrib_cents,
          'annual_retirement_contrib_cents',
          0,
          100_000_000_000,
        );
        rsuPriceMultiplierPct = parseOptionalBoundedNum(
          req.query.rsu_price_multiplier_pct,
          'rsu_price_multiplier_pct',
          10,
          500,
        );
        expectedAnnualReturnPct = parseOptionalBoundedNum(
          req.query.expected_annual_return_pct,
          'expected_annual_return_pct',
          -20,
          25,
        );
        salaryGrowthPct = parseOptionalBoundedNum(
          req.query.salary_growth_pct,
          'salary_growth_pct',
          -20,
          25,
        );
        const rawExpMode = getSingleQueryString(req.query.expense_mode, 'expense_mode');
        if (rawExpMode !== undefined && rawExpMode.trim() !== '') {
          expenseMode = parseEnum(rawExpMode, ALLOWED_EXPENSE_MODES, 'expense_mode', {
            lowercase: true,
            message: 'expense_mode must be off, history, or custom',
          });
        }
        monthlyExpenseCents = parseOptionalBoundedInt(
          req.query.monthly_expense_cents,
          'monthly_expense_cents',
          0,
          10_000_000_000,
        );
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid projection query parameters' },
          400,
        );
        return;
      }

      try {
        const projection = await ctx.wealthProjectionService.getProjection({
          owner,
          includeHalfJoint,
          deductCardsFromAccessible,
          horizonYears,
          annualNetPaycheckCents,
          annualRetirementContribCents,
          rsuPriceMultiplierPct,
          expectedAnnualReturnPct,
          salaryGrowthPct,
          expenseMode,
          monthlyExpenseCents,
        });
        sendJson(res, projection);
      } catch (err) {
        if (!handleWealthError(err, res, ctx.config)) throw err;
      }
    }),
  );

  return router;
}
