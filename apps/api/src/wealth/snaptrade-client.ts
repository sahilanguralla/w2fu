import { createHash, createHmac } from 'node:crypto';
import { redactUrlCredentials } from '../crypto-secrets.js';
import { Decimal, HUNDRED, roundCents } from '../decimal.js';

const DEFAULT_SNAPTRADE_BASE_URL = 'https://api.snaptrade.com';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const DEFAULT_PACING_DELAY_MS = 150;
const DEFAULT_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 30_000;
const ERROR_BODY_PREVIEW_BYTES = 4096;
const MAX_TRANSACTION_PAGES = 5;
const TRANSACTION_PAGE_LIMIT = 1000;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;
const SECRET_PARAM_RE = /(userSecret|consumerKey|signature)=[^&\s]+/gi;

export class SnapTradeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapTradeConfigError';
  }
}

export class SnapTradeUpstreamError extends Error {
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'SnapTradeUpstreamError';
    if (statusCode !== undefined) {
      this.statusCode = statusCode;
    }
  }
}

const PERSONAL_KEY_ERROR_CODE_RE = /"code"\s*:\s*"?1012"?/;
const PERSONAL_KEY_ERROR_TEXT_RE =
  /personal snaptrade keys|registerUser is not available for personal/i;

/**
 * Returns true when an upstream SnapTrade error indicates a Personal API key
 * (HTTP 400 code 1012: user is pre-provisioned with the key and `registerUser` is disabled).
 */
export function isSnapTradePersonalKeyError(err: unknown): boolean {
  if (!(err instanceof SnapTradeUpstreamError) || err.statusCode !== 400) {
    return false;
  }
  return (
    PERSONAL_KEY_ERROR_CODE_RE.test(err.message) || PERSONAL_KEY_ERROR_TEXT_RE.test(err.message)
  );
}

export interface SnapTradeAccountPayload {
  id: string;
  brokerageAuthorizationId: string;
  name: string;
  number: string;
  accountNumberLast4: string;
  institutionName: string;
  accountTypeRaw: string;
  currency: string;
  balanceCents: number | null;
  createdDate: string | null;
  raw: Record<string, unknown>;
}

export interface SnapTradeBalancePayload {
  currency: string;
  cashCents: number | null;
  buyingPowerCents: number | null;
  totalCents: number | null;
}

export interface SnapTradePositionPayload {
  externalHoldingKey: string;
  symbol: string;
  securityName: string;
  assetType: string;
  currency: string;
  units: string;
  priceCents: number | null;
  marketValueCents: number;
  averagePurchasePriceCents: number | null;
  openPnlCents: number | null;
}

export interface SnapTradeActivityPayload {
  id: string;
  type: string;
  amountCents: number;
  units: string | null;
  priceCents: number | null;
  feeCents: number | null;
  currency: string;
  symbol: string;
  description: string;
  tradeDate: string | null;
  settlementDate: string | null;
  postedDate: string;
  raw: Record<string, unknown>;
}

export interface SnapTradeClientOptions {
  clientId: string;
  consumerKey: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  pacingDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const entry = obj[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return null;
}

/**
 * Deterministic key-sorted compact JSON serializer (`separators=(',', ':')`)
 * matching SnapTrade's canonical request signing format.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  return JSON.stringify(canonicalizeValue(value)) ?? 'null';
}

/**
 * Compute the Base64 HMAC-SHA256 `Signature` header for a SnapTrade API request.
 */
export function signSnapTradeRequest(opts: {
  consumerKey: string;
  path: string;
  query: string;
  content: unknown;
}): string {
  if (typeof opts.consumerKey !== 'string' || !opts.consumerKey.trim()) {
    throw new SnapTradeConfigError('SnapTrade consumerKey must be a non-empty string');
  }
  if (typeof opts.path !== 'string' || !opts.path.startsWith('/')) {
    throw new SnapTradeConfigError('SnapTrade signing path must start with "/"');
  }
  if (typeof opts.query !== 'string') {
    throw new SnapTradeConfigError('SnapTrade signing query must be a string');
  }

  const sigContent = canonicalizeJson({
    content: opts.content ?? null,
    path: opts.path,
    query: opts.query,
  });
  return createHmac('sha256', encodeURI(opts.consumerKey))
    .update(sigContent, 'utf8')
    .digest('base64');
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isLoopbackHost(bareHost: string): boolean {
  const lower = bareHost.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

function validateBaseUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new SnapTradeConfigError('SNAPTRADE_BASE_URL must be a valid URL string');
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed || WHITESPACE_RE.test(trimmed)) {
    throw new SnapTradeConfigError('SNAPTRADE_BASE_URL must be a non-empty URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SnapTradeConfigError('SNAPTRADE_BASE_URL is not a valid URL');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new SnapTradeConfigError('SNAPTRADE_BASE_URL must not embed credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new SnapTradeConfigError('SNAPTRADE_BASE_URL must not contain query or hash');
  }

  const scheme = parsed.protocol.toLowerCase();
  const bareHost = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (!bareHost) {
    throw new SnapTradeConfigError('SNAPTRADE_BASE_URL must include a valid hostname');
  }

  if (scheme === 'http:') {
    if (!isLoopbackHost(bareHost)) {
      throw new SnapTradeConfigError('SNAPTRADE_BASE_URL must use HTTPS URL scheme');
    }
  } else if (scheme !== 'https:') {
    throw new SnapTradeConfigError('SNAPTRADE_BASE_URL must use HTTPS URL scheme');
  }

  return trimmed;
}

function sanitizeErrorText(text: string, secrets: readonly (string | undefined)[]): string {
  let cleaned = redactUrlCredentials(String(text))
    .replace(SECRET_PARAM_RE, '$1=[REDACTED]')
    .trim()
    .split(/\s+/)
    .join(' ');

  const candidates = new Set<string>();
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      candidates.add(secret);
      candidates.add(encodeURIComponent(secret));
    }
  }

  const sorted = Array.from(candidates).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    cleaned = cleaned.split(secret).join('[REDACTED]');
  }

  return cleaned.slice(0, 400);
}

function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  const trimmed = headerVal.trim();
  if (!trimmed) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
    }
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const delta = Math.max(0, targetMs - Date.now());
    return Math.min(delta, MAX_RETRY_AFTER_MS);
  }
  return DEFAULT_RETRY_AFTER_MS;
}

async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  secrets: readonly (string | undefined)[],
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw new SnapTradeUpstreamError('SnapTrade request timed out');
  }

  const rawContentLength = response.headers.get('content-length');
  if (rawContentLength !== null && /^\d+$/.test(rawContentLength.trim())) {
    if (Number(rawContentLength.trim()) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new SnapTradeUpstreamError('SnapTrade response exceeded maximum size limit');
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (signal.aborted) {
          throw new SnapTradeUpstreamError('SnapTrade request timed out');
        }
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new SnapTradeUpstreamError('SnapTrade response exceeded maximum size limit');
          }
          chunks.push(value);
        }
      }
    } catch (err) {
      if (err instanceof SnapTradeUpstreamError) {
        throw err;
      }
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new SnapTradeUpstreamError('SnapTrade request timed out');
      }
      const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err), secrets);
      throw new SnapTradeUpstreamError(`Failed reading SnapTrade response: ${msg}`);
    } finally {
      signal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  }

  const text = await response.text();
  if (signal.aborted) {
    throw new SnapTradeUpstreamError('SnapTrade request timed out');
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new SnapTradeUpstreamError('SnapTrade response exceeded maximum size limit');
  }
  return text;
}

async function readErrorDetail(
  response: Response,
  secrets: readonly (string | undefined)[],
  signal: AbortSignal,
): Promise<string> {
  try {
    const reader = response.body?.getReader();
    if (!reader) {
      return '';
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (total < ERROR_BODY_PREVIEW_BYTES) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        if (value) {
          const remaining = ERROR_BODY_PREVIEW_BYTES - total;
          chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
          total += value.byteLength;
        }
      }
      await reader.cancel().catch(() => {});
    } finally {
      signal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    const rawText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    return sanitizeErrorText(rawText, secrets);
  } catch {
    return '';
  }
}

function asPlainObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SnapTradeUpstreamError(`SnapTrade ${context} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function optionalTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseFiniteDecimal(raw: unknown, fieldName: string): InstanceType<typeof Decimal> {
  if (typeof raw === 'boolean' || raw === null || raw === undefined) {
    throw new SnapTradeUpstreamError(`SnapTrade payload has invalid ${fieldName}`);
  }
  if (typeof raw === 'number' && !Number.isFinite(raw)) {
    throw new SnapTradeUpstreamError(`SnapTrade payload has non-finite ${fieldName}`);
  }
  const str = typeof raw === 'string' ? raw.trim() : String(raw).trim();
  if (!str) {
    throw new SnapTradeUpstreamError(`SnapTrade payload has empty ${fieldName}`);
  }
  try {
    const dec = new Decimal(str);
    if (!dec.isFinite()) {
      throw new SnapTradeUpstreamError(`SnapTrade payload has non-finite ${fieldName}`);
    }
    return dec;
  } catch (err) {
    if (err instanceof SnapTradeUpstreamError) {
      throw err;
    }
    throw new SnapTradeUpstreamError(`SnapTrade payload has invalid ${fieldName}`);
  }
}

function parseOptionalCents(value: unknown, fieldName: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }
  const dec = parseFiniteDecimal(value, fieldName);
  return roundCents(dec.mul(HUNDRED));
}

function parseRequiredCents(value: unknown, fieldName: string): number {
  const dec = parseFiniteDecimal(value, fieldName);
  return roundCents(dec.mul(HUNDRED));
}

function parseSharesString(value: unknown, fieldName: string): string {
  if (value === null || value === undefined) {
    return '0';
  }
  return parseFiniteDecimal(value, fieldName).toFixed();
}

function extractCurrencyCode(rawCurrency: unknown): string {
  if (typeof rawCurrency === 'string') {
    const code = rawCurrency.trim().toUpperCase();
    return code || 'USD';
  }
  if (rawCurrency && typeof rawCurrency === 'object' && !Array.isArray(rawCurrency)) {
    const obj = rawCurrency as Record<string, unknown>;
    const code = optionalTrimmedString(obj.code ?? obj.id).toUpperCase();
    if (code) {
      return code;
    }
  }
  return 'USD';
}

function extractAccountLast4(accountNumber: string): string {
  const digits = accountNumber.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : '';
}

function extractIsoDate(value: unknown): string | null {
  const str = optionalTrimmedString(value);
  if (!str) {
    return null;
  }
  if (ISO_DATE_PREFIX_RE.test(str)) {
    return str.slice(0, 10);
  }
  const parsedMs = Date.parse(str);
  if (Number.isFinite(parsedMs)) {
    return new Date(parsedMs).toISOString().slice(0, 10);
  }
  return null;
}

function normalizeAssetType(rawType: string): string {
  const lowered = rawType.trim().toLowerCase();
  if (!lowered) return 'equity';
  if (lowered === 'et' || lowered === 'etf') return 'etf';
  if (lowered === 'mf' || lowered.includes('mutual')) return 'mutual_fund';
  if (lowered === 'cash' || lowered === 'cur' || lowered === 'money_market') return 'cash';
  if (lowered === 'crypto' || lowered === 'cryptocurrency') return 'crypto';
  if (lowered === 'bnd' || lowered === 'bond' || lowered === 'fixed_income') return 'fixed_income';
  if (lowered === 'op' || lowered === 'option' || lowered === 'future_option') return 'option';
  return 'equity';
}

function asOptionalPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseAccount(
  raw: unknown,
  institutionByConnectionId?: ReadonlyMap<string, string>,
): SnapTradeAccountPayload {
  const obj = asPlainObject(raw, 'account');
  const id = optionalTrimmedString(obj.id);
  if (!id) {
    throw new SnapTradeUpstreamError('SnapTrade account is missing id');
  }
  const meta = asOptionalPlainObject(obj.meta) ?? {};
  const netValueObj = asOptionalPlainObject(obj.net_value);
  const balanceObj = asOptionalPlainObject(obj.balance) ?? {};
  const totalObj = asOptionalPlainObject(balanceObj.total) ?? {};

  const brokerageAuthorizationId =
    optionalTrimmedString(obj.connection_id) || optionalTrimmedString(obj.brokerage_authorization);
  const number =
    optionalTrimmedString(obj.masked_account_number) || optionalTrimmedString(obj.number);
  const institutionName =
    optionalTrimmedString(obj.institution_name) ||
    optionalTrimmedString(meta.institution_name) ||
    (brokerageAuthorizationId
      ? (institutionByConnectionId?.get(brokerageAuthorizationId) ?? '')
      : '') ||
    optionalTrimmedString(obj.institution_id);

  const currency = extractCurrencyCode(netValueObj?.currency ?? totalObj.currency ?? obj.currency);
  const balanceRaw = netValueObj ? netValueObj.amount : totalObj.amount;
  const balanceCents = parseOptionalCents(
    balanceRaw,
    netValueObj ? 'account.net_value.amount' : 'account.balance.total.amount',
  );
  const kindLabel = optionalTrimmedString(obj.kind).replace(/_/g, ' ');
  const accountTypeRaw =
    optionalTrimmedString(obj.raw_type) ||
    optionalTrimmedString(meta.type ?? obj.type) ||
    kindLabel;

  return {
    id,
    brokerageAuthorizationId,
    name: optionalTrimmedString(obj.display_name) || optionalTrimmedString(obj.name),
    number,
    accountNumberLast4: extractAccountLast4(number),
    institutionName,
    accountTypeRaw,
    currency,
    balanceCents,
    createdDate:
      optionalTrimmedString(obj.opening_date) || optionalTrimmedString(obj.created_date) || null,
    raw: obj,
  };
}

function parseLegacyBalance(raw: unknown): SnapTradeBalancePayload {
  const obj = asPlainObject(raw, 'balance');
  const totalObj = asOptionalPlainObject(obj.total);
  const totalRaw = totalObj ? totalObj.amount : (obj.total ?? obj.total_balance);

  return {
    currency: extractCurrencyCode(obj.currency ?? totalObj?.currency),
    cashCents: parseOptionalCents(obj.cash, 'balance.cash'),
    buyingPowerCents: parseOptionalCents(
      obj.buying_power ?? obj.buyingPower,
      'balance.buying_power',
    ),
    totalCents: parseOptionalCents(totalRaw, 'balance.total'),
  };
}

function parseBalancesResponse(parsed: unknown): SnapTradeBalancePayload[] {
  if (Array.isArray(parsed)) {
    return parsed.map((item) => parseLegacyBalance(item));
  }

  const obj = asOptionalPlainObject(parsed);
  if (!obj) {
    throw new SnapTradeUpstreamError(
      'SnapTrade getAccountBalances response must be a JSON object or array',
    );
  }

  const byCurrency = new Map<string, SnapTradeBalancePayload>();
  const ensureEntry = (currencyCode: string): SnapTradeBalancePayload => {
    const code = currencyCode.trim().toUpperCase() || 'USD';
    let entry = byCurrency.get(code);
    if (!entry) {
      entry = { currency: code, cashCents: null, buyingPowerCents: null, totalCents: null };
      byCurrency.set(code, entry);
    }
    return entry;
  };

  let primaryCurrency: string | null = null;
  const netValueObj = asOptionalPlainObject(obj.net_value);
  if (netValueObj) {
    const currency = extractCurrencyCode(netValueObj.currency);
    primaryCurrency = currency;
    const entry = ensureEntry(currency);
    entry.totalCents = parseOptionalCents(netValueObj.amount, 'balances.net_value.amount');
  }

  if (Array.isArray(obj.cash)) {
    for (const item of obj.cash) {
      const cashObj = asOptionalPlainObject(item);
      if (!cashObj) continue;
      const entry = ensureEntry(extractCurrencyCode(cashObj.currency));
      entry.cashCents = parseOptionalCents(cashObj.amount, 'balances.cash.amount');
    }
  }

  if (Array.isArray(obj.buying_power)) {
    for (const item of obj.buying_power) {
      const bpObj = asOptionalPlainObject(item);
      if (!bpObj) continue;
      const entry = ensureEntry(extractCurrencyCode(bpObj.currency));
      entry.buyingPowerCents = parseOptionalCents(bpObj.amount, 'balances.buying_power.amount');
    }
  }

  const entries = Array.from(byCurrency.values());
  if (primaryCurrency) {
    entries.sort((a, b) => {
      if (a.currency === primaryCurrency) return -1;
      if (b.currency === primaryCurrency) return 1;
      return 0;
    });
  }
  return entries;
}

function parsePosition(raw: unknown, index: number): SnapTradePositionPayload {
  const obj = asPlainObject(raw, 'position');
  const instrumentObj = asOptionalPlainObject(obj.instrument);

  let outerSymbolObj: Record<string, unknown> = {};
  let innerSymbolObj: Record<string, unknown> = {};
  let symbolStr = '';

  if (instrumentObj) {
    symbolStr = (
      optionalTrimmedString(instrumentObj.symbol) ||
      optionalTrimmedString(instrumentObj.code) ||
      optionalTrimmedString(instrumentObj.raw_symbol)
    ).toUpperCase();
  } else if (typeof obj.symbol === 'string') {
    symbolStr = obj.symbol.trim().toUpperCase();
  } else if (obj.symbol && typeof obj.symbol === 'object' && !Array.isArray(obj.symbol)) {
    outerSymbolObj = obj.symbol as Record<string, unknown>;
    if (typeof outerSymbolObj.symbol === 'string') {
      symbolStr = outerSymbolObj.symbol.trim().toUpperCase();
    } else if (
      outerSymbolObj.symbol &&
      typeof outerSymbolObj.symbol === 'object' &&
      !Array.isArray(outerSymbolObj.symbol)
    ) {
      innerSymbolObj = outerSymbolObj.symbol as Record<string, unknown>;
      symbolStr = optionalTrimmedString(innerSymbolObj.symbol).toUpperCase();
    }
  }

  const securityName =
    optionalTrimmedString(instrumentObj?.description) ||
    optionalTrimmedString(innerSymbolObj.description) ||
    optionalTrimmedString(outerSymbolObj.description) ||
    optionalTrimmedString(obj.description) ||
    symbolStr;

  const typeObj =
    innerSymbolObj.type && typeof innerSymbolObj.type === 'object'
      ? (innerSymbolObj.type as Record<string, unknown>)
      : outerSymbolObj.type && typeof outerSymbolObj.type === 'object'
        ? (outerSymbolObj.type as Record<string, unknown>)
        : {};
  const assetTypeRaw =
    optionalTrimmedString(instrumentObj?.kind) ||
    optionalTrimmedString(typeObj.code) ||
    optionalTrimmedString(typeObj.description) ||
    optionalTrimmedString(obj.asset_type);

  const currency = extractCurrencyCode(
    obj.currency ?? instrumentObj?.currency ?? innerSymbolObj.currency ?? outerSymbolObj.currency,
  );

  const rawUnits = obj.units ?? obj.fractional_units ?? 0;
  const unitsDec = parseFiniteDecimal(rawUnits, 'position.units');
  const units = unitsDec.toFixed();
  const priceCents = parseOptionalCents(obj.price, 'position.price');

  let marketValueCents = 0;
  if (obj.market_value !== undefined && obj.market_value !== null) {
    marketValueCents = parseRequiredCents(obj.market_value, 'position.market_value');
  } else if (obj.price !== undefined && obj.price !== null) {
    const priceDec = parseFiniteDecimal(obj.price, 'position.price');
    let multiplierDec = new Decimal(1);
    if (
      instrumentObj &&
      optionalTrimmedString(instrumentObj.kind).toLowerCase() === 'option' &&
      instrumentObj.multiplier !== undefined &&
      instrumentObj.multiplier !== null &&
      String(instrumentObj.multiplier).trim() !== ''
    ) {
      multiplierDec = parseFiniteDecimal(
        instrumentObj.multiplier,
        'position.instrument.multiplier',
      );
    }
    marketValueCents = roundCents(unitsDec.mul(priceDec).mul(multiplierDec).mul(HUNDRED));
  }

  const externalHoldingKey =
    optionalTrimmedString(instrumentObj?.id) ||
    optionalTrimmedString(outerSymbolObj.id) ||
    optionalTrimmedString(innerSymbolObj.id) ||
    symbolStr ||
    `position-${index}`;

  const rawCostBasis = obj.cost_basis !== undefined ? obj.cost_basis : obj.average_purchase_price;

  return {
    externalHoldingKey,
    symbol: symbolStr,
    securityName,
    assetType: normalizeAssetType(assetTypeRaw),
    currency,
    units,
    priceCents,
    marketValueCents,
    averagePurchasePriceCents: parseOptionalCents(rawCostBasis, 'position.cost_basis'),
    openPnlCents: parseOptionalCents(obj.open_pnl, 'position.open_pnl'),
  };
}

function parseActivity(raw: unknown): SnapTradeActivityPayload {
  const obj = asPlainObject(raw, 'activity');
  const instrumentObj = asOptionalPlainObject(obj.instrument);
  const pricedInObj = asOptionalPlainObject(obj.priced_in);

  let symbol = '';
  if (instrumentObj) {
    symbol = (
      optionalTrimmedString(instrumentObj.symbol) ||
      optionalTrimmedString(instrumentObj.code) ||
      optionalTrimmedString(instrumentObj.raw_symbol)
    ).toUpperCase();
  } else if (typeof obj.symbol === 'string') {
    symbol = obj.symbol.trim().toUpperCase();
  } else if (obj.symbol && typeof obj.symbol === 'object' && !Array.isArray(obj.symbol)) {
    const symObj = obj.symbol as Record<string, unknown>;
    if (typeof symObj.symbol === 'string') {
      symbol = symObj.symbol.trim().toUpperCase();
    } else if (symObj.symbol && typeof symObj.symbol === 'object') {
      symbol = optionalTrimmedString(
        (symObj.symbol as Record<string, unknown>).symbol,
      ).toUpperCase();
    }
  }

  const tradeDate = extractIsoDate(obj.date ?? obj.trade_date);
  const settlementDate = extractIsoDate(obj.settlement_date);
  const postedDate = tradeDate ?? settlementDate ?? new Date().toISOString().slice(0, 10);
  const type = optionalTrimmedString(obj.type).toUpperCase() || 'OTHER';
  const amountCents = parseOptionalCents(obj.amount, 'activity.amount') ?? 0;
  const units =
    obj.units !== null && obj.units !== undefined
      ? parseSharesString(obj.units, 'activity.units')
      : null;
  const priceCents = parseOptionalCents(obj.price, 'activity.price');
  const feeCents = parseOptionalCents(obj.fee, 'activity.fee');
  const currency = extractCurrencyCode(pricedInObj?.code ?? pricedInObj?.symbol ?? obj.currency);
  const description = optionalTrimmedString(obj.description);

  const explicitId = optionalTrimmedString(obj.transaction_id) || optionalTrimmedString(obj.id);
  const id =
    explicitId ||
    `tx-${createHash('sha256')
      .update(
        canonicalizeJson([
          optionalTrimmedString(obj.date) || postedDate,
          type,
          symbol,
          amountCents,
          units,
          priceCents,
          feeCents,
          currency,
          description,
        ]),
        'utf8',
      )
      .digest('hex')
      .slice(0, 24)}`;

  return {
    id,
    type,
    amountCents,
    units,
    priceCents,
    feeCents,
    currency,
    symbol,
    description,
    tradeDate,
    settlementDate,
    postedDate,
    raw: obj,
  };
}

function assertNonEmptyParam(value: string, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SnapTradeConfigError(`${name} must be a non-empty string`);
  }
  return value.trim();
}

function buildUserAuthQuery(
  userId?: string | null,
  userSecret?: string | null,
): { queryParams: Record<string, string>; userSecret?: string } {
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  const cleanSecret = typeof userSecret === 'string' ? userSecret.trim() : '';
  if (!cleanUserId && !cleanSecret) {
    // Personal API key mode: user is pre-provisioned with the API key; omit userId & userSecret.
    return { queryParams: {} };
  }
  if (!cleanUserId || !cleanSecret) {
    throw new SnapTradeConfigError(
      'Both userId and userSecret must be provided together, or both omitted for SnapTrade Personal API keys',
    );
  }
  return {
    queryParams: { userId: cleanUserId, userSecret: cleanSecret },
    userSecret: cleanSecret,
  };
}

function assertAccountId(accountId: string): string {
  const trimmed = assertNonEmptyParam(accountId, 'accountId');
  if (trimmed === '.' || trimmed === '..') {
    throw new SnapTradeConfigError('accountId must not be a dot path segment');
  }
  return trimmed;
}

function assertOptionalIsoDate(value: string | undefined, name: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new SnapTradeConfigError(`${name} must be formatted as YYYY-MM-DD`);
  }
  return trimmed;
}

/**
 * Direct SnapTrade v1 REST client using HMAC-SHA256 request signing and strictly read-only
 * connection portal authorization.
 */
export class SnapTradeClient {
  private readonly clientId: string;

  private readonly consumerKey: string;

  private readonly baseUrl: string;

  private readonly fetchFn: typeof fetch;

  private readonly timeoutMs: number;

  private readonly maxResponseBytes: number;

  private readonly pacingDelayMs: number;

  private readonly sleepFn: (ms: number) => Promise<void>;

  private pacingChain: Promise<void> = Promise.resolve();

  private lastRequestAtMs: number | null = null;

  constructor(opts: SnapTradeClientOptions) {
    if (typeof opts.clientId !== 'string' || !opts.clientId.trim()) {
      throw new SnapTradeConfigError('SNAPTRADE_CLIENT_ID must be a non-empty string');
    }
    if (typeof opts.consumerKey !== 'string' || !opts.consumerKey.trim()) {
      throw new SnapTradeConfigError('SNAPTRADE_CONSUMER_KEY must be a non-empty string');
    }
    this.clientId = opts.clientId.trim();
    this.consumerKey = opts.consumerKey.trim();
    this.baseUrl = validateBaseUrl(opts.baseUrl ?? DEFAULT_SNAPTRADE_BASE_URL);
    this.fetchFn = opts.fetchFn ?? fetch;

    const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
      throw new SnapTradeConfigError('timeoutMs must be a positive finite number');
    }
    this.timeoutMs = timeout;

    const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new SnapTradeConfigError('maxResponseBytes must be a positive safe integer');
    }
    this.maxResponseBytes = maxBytes;

    const pacingDelay = opts.pacingDelayMs ?? DEFAULT_PACING_DELAY_MS;
    if (typeof pacingDelay !== 'number' || !Number.isFinite(pacingDelay) || pacingDelay < 0) {
      throw new SnapTradeConfigError('pacingDelayMs must be a non-negative finite number');
    }
    this.pacingDelayMs = pacingDelay;
    this.sleepFn = opts.sleepFn ?? defaultSleep;
  }

  private runWithPacing<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.pacingChain.then(async () => {
      if (this.pacingDelayMs > 0 && this.lastRequestAtMs !== null) {
        const elapsed = Date.now() - this.lastRequestAtMs;
        const remaining = this.pacingDelayMs - elapsed;
        if (remaining > 0) {
          await this.sleepFn(remaining);
        }
      }
      try {
        return await fn();
      } finally {
        this.lastRequestAtMs = Date.now();
      }
    });
    this.pacingChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async requestJson(opts: {
    method: 'GET' | 'POST' | 'DELETE';
    path: string;
    queryParams?: Record<string, string>;
    body?: unknown;
    userSecret?: string;
    allowNotFound?: boolean;
  }): Promise<{ status: number; bodyText: string }> {
    const secrets = [this.consumerKey, opts.userSecret];

    return this.runWithPacing(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const searchParams = new URLSearchParams();
        searchParams.set('clientId', this.clientId);
        searchParams.set('timestamp', timestamp);
        if (opts.queryParams) {
          for (const key of Object.keys(opts.queryParams).sort()) {
            const val = opts.queryParams[key];
            if (val !== undefined) {
              searchParams.set(key, val);
            }
          }
        }

        const query = searchParams.toString();
        const urlObj = new URL(this.baseUrl);
        const basePath = urlObj.pathname.replace(/\/+$/, '');
        const fullPath = `${basePath}${opts.path}`;
        urlObj.pathname = fullPath;
        if (urlObj.pathname !== fullPath) {
          throw new SnapTradeConfigError('SnapTrade request path failed canonical pathname check');
        }
        urlObj.search = query ? `?${query}` : '';

        const hasBody = opts.body !== undefined && opts.body !== null;
        const content = hasBody ? opts.body : null;
        const signature = signSnapTradeRequest({
          consumerKey: this.consumerKey,
          path: fullPath,
          query,
          content,
        });

        const headers: Record<string, string> = {
          Accept: 'application/json',
          Signature: signature,
        };
        let serializedBody: string | undefined;
        if (hasBody) {
          headers['Content-Type'] = 'application/json';
          serializedBody = canonicalizeJson(content);
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        let shouldRetryAfterMs: number | null = null;

        try {
          const response = await this.fetchFn(urlObj.toString(), {
            method: opts.method,
            headers,
            body: serializedBody,
            redirect: 'manual',
            signal: controller.signal,
          });

          if (
            response.redirected ||
            response.type === 'opaqueredirect' ||
            (response.status >= 300 && response.status < 400)
          ) {
            await response.body?.cancel().catch(() => {});
            throw new SnapTradeUpstreamError(
              `SnapTrade request received unexpected redirect (HTTP ${response.status})`,
              response.status,
            );
          }

          if (response.status === 429 && attempt === 0) {
            await response.body?.cancel().catch(() => {});
            shouldRetryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
          } else {
            if (opts.allowNotFound && response.status === 404) {
              await response.body?.cancel().catch(() => {});
              return { status: 404, bodyText: '' };
            }

            if (!response.ok) {
              const detail = await readErrorDetail(response, secrets, controller.signal);
              const suffix = detail ? `: ${detail}` : '';
              throw new SnapTradeUpstreamError(
                `SnapTrade upstream returned HTTP ${response.status}${suffix}`,
                response.status,
              );
            }

            if (response.status === 204) {
              await response.body?.cancel().catch(() => {});
              return { status: 204, bodyText: '' };
            }

            const bodyText = await readResponseTextWithLimit(
              response,
              this.maxResponseBytes,
              secrets,
              controller.signal,
            );
            return { status: response.status, bodyText };
          }
        } catch (err) {
          if (err instanceof SnapTradeUpstreamError || err instanceof SnapTradeConfigError) {
            throw err;
          }
          if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw new SnapTradeUpstreamError('SnapTrade request timed out');
          }
          const message = sanitizeErrorText(
            err instanceof Error ? err.message : String(err),
            secrets,
          );
          throw new SnapTradeUpstreamError(`SnapTrade request failed: ${message}`);
        } finally {
          clearTimeout(timer);
        }

        if (shouldRetryAfterMs !== null) {
          await this.sleepFn(shouldRetryAfterMs);
        }
      }

      throw new SnapTradeUpstreamError('SnapTrade request failed after rate-limit retry', 429);
    });
  }

  private parseJsonPayload(bodyText: string, context: string): unknown {
    try {
      return JSON.parse(bodyText);
    } catch {
      throw new SnapTradeUpstreamError(`SnapTrade ${context} returned invalid JSON`);
    }
  }

  /**
   * Register a household SnapTrade user and return `{ userId, userSecret }`.
   */
  async registerUser(userId: string): Promise<{ userId: string; userSecret: string }> {
    const cleanUserId = assertNonEmptyParam(userId, 'userId');
    const { bodyText } = await this.requestJson({
      method: 'POST',
      path: '/api/v1/snapTrade/registerUser',
      body: { userId: cleanUserId },
    });

    const parsed = asPlainObject(
      this.parseJsonPayload(bodyText, 'registerUser'),
      'registerUser response',
    );
    const returnedUserId = optionalTrimmedString(parsed.userId) || cleanUserId;
    const userSecret = optionalTrimmedString(parsed.userSecret);
    if (!userSecret) {
      throw new SnapTradeUpstreamError('SnapTrade registerUser response missing userSecret');
    }
    return { userId: returnedUserId, userSecret };
  }

  /**
   * Generate a short-lived strictly read-only SnapTrade Connection Portal URL.
   * Omit `userId` and `userSecret` (or pass `null`) for SnapTrade Personal API keys.
   */
  async createConnectionPortalUrl(
    userId?: string | null,
    userSecret?: string | null,
    opts?: { customRedirect?: string },
  ): Promise<string> {
    const auth = buildUserAuthQuery(userId, userSecret);

    const body: Record<string, unknown> = {
      connectionType: 'read',
    };
    if (opts?.customRedirect !== undefined) {
      const cleanRedirect = assertNonEmptyParam(opts.customRedirect, 'customRedirect');
      if (CONTROL_CHAR_RE.test(cleanRedirect)) {
        throw new SnapTradeConfigError('customRedirect contains invalid characters');
      }
      let parsedRedirect: URL;
      try {
        parsedRedirect = new URL(cleanRedirect);
      } catch {
        throw new SnapTradeConfigError('customRedirect must be a valid URL');
      }
      if (parsedRedirect.protocol !== 'https:' && parsedRedirect.protocol !== 'http:') {
        throw new SnapTradeConfigError('customRedirect must use HTTP or HTTPS scheme');
      }
      body.customRedirect = cleanRedirect;
    }

    const { bodyText } = await this.requestJson({
      method: 'POST',
      path: '/api/v1/snapTrade/login',
      queryParams: auth.queryParams,
      body,
      userSecret: auth.userSecret,
    });

    const parsed = asPlainObject(
      this.parseJsonPayload(bodyText, 'login'),
      'connection portal response',
    );
    const portalUrl =
      optionalTrimmedString(parsed.redirectURI) ||
      optionalTrimmedString(parsed.redirectUri) ||
      optionalTrimmedString(parsed.url);

    if (!portalUrl) {
      throw new SnapTradeUpstreamError('SnapTrade login response missing redirectURI');
    }

    let parsedPortalUrl: URL;
    try {
      parsedPortalUrl = new URL(portalUrl);
    } catch {
      throw new SnapTradeUpstreamError('SnapTrade login response returned an invalid portal URL');
    }
    if (parsedPortalUrl.protocol !== 'https:' && parsedPortalUrl.protocol !== 'http:') {
      throw new SnapTradeUpstreamError('SnapTrade portal URL uses an unsupported scheme');
    }

    return parsedPortalUrl.toString();
  }

  /**
   * Delete a SnapTrade user upstream. Treats HTTP 200, 204, and 404 as success.
   */
  async deleteUser(userId: string): Promise<{ deleted: boolean; alreadyMissing: boolean }> {
    const cleanUserId = assertNonEmptyParam(userId, 'userId');
    const { status } = await this.requestJson({
      method: 'DELETE',
      path: '/api/v1/snapTrade/deleteUser',
      queryParams: { userId: cleanUserId },
      allowNotFound: true,
    });

    if (status === 404) {
      return { deleted: false, alreadyMissing: true };
    }
    return { deleted: true, alreadyMissing: false };
  }

  private async fetchInstitutionNamesByConnectionId(auth: {
    queryParams: Record<string, string>;
    userSecret?: string;
  }): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
      const { bodyText } = await this.requestJson({
        method: 'GET',
        path: '/api/v1/authorizations',
        queryParams: auth.queryParams,
        userSecret: auth.userSecret,
      });
      const parsed = this.parseJsonPayload(bodyText, 'listBrokerageAuthorizations');
      if (!Array.isArray(parsed)) {
        return map;
      }
      for (const item of parsed) {
        const obj = asOptionalPlainObject(item);
        if (!obj) continue;
        const authId = optionalTrimmedString(obj.id);
        if (!authId) continue;
        const brokerage = asOptionalPlainObject(obj.brokerage);
        const name =
          optionalTrimmedString(brokerage?.display_name) ||
          optionalTrimmedString(brokerage?.name) ||
          optionalTrimmedString(obj.name);
        if (name) {
          map.set(authId, name);
        }
      }
    } catch {
      // Best-effort enrichment: listAccounts still succeeds with fallback names if /authorizations fails.
    }
    return map;
  }

  /**
   * List all brokerage accounts connected to a SnapTrade user (or Personal API key).
   */
  async listAccounts(
    userId?: string | null,
    userSecret?: string | null,
  ): Promise<SnapTradeAccountPayload[]> {
    const auth = buildUserAuthQuery(userId, userSecret);

    const { bodyText } = await this.requestJson({
      method: 'GET',
      path: '/api/v1/accounts/all',
      queryParams: auth.queryParams,
      userSecret: auth.userSecret,
    });

    const parsed = this.parseJsonPayload(bodyText, 'listAccounts');
    let rawItems: unknown[];
    if (Array.isArray(parsed)) {
      rawItems = parsed;
    } else {
      const obj = asOptionalPlainObject(parsed);
      if (obj && Array.isArray(obj.results)) {
        rawItems = obj.results;
      } else {
        throw new SnapTradeUpstreamError(
          'SnapTrade listAccounts response must be a JSON array or { results: [...] }',
        );
      }
    }

    const needsInstitutionLookup = rawItems.some((item) => {
      const obj = asOptionalPlainObject(item);
      if (!obj) return false;
      const meta = asOptionalPlainObject(obj.meta);
      const hasName = Boolean(
        optionalTrimmedString(obj.institution_name) ||
        optionalTrimmedString(meta?.institution_name),
      );
      const hasConnectionId = Boolean(
        optionalTrimmedString(obj.connection_id) ||
        optionalTrimmedString(obj.brokerage_authorization),
      );
      return !hasName && hasConnectionId;
    });

    const institutionByConnectionId = needsInstitutionLookup
      ? await this.fetchInstitutionNamesByConnectionId(auth)
      : undefined;

    return rawItems.map((item) => parseAccount(item, institutionByConnectionId));
  }

  /**
   * Fetch cash, buying power, and total balances for a SnapTrade account.
   */
  async getAccountBalances(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
  ): Promise<SnapTradeBalancePayload[]> {
    const auth = buildUserAuthQuery(userId, userSecret);
    const cleanAccountId = assertAccountId(accountId);

    const { bodyText } = await this.requestJson({
      method: 'GET',
      path: `/api/v1/accounts/${encodeURIComponent(cleanAccountId)}/balances/v2`,
      queryParams: auth.queryParams,
      userSecret: auth.userSecret,
    });

    const parsed = this.parseJsonPayload(bodyText, 'getAccountBalances');
    return parseBalancesResponse(parsed);
  }

  /**
   * Fetch normalized security positions for a SnapTrade account.
   */
  async getAccountPositions(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
  ): Promise<SnapTradePositionPayload[]> {
    const auth = buildUserAuthQuery(userId, userSecret);
    const cleanAccountId = assertAccountId(accountId);

    const { bodyText } = await this.requestJson({
      method: 'GET',
      path: `/api/v1/accounts/${encodeURIComponent(cleanAccountId)}/positions/all`,
      queryParams: auth.queryParams,
      userSecret: auth.userSecret,
    });

    const parsed = this.parseJsonPayload(bodyText, 'getAccountPositions');
    let rawItems: unknown[];
    if (Array.isArray(parsed)) {
      rawItems = parsed;
    } else {
      const obj = asOptionalPlainObject(parsed);
      if (obj && Array.isArray(obj.results)) {
        rawItems = obj.results;
      } else {
        throw new SnapTradeUpstreamError(
          'SnapTrade getAccountPositions response must be a JSON array or { results: [...] }',
        );
      }
    }
    return rawItems.map((item, idx) => parsePosition(item, idx));
  }

  /**
   * Fetch investment transactions (trades, dividends, transfers, fees) for a SnapTrade account.
   */
  async getAccountActivities(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
    opts?: { startDate?: string; endDate?: string },
  ): Promise<SnapTradeActivityPayload[]> {
    const auth = buildUserAuthQuery(userId, userSecret);
    const cleanAccountId = assertAccountId(accountId);
    const startDate = assertOptionalIsoDate(opts?.startDate, 'startDate');
    const endDate = assertOptionalIsoDate(opts?.endDate, 'endDate');

    const allActivities: SnapTradeActivityPayload[] = [];
    let offset = 0;

    for (let page = 0; page < MAX_TRANSACTION_PAGES; page++) {
      const queryParams: Record<string, string> = {
        ...auth.queryParams,
      };
      if (startDate !== undefined) {
        queryParams.startDate = startDate;
      }
      if (endDate !== undefined) {
        queryParams.endDate = endDate;
      }
      if (page > 0) {
        queryParams.offset = String(offset);
        queryParams.limit = String(TRANSACTION_PAGE_LIMIT);
      }

      const { bodyText } = await this.requestJson({
        method: 'GET',
        path: `/api/v1/accounts/${encodeURIComponent(cleanAccountId)}/transactions`,
        queryParams,
        userSecret: auth.userSecret,
      });

      const parsed = this.parseJsonPayload(bodyText, 'getAccountActivities');
      let items: unknown[];
      let totalCount: number | null = null;
      if (Array.isArray(parsed)) {
        items = parsed;
      } else {
        const obj = asOptionalPlainObject(parsed);
        if (obj && Array.isArray(obj.data)) {
          items = obj.data;
          const pagination = asOptionalPlainObject(obj.pagination);
          if (
            pagination &&
            typeof pagination.total === 'number' &&
            Number.isFinite(pagination.total)
          ) {
            totalCount = pagination.total;
          }
        } else {
          throw new SnapTradeUpstreamError(
            'SnapTrade getAccountActivities response must be a JSON array or { data: [...] }',
          );
        }
      }

      for (const item of items) {
        allActivities.push(parseActivity(item));
      }

      offset += items.length;
      if (items.length === 0 || totalCount === null || offset >= totalCount) {
        break;
      }
    }

    return allActivities;
  }
}
