import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';
import type { PdfTable } from '@w2fu/shared';

export const MIN_PASSWORD_LENGTH = 12;

export const SESSION_COOKIE_NAME = '__Host-w2fu_session';

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; " +
    "img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; " +
    "base-uri 'self'; form-action 'self'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/**
 * Generate a 128-bit cryptographic random base64 nonce for per-request CSP style tags.
 */
export function generateCspNonce(): string {
  return randomBytes(16).toString('base64');
}

/**
 * Build the HTML Content-Security-Policy header supporting MUI/Emotion via per-request nonces
 * while keeping script-src strictly 'self' and disallowing external origins.
 */
export function buildHtmlCspHeader(nonce: string): string {
  const safeNonce = String(nonce).replace(/[^A-Za-z0-9+/=]/g, '');
  return (
    "default-src 'self'; " +
    "script-src 'self'; " +
    `style-src 'self' 'nonce-${safeNonce}'; ` +
    `style-src-elem 'self' 'nonce-${safeNonce}'; ` +
    "style-src-attr 'unsafe-inline'; " +
    "font-src 'self'; " +
    "img-src 'self' data:; " +
    "object-src 'none'; " +
    "frame-ancestors 'none'; " +
    "base-uri 'self'; " +
    "form-action 'self'"
  );
}

const SSN_RE = /(?<!\d)(?<!\d-)(\d{3})([- ])(\d{2})\2(\d{4})(?!\2\d)(?!\d)/g;
const MASKED_SSN_RE = /(?:(?:\*{3}|X{3})[- ]?(?:\*{2}|X{2})[- ]?\d{4}|SOC\s+SEC\s+NO\s+\d{4})/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const MASKED_LAST4_RE = /(?:\*{2,}|X{2,})[- ]?[A-Za-z0-9]{4}\b/g;
const ALNUM_ACCOUNT_RE =
  /\b(?:(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z]\d{2}-\d{5,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{7,16})\b/g;
const ACCOUNT_LABEL_RE =
  /((?:Account(?:\s+(?:No\.?|Number|#))?|Direct\s+Dep\s*#|BANK\s+TRANSIT|Chase\s+Account|Employee\s+ID)\s*:?\s*)([A-Za-z0-9*-]{4,24})/gi;
const STREET_ADDRESS_RE =
  /^\s*\d{1,6}\s+[A-Za-z0-9.\s]{2,45}\b(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Drive|Dr|Lane|Ln|Way|Court|Ct)\b.*$/gim;
const CITY_STATE_ZIP_RE = /\b[A-Za-z][A-Za-z\s]{1,25},?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/g;
const GROUPED_ACCOUNT_RE =
  /(?<![\d.$])(?<!\d-)(?<!\d,)(\d{2,8}([- ])\d{2,8}(?:\2\d{2,8})*)(?!\d)(?!-\d)(?!\.\d)(?!,\d)/g;
const ACCOUNT_NUMBER_RE = /(?<![\d.$])(?<!\d,)(\d{8,16})(?!\d)(?!\.\d)(?!,\d)/g;

const EXCLUDED_GROUP_SHAPES = new Set<string>([
  '4,2,2', // YYYY-MM-DD dates
  '2,2,4', // MM-DD-YYYY / DD-MM-YYYY dates
  '3,3,4', // US telephone numbers
]);

/**
 * Return the session cookie name appropriate for HTTPS or local HTTP tests.
 */
export function sessionCookieName(secure: boolean): string {
  return secure ? SESSION_COOKIE_NAME : 'w2fu_session';
}

/**
 * Validate minimum password length without restricting character sets or length >= 128.
 */
export function validatePasswordPolicy(password: string): void {
  if (typeof password !== 'string') {
    throw new Error('Password must be a string');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  }
}

/**
 * Hash a password using Argon2id (64 MiB memory, 3 iterations, 4 lanes, 32-byte hash).
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== 'string') {
    throw new Error('Password must be a string');
  }
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 4,
    hashLength: 32,
  });
}

/**
 * Verify a password against an Argon2id hash, returning false on mismatch or invalid hash.
 */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  if (!passwordHash || typeof passwordHash !== 'string' || typeof password !== 'string') {
    return false;
  }
  try {
    return await argon2.verify(passwordHash, password);
  } catch {
    return false;
  }
}

/**
 * Generate a cryptographically random URL-safe token for sessions or CSRF.
 */
export function generateToken(nbytes = 32): string {
  if (!Number.isInteger(nbytes) || nbytes <= 0) {
    throw new Error('nbytes must be positive');
  }
  return randomBytes(nbytes).toString('base64url');
}

/**
 * Hash a raw bearer/session token with SHA-256 hex for database storage and lookup.
 */
export function hashToken(token: string): string {
  if (typeof token !== 'string') {
    throw new Error('Token must be a string');
  }
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Compare two strings in constant time without failing on non-ASCII characters.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function maskGroupedAccount(raw: string, sep: string): string {
  const groups = raw.split(sep);
  const shapeKey = groups.map((g) => g.length).join(',');
  const digits = groups.join('');
  const totalDigits = digits.length;

  if (totalDigits < 10 || totalDigits > 16) {
    return raw;
  }
  if (groups.length === 2 && sep === ' ') {
    return raw;
  }
  if (EXCLUDED_GROUP_SHAPES.has(shapeKey)) {
    return raw;
  }
  return `****${digits.slice(-4)}`;
}

/**
 * Mask SSNs and unambiguous 8-16 digit account/routing numbers while preserving currency and dates.
 */
export function maskPii(text: string): string {
  if (!text) {
    return text;
  }
  let masked = text.replace(SSN_RE, (_m, _g1, _g2, _g3, last4: string) => `***-**-${last4}`);
  masked = masked.replace(GROUPED_ACCOUNT_RE, (_m, raw: string, sep: string) =>
    maskGroupedAccount(raw, sep),
  );
  masked = masked.replace(ACCOUNT_NUMBER_RE, (_m, digits: string) => `****${digits.slice(-4)}`);
  return masked;
}

/**
 * Return a copy of extracted PDF tables with PII masked in every non-null cell.
 */
export function maskPiiInTables(tables: PdfTable[]): PdfTable[] {
  return tables.map((table) =>
    table.map((row) => row.map((cell) => (cell !== null ? maskPii(cell) : null))),
  );
}

/**
 * Aggressively redact SSNs, account numbers, emails, and addresses before local LLM calls.
 */
export function stripPiiForLlm(text: string): string {
  if (!text) {
    return text;
  }
  let redacted = text.replace(SSN_RE, '[REDACTED_SSN]');
  redacted = redacted.replace(MASKED_SSN_RE, '[REDACTED_SSN]');
  redacted = redacted.replace(EMAIL_RE, '[REDACTED_EMAIL]');
  redacted = redacted.replace(ACCOUNT_LABEL_RE, '$1[REDACTED_ACCOUNT]');
  redacted = redacted.replace(MASKED_LAST4_RE, '[REDACTED_ACCOUNT]');
  redacted = redacted.replace(ALNUM_ACCOUNT_RE, '[REDACTED_ACCOUNT]');
  redacted = redacted.replace(GROUPED_ACCOUNT_RE, (_m, raw: string, sep: string) =>
    maskGroupedAccount(raw, sep).startsWith('****') ? '[REDACTED_ACCOUNT]' : raw,
  );
  redacted = redacted.replace(ACCOUNT_NUMBER_RE, '[REDACTED_ACCOUNT]');
  redacted = redacted.replace(STREET_ADDRESS_RE, '[REDACTED_ADDRESS]');
  redacted = redacted.replace(CITY_STATE_ZIP_RE, '[REDACTED_LOCATION]');
  return redacted;
}

/**
 * In-memory sliding-window rate limiter keyed by client/account identifier.
 */
export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;

  private readonly windowSeconds: number;

  private readonly events = new Map<string, number[]>();

  constructor(maxRequests: number, windowSeconds: number) {
    if (maxRequests <= 0) {
      throw new Error('max_requests must be positive');
    }
    if (windowSeconds <= 0) {
      throw new Error('window_seconds must be positive');
    }
    this.maxRequests = maxRequests;
    this.windowSeconds = Number(windowSeconds);
  }

  /**
   * Record a request if under the sliding-window limit and return whether it is allowed.
   */
  allow(key: string, now?: number): boolean {
    const ts = now === undefined ? performance.now() / 1000 : Number(now);
    const cutoff = ts - this.windowSeconds;

    let bucket = this.events.get(key);
    if (!bucket) {
      bucket = [];
      this.events.set(key, bucket);
    }

    while (bucket.length > 0 && bucket[0]! <= cutoff) {
      bucket.shift();
    }

    if (bucket.length >= this.maxRequests) {
      return false;
    }

    bucket.push(ts);
    return true;
  }
}
