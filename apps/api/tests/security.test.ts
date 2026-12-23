import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PdfTable } from '@w2fu/shared';
import {
  buildHtmlCspHeader,
  SECURITY_HEADERS,
  SESSION_COOKIE_NAME,
  SlidingWindowRateLimiter,
  constantTimeEquals,
  generateCspNonce,
  generateToken,
  hashPassword,
  hashToken,
  maskPii,
  maskPiiInTables,
  sessionCookieName,
  validatePasswordPolicy,
  verifyPassword,
} from '../src/security.js';

const PYTHON_ARGON2ID_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$A6EP2ItQ02aOdBsGlw6zsQ$gAWTeCEGVY40A1YxPBotlMoCVCAxyJ7QdpmqBFYbGxw';

describe('Security Tests', () => {
  it('enforces 12-char minimum password policy and allows long special characters', () => {
    assert.throws(() => validatePasswordPolicy(''), Error);
    assert.throws(() => validatePasswordPolicy('short12345!'), Error);
    validatePasswordPolicy('a'.repeat(12));
    validatePasswordPolicy('x!@# '.repeat(40)); // 200 chars allowed
    validatePasswordPolicy('pässwörd-🔐-'.repeat(15));
  });

  it('hashes and verifies Argon2id passwords including Python argon2-cffi hashes', async () => {
    assert.equal(await verifyPassword(PYTHON_ARGON2ID_HASH, 'test-password-1234'), true);
    assert.equal(await verifyPassword(PYTHON_ARGON2ID_HASH, 'wrong-password-1234'), false);

    const h = await hashPassword('correct-horse-battery-staple!');
    assert.ok(h.startsWith('$argon2id$'));
    assert.equal(await verifyPassword(h, 'correct-horse-battery-staple!'), true);
    assert.equal(await verifyPassword(h, 'wrong-password-12345'), false);
    assert.equal(await verifyPassword('not-a-valid-hash', 'correct-horse-battery-staple!'), false);
    assert.equal(await verifyPassword('', 'correct-horse-battery-staple!'), false);

    const longPw = `${'a'.repeat(140)}Z`;
    const longHash = await hashPassword(longPw);
    assert.equal(await verifyPassword(longHash, longPw), true);
    assert.equal(await verifyPassword(longHash, `${'a'.repeat(140)}X`), false);
  });

  it('generates tokens, hashes tokens, and compares in constant time', () => {
    const t1 = generateToken();
    const t2 = generateToken();
    assert.notEqual(t1, t2);
    assert.ok(t1.length >= 40);

    const digest = hashToken(t1);
    assert.equal(digest.length, 64);
    assert.equal(digest, hashToken(t1));
    assert.notEqual(digest, t1);
    assert.notEqual(digest, hashToken(t2));

    assert.equal(constantTimeEquals('abc123', 'abc123'), true);
    assert.equal(constantTimeEquals('abc123', 'abc124'), false);
    assert.equal(constantTimeEquals('päss', 'päss'), true);
    assert.equal(constantTimeEquals('päss', 'pass'), false);
  });

  it('masks SSNs and account numbers while keeping dollars and dates', () => {
    const sample = 'SSN: 123-45-6789 Acct 987654321012 Date 2026-04-15 Gross $12,345.67';
    const masked = maskPii(sample);
    assert.ok(!masked.includes('123-45-6789'));
    assert.ok(masked.includes('***-**-6789'));
    assert.ok(!masked.includes('987654321012'));
    assert.ok(masked.includes('****1012'));
    assert.ok(masked.includes('2026-04-15'));
    assert.ok(masked.includes('$12,345.67'));
  });

  it('handles spaced SSNs, grouped accounts, and preserves non-PII numbers', () => {
    const sample =
      'SSN2 987 65 4321 | Card 1234-5678-9012-3456 | ' +
      'Acct 1234 5678 9012 | Routing 021000021. | ' +
      'Pair 123456-789012 | ' +
      'Date 04/15/2026 | Date2 04-15-2026 | Span 2025-2026 | Years 2025 2026 | ' +
      'Amt 12345.67 | BigAmt $1,234,567.89 | DecAmt 12345678.90 | ' +
      'Zip 94105 | Zip4 94105-1234 | Short 1234567';
    const masked = maskPii(sample);
    assert.ok(masked.includes('***-**-4321'));
    assert.ok(masked.includes('****3456'));
    assert.ok(masked.includes('****9012'));
    assert.ok(masked.includes('****0021.'));
    assert.ok(!masked.includes('987 65 4321'));
    assert.ok(!masked.includes('1234-5678-9012-3456'));
    assert.ok(!masked.includes('1234 5678 9012'));
    assert.ok(!masked.includes('021000021'));
    assert.ok(!masked.includes('123456-789012'));

    for (const preserved of [
      '04/15/2026',
      '04-15-2026',
      '2025-2026',
      '2025 2026',
      '12345.67',
      '$1,234,567.89',
      '12345678.90',
      '94105',
      '94105-1234',
      '1234567',
    ]) {
      assert.ok(masked.includes(preserved), `Missing preserved string: ${preserved}`);
    }

    assert.equal(maskPii(masked), masked);
    assert.equal(maskPii('$12345678'), '$12345678');
    assert.equal(maskPii('12345678901234567'), '12345678901234567');
    assert.equal(maskPii(''), '');
  });

  it('masks PII in tables while preserving structure and null cells', () => {
    const tables: PdfTable[] = [
      [
        ['SSN', 'Account', 'Wages', null],
        ['123-45-6789', '987654321012', '$12,345.67', null],
      ],
    ];
    const masked = maskPiiInTables(tables);
    assert.deepEqual(masked, [
      [
        ['SSN', 'Account', 'Wages', null],
        ['***-**-6789', '****1012', '$12,345.67', null],
      ],
    ]);
    assert.equal(tables[0]![1]![0], '123-45-6789');
  });

  it('enforces sliding-window rate limits and recovers', () => {
    const rl = new SlidingWindowRateLimiter(2, 60);
    assert.equal(rl.allow('10.0.0.1', 100.0), true);
    assert.equal(rl.allow('10.0.0.1', 110.0), true);
    assert.equal(rl.allow('10.0.0.1', 120.0), false);
    assert.equal(rl.allow('10.0.0.2', 120.0), true);
    assert.equal(rl.allow('10.0.0.1', 160.0), true);
    assert.equal(rl.allow('10.0.0.1', 161.0), false);
    assert.equal(rl.allow('10.0.0.1', 170.0), true);

    assert.throws(() => new SlidingWindowRateLimiter(0, 60), Error);
    assert.throws(() => new SlidingWindowRateLimiter(2, 0), Error);
  });

  it('exposes security headers and session cookie names', () => {
    assert.equal(SESSION_COOKIE_NAME, '__Host-w2fu_session');
    assert.equal(sessionCookieName(true), '__Host-w2fu_session');
    assert.equal(sessionCookieName(false), 'w2fu_session');
    assert.equal(
      SECURITY_HEADERS['Content-Security-Policy'],
      "default-src 'self'; script-src 'self'; style-src 'self'; " +
        "img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; " +
        "base-uri 'self'; form-action 'self'",
    );
    assert.equal(SECURITY_HEADERS['X-Frame-Options'], 'DENY');
    assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');
    assert.equal(SECURITY_HEADERS['Referrer-Policy'], 'no-referrer');
    assert.equal(
      SECURITY_HEADERS['Strict-Transport-Security'],
      'max-age=31536000; includeSubDomains',
    );
    assert.equal(
      SECURITY_HEADERS['Permissions-Policy'],
      'camera=(), microphone=(), geolocation=()',
    );

    const n1 = generateCspNonce();
    const n2 = generateCspNonce();
    assert.ok(n1.length >= 16);
    assert.notEqual(n1, n2);
    const htmlCsp = buildHtmlCspHeader(n1);
    assert.ok(htmlCsp.includes("script-src 'self'"));
    assert.ok(!htmlCsp.includes("script-src 'unsafe-inline'"));
    assert.ok(htmlCsp.includes(`style-src-elem 'self' 'nonce-${n1}'`));
    assert.ok(htmlCsp.includes("font-src 'self'"));
  });
});
