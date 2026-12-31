import { isIP } from 'node:net';
import { redactUrlCredentials } from '../crypto-secrets.js';
import { Decimal, HUNDRED, roundCents } from '../decimal.js';

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_TEMPORARY_REDIRECTS = 6;
const DEFAULT_REDIRECT_DELAY_MS = 1_000;
const MAX_RETRY_AFTER_MS = 10_000;
const ERROR_BODY_PREVIEW_BYTES = 4096;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const AUTHORITY_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\/([^/?#]*)/;
const IPV4_MAPPED_HEX_RE = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;
const IPV4_MAPPED_DOTTED_RE = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;

export class SimpleFinValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SimpleFinValidationError';
  }
}

export class SimpleFinUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SimpleFinUpstreamError';
  }
}

export class SimpleFinTimeoutError extends SimpleFinUpstreamError {
  readonly isTimeout = true;

  constructor(message = 'SimpleFIN request timed out') {
    super(message);
    this.name = 'SimpleFinTimeoutError';
  }
}

export interface SimpleFinTransactionPayload {
  id: string;
  postedUnix: number | null;
  postedDate: string;
  transactedAtUnix: number | null;
  amountCents: number;
  description: string;
  payee: string;
  memo: string;
  pending: boolean;
  extra: Record<string, unknown>;
}

export interface SimpleFinHoldingPayload {
  id: string;
  symbol: string;
  description: string;
  currency: string;
  shares: string;
  marketValueCents: number;
  costBasisCents: number | null;
  purchasePriceCents: number | null;
  createdUnix: number | null;
}

export interface SimpleFinAccountPayload {
  id: string;
  name: string;
  currency: string;
  org: {
    id: string;
    name: string;
    domain: string;
    url: string;
    sfinUrl: string;
  };
  balanceCents: number;
  availableBalanceCents: number | null;
  balanceDateUnix: number | null;
  accountNumberLast4: string;
  accountTypeRaw: string;
  transactions: SimpleFinTransactionPayload[];
  holdings: SimpleFinHoldingPayload[];
  extra: Record<string, unknown>;
}

export interface SimpleFinFetchResult {
  errors: string[];
  accounts: SimpleFinAccountPayload[];
}

export interface SimpleFinClientOptions {
  allowedHosts: readonly string[];
  allowHttpForTests?: boolean;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxTemporaryRedirects?: number;
  redirectDelayMs?: number;
}

interface SecretRedactionHints {
  username?: string;
  password?: string;
  basicToken?: string;
}

function sanitizeErrorText(text: string, hints?: SecretRedactionHints): string {
  let cleaned = redactUrlCredentials(String(text)).trim().split(/\s+/).join(' ');

  if (hints) {
    const candidates = new Set<string>();
    if (hints.basicToken) {
      candidates.add(hints.basicToken);
    }
    if (hints.username && hints.password) {
      candidates.add(`${hints.username}:${hints.password}`);
      candidates.add(`${encodeURIComponent(hints.username)}:${encodeURIComponent(hints.password)}`);
    }
    if (hints.password && hints.password.length >= 4) {
      candidates.add(hints.password);
      candidates.add(encodeURIComponent(hints.password));
    }
    if (hints.username && hints.username.length >= 4) {
      candidates.add(hints.username);
      candidates.add(encodeURIComponent(hints.username));
    }
    const sorted = Array.from(candidates)
      .filter((item) => item.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      cleaned = cleaned.split(secret).join('[REDACTED]');
    }
  }

  return cleaned.slice(0, 400);
}

function parseRetryAfterMs(headerValue: string | null, fallbackMs: number): number {
  if (!headerValue) {
    return fallbackMs;
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(secs * 1000, MAX_RETRY_AFTER_MS);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.max(0, dateMs - Date.now());
    return Math.min(delta, MAX_RETRY_AFTER_MS);
  }
  return fallbackMs;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseFiniteDecimal(rawAmount: unknown, fieldName: string): InstanceType<typeof Decimal> {
  if (typeof rawAmount === 'boolean' || rawAmount === null || rawAmount === undefined) {
    throw new SimpleFinValidationError(`${fieldName} is not a valid decimal`);
  }
  if (typeof rawAmount === 'number' && !Number.isFinite(rawAmount)) {
    throw new SimpleFinValidationError(`${fieldName} must be finite`);
  }
  const str = typeof rawAmount === 'string' ? rawAmount.trim() : String(rawAmount).trim();
  if (!str) {
    throw new SimpleFinValidationError(`${fieldName} must not be empty`);
  }
  try {
    const dec = new Decimal(str);
    if (!dec.isFinite()) {
      throw new SimpleFinValidationError(`${fieldName} must be finite`);
    }
    return dec;
  } catch (err) {
    if (err instanceof SimpleFinValidationError) {
      throw err;
    }
    throw new SimpleFinValidationError(`${fieldName} is not a valid decimal`);
  }
}

/**
 * Convert a decimal dollar balance from SimpleFIN into integer cents using Decimal arithmetic.
 * When `isLiability` is true, positive magnitudes are negated so liabilities remain <= 0.
 */
export function normalizeSignedBalanceCents(
  rawAmount: string | number,
  isLiability: boolean,
): number {
  const dec = parseFiniteDecimal(rawAmount, 'balance');
  const cents = roundCents(dec.mul(HUNDRED));
  if (isLiability && cents > 0) {
    return -cents;
  }
  return cents === 0 ? 0 : cents;
}

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function ipv4Octets(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      return null;
    }
    const val = Number.parseInt(part, 10);
    if (val < 0 || val > 255) {
      return null;
    }
    octets.push(val);
  }
  return octets;
}

function isLoopbackIpv4(octets: number[]): boolean {
  return octets[0] === 127;
}

function isDisallowedIpv4(octets: number[], allowLoopback: boolean): boolean {
  const [a, b, c] = octets as [number, number, number, number];
  if (isLoopbackIpv4(octets)) {
    return !allowLoopback;
  }
  if (a === 0) return true; // 0.0.0.0/8 current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function isDisallowedIp(bareHost: string, allowLoopback: boolean): boolean {
  const family = isIP(bareHost);
  if (family === 4) {
    const octets = ipv4Octets(bareHost);
    return octets === null || isDisallowedIpv4(octets, allowLoopback);
  }
  if (family === 6) {
    const lower = bareHost.toLowerCase();
    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') {
      return !allowLoopback;
    }
    if (lower === '::' || lower === '0:0:0:0:0:0:0:0') {
      return true;
    }
    const dottedMatch = IPV4_MAPPED_DOTTED_RE.exec(lower);
    if (dottedMatch) {
      const octets = ipv4Octets(dottedMatch[1]!);
      return octets === null || isDisallowedIpv4(octets, allowLoopback);
    }
    const hexMatch = IPV4_MAPPED_HEX_RE.exec(lower);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      const octets = [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
      return isDisallowedIpv4(octets, allowLoopback);
    }
    const firstHextet = lower.split(':')[0] ?? '';
    if (
      firstHextet.startsWith('fc') ||
      firstHextet.startsWith('fd') ||
      firstHextet.startsWith('fe8') ||
      firstHextet.startsWith('fe9') ||
      firstHextet.startsWith('fea') ||
      firstHextet.startsWith('feb') ||
      firstHextet.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return false;
}

function isLoopbackHost(bareHost: string): boolean {
  const lower = bareHost.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

function decodeStrictBase64Utf8(token: string): string {
  if (typeof token !== 'string') {
    throw new SimpleFinValidationError('SimpleFIN setup token must be a valid string');
  }
  const trimmed = token.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new SimpleFinValidationError('SimpleFIN setup token must be a valid string');
  }
  if (!trimmed || trimmed.length % 4 !== 0 || !STRICT_BASE64_RE.test(trimmed)) {
    throw new SimpleFinValidationError('SimpleFIN setup token is not valid base64');
  }
  const decodedBytes = Buffer.from(trimmed, 'base64');
  if (decodedBytes.length === 0 || decodedBytes.toString('base64') !== trimmed) {
    throw new SimpleFinValidationError('SimpleFIN setup token contains malformed base64');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(decodedBytes).trim();
  } catch {
    throw new SimpleFinValidationError('SimpleFIN setup token does not decode to valid UTF-8');
  }
}

async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  hints?: SecretRedactionHints,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw new SimpleFinTimeoutError('SimpleFIN request timed out');
  }

  const rawContentLength = response.headers.get('content-length');
  if (rawContentLength !== null && /^\d+$/.test(rawContentLength.trim())) {
    if (Number(rawContentLength.trim()) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new SimpleFinUpstreamError('SimpleFIN response exceeded maximum size limit');
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (signal?.aborted) {
          throw new SimpleFinTimeoutError('SimpleFIN request timed out');
        }
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new SimpleFinUpstreamError('SimpleFIN response exceeded maximum size limit');
          }
          chunks.push(value);
        }
      }
    } catch (err) {
      if (err instanceof SimpleFinUpstreamError) {
        throw err;
      }
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new SimpleFinTimeoutError('SimpleFIN request timed out');
      }
      const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err), hints);
      throw new SimpleFinUpstreamError(`Failed reading SimpleFIN response: ${msg}`);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  }

  const text = await response.text();
  if (signal?.aborted) {
    throw new SimpleFinTimeoutError('SimpleFIN request timed out');
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new SimpleFinUpstreamError('SimpleFIN response exceeded maximum size limit');
  }
  return text;
}

async function readErrorDetail(response: Response, hints?: SecretRedactionHints): Promise<string> {
  try {
    const reader = response.body?.getReader();
    if (!reader) {
      return '';
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < ERROR_BODY_PREVIEW_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const remaining = ERROR_BODY_PREVIEW_BYTES - total;
          chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
          total += value.byteLength;
        }
      }
      await reader.cancel().catch(() => {});
    } finally {
      reader.releaseLock();
    }
    const rawText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    return sanitizeErrorText(rawText, hints);
  } catch {
    return '';
  }
}

function asPlainObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SimpleFinUpstreamError(`SimpleFIN ${context} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function optionalTrimmedString(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  return '';
}

function optionalUnixSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  return null;
}

function unixSecondsToIsoDate(unixSec: number | null): string {
  const effectiveSec = unixSec ?? Math.floor(Date.now() / 1000);
  return new Date(effectiveSec * 1000).toISOString().slice(0, 10);
}

function parseOptionalCents(value: unknown, fieldName: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }
  try {
    const dec = parseFiniteDecimal(value, fieldName);
    return roundCents(dec.mul(HUNDRED));
  } catch {
    throw new SimpleFinUpstreamError(`SimpleFIN payload has invalid ${fieldName}`);
  }
}

function parseRequiredCents(value: unknown, fieldName: string): number {
  try {
    const dec = parseFiniteDecimal(value, fieldName);
    return roundCents(dec.mul(HUNDRED));
  } catch {
    throw new SimpleFinUpstreamError(`SimpleFIN payload has invalid ${fieldName}`);
  }
}

function parseSharesString(value: unknown): string {
  if (value === null || value === undefined) {
    return '0';
  }
  try {
    const dec = parseFiniteDecimal(value, 'shares');
    return dec.toFixed();
  } catch {
    throw new SimpleFinUpstreamError('SimpleFIN holding has invalid shares value');
  }
}

function extractAccountLast4(
  rawAccount: Record<string, unknown>,
  extra: Record<string, unknown>,
): string {
  const candidates = [
    extra['account-number'],
    extra.account_number,
    extra.accountNumber,
    rawAccount['account-number'],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const digits = candidate.replace(/\D/g, '');
      if (digits.length >= 4) {
        return digits.slice(-4);
      }
    }
  }

  // SimpleFIN Bridge commonly embeds trailing last-4 digits inside account.name,
  // e.g. "Individual - TOD (7434)", "Citi Custom Cash® Card-4838", "Checking ****9156".
  const name = optionalTrimmedString(rawAccount.name);
  if (name) {
    const parenMatch = /\((\d{4})\)\s*$/.exec(name);
    if (parenMatch?.[1]) {
      return parenMatch[1];
    }
    const maskedMatch = /(?:\*{2,}|x{2,}|•{2,})(\d{4})\b/i.exec(name);
    if (maskedMatch?.[1]) {
      return maskedMatch[1];
    }
    const dashMatch = /-(\d{4})\s*$/.exec(name);
    if (dashMatch?.[1]) {
      return dashMatch[1];
    }
  }

  return '';
}

function parseTransaction(raw: unknown): SimpleFinTransactionPayload {
  const obj = asPlainObject(raw, 'transaction');
  const id = optionalTrimmedString(obj.id);
  if (!id) {
    throw new SimpleFinUpstreamError('SimpleFIN transaction is missing id');
  }
  const postedUnix = optionalUnixSeconds(obj.posted);
  const transactedAtUnix = optionalUnixSeconds(obj.transacted_at ?? obj['transacted-at']);
  const amountCents = parseRequiredCents(obj.amount, 'transaction.amount');
  const extra =
    obj.extra && typeof obj.extra === 'object' && !Array.isArray(obj.extra)
      ? (obj.extra as Record<string, unknown>)
      : {};

  return {
    id,
    postedUnix,
    postedDate: unixSecondsToIsoDate(postedUnix ?? transactedAtUnix),
    transactedAtUnix,
    amountCents,
    description: optionalTrimmedString(obj.description),
    payee: optionalTrimmedString(obj.payee),
    memo: optionalTrimmedString(obj.memo),
    pending: obj.pending === true || obj.posted === 0,
    extra,
  };
}

function parseHolding(raw: unknown, index: number): SimpleFinHoldingPayload {
  const obj = asPlainObject(raw, 'holding');
  const symbol = optionalTrimmedString(obj.symbol).toUpperCase();
  const id = optionalTrimmedString(obj.id) || symbol || `holding-${index}`;
  const currency = (optionalTrimmedString(obj.currency) || 'USD').toUpperCase();
  const marketValueCents =
    obj.market_value !== undefined || obj['market-value'] !== undefined
      ? parseRequiredCents(obj.market_value ?? obj['market-value'], 'holding.market_value')
      : 0;

  return {
    id,
    symbol,
    description: optionalTrimmedString(obj.description),
    currency,
    shares: parseSharesString(obj.shares),
    marketValueCents,
    costBasisCents: parseOptionalCents(obj.cost_basis ?? obj['cost-basis'], 'holding.cost_basis'),
    purchasePriceCents: parseOptionalCents(
      obj.purchase_price ?? obj['purchase-price'],
      'holding.purchase_price',
    ),
    createdUnix: optionalUnixSeconds(obj.created),
  };
}

function parseAccount(raw: unknown): SimpleFinAccountPayload {
  const obj = asPlainObject(raw, 'account');
  const id = optionalTrimmedString(obj.id);
  if (!id) {
    throw new SimpleFinUpstreamError('SimpleFIN account is missing id');
  }
  const orgObj =
    obj.org && typeof obj.org === 'object' && !Array.isArray(obj.org)
      ? (obj.org as Record<string, unknown>)
      : {};
  const extra =
    obj.extra && typeof obj.extra === 'object' && !Array.isArray(obj.extra)
      ? (obj.extra as Record<string, unknown>)
      : {};

  let transactions: SimpleFinTransactionPayload[] = [];
  if (obj.transactions !== undefined) {
    if (!Array.isArray(obj.transactions)) {
      throw new SimpleFinUpstreamError('SimpleFIN account transactions must be an array');
    }
    transactions = obj.transactions.map((tx) => parseTransaction(tx));
  }

  let holdings: SimpleFinHoldingPayload[] = [];
  if (obj.holdings !== undefined) {
    if (!Array.isArray(obj.holdings)) {
      throw new SimpleFinUpstreamError('SimpleFIN account holdings must be an array');
    }
    holdings = obj.holdings.map((h, idx) => parseHolding(h, idx));
  }

  const orgName =
    optionalTrimmedString(orgObj.name) ||
    optionalTrimmedString(orgObj.domain) ||
    optionalTrimmedString(orgObj.id);

  return {
    id,
    name: optionalTrimmedString(obj.name),
    currency: (optionalTrimmedString(obj.currency) || 'USD').toUpperCase(),
    org: {
      id: optionalTrimmedString(orgObj.id),
      name: orgName,
      domain: optionalTrimmedString(orgObj.domain),
      url: optionalTrimmedString(orgObj.url),
      sfinUrl: optionalTrimmedString(orgObj['sfin-url']),
    },
    balanceCents: parseRequiredCents(obj.balance, 'account.balance'),
    availableBalanceCents: parseOptionalCents(
      obj['available-balance'] ?? obj.available_balance,
      'account.available-balance',
    ),
    balanceDateUnix: optionalUnixSeconds(obj['balance-date'] ?? obj.balance_date),
    accountNumberLast4: extractAccountLast4(obj, extra),
    accountTypeRaw: optionalTrimmedString(extra['account-type'] ?? extra.type ?? obj.type),
    transactions,
    holdings,
    extra,
  };
}

/**
 * Hardened SimpleFIN Bridge client with strict SSRF, credential redaction, redirect,
 * timeout, and response size protections.
 */
export class SimpleFinClient {
  private readonly allowedHosts: Set<string>;

  private readonly allowHttpForTests: boolean;

  private readonly fetchFn: typeof fetch;

  private readonly timeoutMs: number;

  private readonly maxResponseBytes: number;

  private readonly maxTemporaryRedirects: number;

  private readonly redirectDelayMs: number;

  constructor(opts: SimpleFinClientOptions) {
    if (!Array.isArray(opts.allowedHosts) || opts.allowedHosts.length === 0) {
      throw new SimpleFinValidationError('allowedHosts must contain at least one host');
    }
    const normalizedHosts = new Set<string>();
    for (const rawHost of opts.allowedHosts) {
      if (typeof rawHost !== 'string') {
        throw new SimpleFinValidationError('allowedHosts entries must be strings');
      }
      const cleaned = rawHost.trim().toLowerCase();
      if (
        !cleaned ||
        cleaned.includes('://') ||
        cleaned.includes('/') ||
        cleaned.includes('?') ||
        cleaned.includes('#') ||
        cleaned.includes('@') ||
        WHITESPACE_RE.test(cleaned)
      ) {
        throw new SimpleFinValidationError(`Invalid allowed host entry: ${rawHost}`);
      }
      normalizedHosts.add(cleaned);
    }

    this.allowedHosts = normalizedHosts;
    this.allowHttpForTests = opts.allowHttpForTests === true;
    this.fetchFn = opts.fetchFn ?? fetch;

    const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
      throw new SimpleFinValidationError('timeoutMs must be a positive finite number');
    }
    this.timeoutMs = timeout;

    const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new SimpleFinValidationError('maxResponseBytes must be a positive safe integer');
    }
    this.maxResponseBytes = maxBytes;

    const maxRedirects = opts.maxTemporaryRedirects ?? DEFAULT_MAX_TEMPORARY_REDIRECTS;
    if (
      typeof maxRedirects !== 'number' ||
      !Number.isSafeInteger(maxRedirects) ||
      maxRedirects < 0 ||
      maxRedirects > 20
    ) {
      throw new SimpleFinValidationError(
        'maxTemporaryRedirects must be an integer between 0 and 20',
      );
    }
    this.maxTemporaryRedirects = maxRedirects;

    const redirectDelay = opts.redirectDelayMs ?? DEFAULT_REDIRECT_DELAY_MS;
    if (
      typeof redirectDelay !== 'number' ||
      !Number.isFinite(redirectDelay) ||
      redirectDelay < 0 ||
      redirectDelay > MAX_RETRY_AFTER_MS
    ) {
      throw new SimpleFinValidationError(
        `redirectDelayMs must be between 0 and ${MAX_RETRY_AFTER_MS}`,
      );
    }
    this.redirectDelayMs = redirectDelay;
  }

  private validateAndParseUrl(
    rawUrl: string,
    opts: { requireBasicAuth: boolean; label: string },
  ): URL {
    if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) {
      throw new SimpleFinValidationError(`${opts.label} must be a valid URL string`);
    }
    const trimmed = rawUrl.trim();
    if (!trimmed || WHITESPACE_RE.test(trimmed)) {
      throw new SimpleFinValidationError(`${opts.label} must be a valid non-empty URL`);
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new SimpleFinValidationError(`${opts.label} is not a valid URL`);
    }

    const scheme = parsed.protocol.toLowerCase();
    const allowedSchemes = this.allowHttpForTests ? ['https:', 'http:'] : ['https:'];
    if (!allowedSchemes.includes(scheme)) {
      throw new SimpleFinValidationError(
        `${opts.label} must use ${this.allowHttpForTests ? 'HTTPS/HTTP' : 'HTTPS'} scheme`,
      );
    }

    if (opts.requireBasicAuth) {
      if (!parsed.username || !parsed.password) {
        throw new SimpleFinValidationError(`${opts.label} must include Basic Auth credentials`);
      }
    } else {
      const authorityMatch = AUTHORITY_RE.exec(trimmed);
      if (
        parsed.username !== '' ||
        parsed.password !== '' ||
        (authorityMatch && authorityMatch[1]?.includes('@'))
      ) {
        throw new SimpleFinValidationError(`${opts.label} must not contain userinfo`);
      }
    }

    const bareHost = stripIpv6Brackets(parsed.hostname.toLowerCase());
    if (!bareHost || bareHost.endsWith('.')) {
      throw new SimpleFinValidationError(`${opts.label} must contain a valid hostname`);
    }

    if (
      bareHost === 'localhost' ||
      bareHost.endsWith('.localhost') ||
      bareHost.endsWith('.local') ||
      bareHost.endsWith('.internal')
    ) {
      if (!(
        this.allowHttpForTests &&
        bareHost === 'localhost' &&
        this.allowedHosts.has('localhost')
      )) {
        throw new SimpleFinValidationError(`${opts.label} host is not allowed`);
      }
    }

    const allowLoopbackInTests = this.allowHttpForTests && isLoopbackHost(bareHost);
    if (isDisallowedIp(bareHost, allowLoopbackInTests)) {
      throw new SimpleFinValidationError(`${opts.label} resolves to a disallowed IP address`);
    }

    const hostOnlyAllowed = this.allowedHosts.has(bareHost);
    const hostPortAllowed = this.allowedHosts.has(parsed.host.toLowerCase());
    if (!hostOnlyAllowed && !hostPortAllowed) {
      throw new SimpleFinValidationError(`${opts.label} host is not in SIMPLEFIN_ALLOWED_HOSTS`);
    }

    if (parsed.port !== '') {
      const portPermitted =
        this.allowHttpForTests && (hostPortAllowed || (allowLoopbackInTests && hostOnlyAllowed));
      if (!portPermitted) {
        throw new SimpleFinValidationError(`${opts.label} contains an unexpected port`);
      }
    }

    return parsed;
  }

  private resolveSafeSameOriginRedirect(
    locationHeader: string | null,
    currentUrl: URL,
    initialOrigin: string,
  ): URL {
    if (!locationHeader || CONTROL_CHAR_RE.test(locationHeader)) {
      throw new SimpleFinUpstreamError(
        'SimpleFIN request received HTTP 307 redirect without a valid Location header',
      );
    }
    const trimmed = locationHeader.trim();
    if (!trimmed || WHITESPACE_RE.test(trimmed)) {
      throw new SimpleFinUpstreamError(
        'SimpleFIN request received HTTP 307 redirect without a valid Location header',
      );
    }

    let resolved: URL;
    try {
      resolved = new URL(trimmed, currentUrl);
    } catch {
      throw new SimpleFinUpstreamError(
        'SimpleFIN request received HTTP 307 redirect with an invalid Location URL',
      );
    }
    resolved.hash = '';

    // Re-run full SSRF, scheme, userinfo, IP, port, and allowed-host checks on the redirect target.
    let validated: URL;
    try {
      validated = this.validateAndParseUrl(resolved.toString(), {
        requireBasicAuth: false,
        label: 'SimpleFIN redirect target',
      });
    } catch {
      throw new SimpleFinUpstreamError(
        'SimpleFIN request received HTTP 307 redirect to a disallowed target',
      );
    }

    // Strict same-origin enforcement prevents leaking Basic Auth credentials across hosts/ports/schemes.
    if (validated.origin !== initialOrigin) {
      throw new SimpleFinUpstreamError('SimpleFIN request received cross-origin HTTP 307 redirect');
    }

    return validated;
  }

  private async executeFetch(
    cleanUrl: string,
    init: RequestInit,
    hints?: SecretRedactionHints,
    opts?: { allowSameOrigin307?: boolean },
  ): Promise<string> {
    const initialUrl = new URL(cleanUrl);
    let currentUrl = initialUrl;

    for (let hop = 0; hop <= this.maxTemporaryRedirects; hop += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let nextRedirectUrl: URL | null = null;
      let redirectDelay = 0;

      try {
        const response = await this.fetchFn(currentUrl.toString(), {
          ...init,
          redirect: 'manual',
          signal: controller.signal,
        });

        if (response.status === 307 && opts?.allowSameOrigin307 === true) {
          const retryAfterHeader = response.headers.get('retry-after');
          const locationHeader = response.headers.get('location');
          await response.body?.cancel().catch(() => {});

          if (hop >= this.maxTemporaryRedirects) {
            throw new SimpleFinTimeoutError(
              'SimpleFIN request timed out after too many temporary redirects (HTTP 307)',
            );
          }

          nextRedirectUrl = this.resolveSafeSameOriginRedirect(
            locationHeader,
            currentUrl,
            initialUrl.origin,
          );
          redirectDelay = parseRetryAfterMs(retryAfterHeader, this.redirectDelayMs);
        } else if (
          response.redirected ||
          response.type === 'opaqueredirect' ||
          (response.status >= 300 && response.status < 400)
        ) {
          await response.body?.cancel().catch(() => {});
          throw new SimpleFinUpstreamError(
            `SimpleFIN request received unexpected redirect (HTTP ${response.status})`,
          );
        } else if (!response.ok) {
          const detail = await readErrorDetail(response, hints);
          const suffix = detail ? `: ${detail}` : '';
          throw new SimpleFinUpstreamError(
            `SimpleFIN upstream returned HTTP ${response.status}${suffix}`,
          );
        } else {
          return await readResponseTextWithLimit(
            response,
            this.maxResponseBytes,
            hints,
            controller.signal,
          );
        }
      } catch (err) {
        if (err instanceof SimpleFinUpstreamError || err instanceof SimpleFinValidationError) {
          throw err;
        }
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw new SimpleFinTimeoutError('SimpleFIN request timed out');
        }
        const message = sanitizeErrorText(err instanceof Error ? err.message : String(err), hints);
        throw new SimpleFinUpstreamError(`SimpleFIN request failed: ${message}`);
      } finally {
        clearTimeout(timer);
      }

      if (nextRedirectUrl) {
        if (redirectDelay > 0) {
          await sleepMs(redirectDelay);
        }
        currentUrl = nextRedirectUrl;
      }
    }

    throw new SimpleFinTimeoutError(
      'SimpleFIN request timed out after too many temporary redirects (HTTP 307)',
    );
  }

  /**
   * Decode a base64 SimpleFIN Setup Token, POST to the validated claim URL without redirects,
   * and validate the returned SimpleFIN Access URL.
   */
  async claimSetupToken(setupToken: string): Promise<string> {
    const claimUrlRaw = decodeStrictBase64Utf8(setupToken);
    const claimUrl = this.validateAndParseUrl(claimUrlRaw, {
      requireBasicAuth: false,
      label: 'SimpleFIN claim URL',
    });

    const responseText = await this.executeFetch(claimUrl.toString(), {
      method: 'POST',
    });

    const accessUrlRaw = responseText.trim();
    if (!accessUrlRaw) {
      throw new SimpleFinUpstreamError('SimpleFIN claim endpoint returned an empty Access URL');
    }

    const validatedAccess = this.validateAndParseUrl(accessUrlRaw, {
      requireBasicAuth: true,
      label: 'SimpleFIN Access URL',
    });

    return validatedAccess.toString();
  }

  /**
   * Fetch accounts, holdings, transactions, and non-fatal errors from a SimpleFIN Access URL.
   * Strips Basic Auth from the URL before invoking fetch() and sends an Authorization header.
   */
  async fetchAccounts(
    accessUrl: string,
    opts?: { startDateUnix?: number; includePending?: boolean; balancesOnly?: boolean },
  ): Promise<SimpleFinFetchResult> {
    const parsedAccess = this.validateAndParseUrl(accessUrl, {
      requireBasicAuth: true,
      label: 'SimpleFIN Access URL',
    });

    let username: string;
    let password: string;
    try {
      username = decodeURIComponent(parsedAccess.username);
      password = decodeURIComponent(parsedAccess.password);
    } catch {
      throw new SimpleFinValidationError('SimpleFIN Access URL has malformed Basic Auth encoding');
    }

    const basicToken = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
    const redactionHints: SecretRedactionHints = { username, password, basicToken };

    const cleanUrl = new URL(parsedAccess.toString());
    cleanUrl.username = '';
    cleanUrl.password = '';
    cleanUrl.search = '';
    cleanUrl.hash = '';
    const basePath = cleanUrl.pathname.replace(/\/+$/, '');
    cleanUrl.pathname = `${basePath}/accounts`;

    if (opts?.balancesOnly === true) {
      cleanUrl.searchParams.set('balances-only', '1');
    } else {
      if (opts?.startDateUnix !== undefined) {
        if (
          typeof opts.startDateUnix !== 'number' ||
          !Number.isSafeInteger(opts.startDateUnix) ||
          opts.startDateUnix < 0
        ) {
          throw new SimpleFinValidationError('startDateUnix must be a non-negative integer');
        }
        cleanUrl.searchParams.set('start-date', String(opts.startDateUnix));
      }

      const includePending = opts?.includePending ?? true;
      if (includePending) {
        cleanUrl.searchParams.set('pending', '1');
      }
    }

    const rawBody = await this.executeFetch(
      cleanUrl.toString(),
      {
        method: 'GET',
        headers: {
          Authorization: `Basic ${basicToken}`,
          Accept: 'application/json',
        },
      },
      redactionHints,
      { allowSameOrigin307: true },
    );

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      throw new SimpleFinUpstreamError('SimpleFIN upstream returned invalid JSON');
    }

    const payload = asPlainObject(parsedJson, 'response');
    let errors: string[] = [];
    if (payload.errors !== undefined) {
      if (!Array.isArray(payload.errors)) {
        throw new SimpleFinUpstreamError('SimpleFIN response errors field must be an array');
      }
      errors = payload.errors
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => sanitizeErrorText(entry, redactionHints));
    }

    if (!Array.isArray(payload.accounts)) {
      throw new SimpleFinUpstreamError('SimpleFIN response missing accounts array');
    }

    const accounts = payload.accounts.map((item) => parseAccount(item));
    return { errors, accounts };
  }
}
