import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  SecretCryptoError,
  decryptSecret,
  encryptSecret,
  parseEncryptionKey,
  redactUrlCredentials,
} from '../src/crypto-secrets.js';

describe('Crypto Secrets Tests', () => {
  it('parseEncryptionKey accepts 64-char hex and 44-char base64 32-byte keys', () => {
    const raw = randomBytes(32);
    const hexLower = raw.toString('hex');
    const hexUpper = hexLower.toUpperCase();
    const b64 = raw.toString('base64');

    assert.equal(hexLower.length, 64);
    assert.equal(b64.length, 44);

    assert.deepEqual(parseEncryptionKey(hexLower), raw);
    assert.deepEqual(parseEncryptionKey(hexUpper), raw);
    assert.deepEqual(parseEncryptionKey(`  ${b64}  `), raw);
  });

  it('parseEncryptionKey rejects missing, short, or malformed keys without echoing input', () => {
    const badInputs: (string | null | undefined)[] = [
      undefined,
      null,
      '',
      '   ',
      'a'.repeat(62),
      'g'.repeat(64),
      randomBytes(16).toString('base64'),
      randomBytes(31).toString('base64'),
      `!${randomBytes(32).toString('base64').slice(1)}`,
    ];

    for (const bad of badInputs) {
      assert.throws(
        () => parseEncryptionKey(bad),
        (err: unknown) => {
          assert.ok(err instanceof SecretCryptoError);
          if (typeof bad === 'string' && bad.trim().length > 0) {
            assert.ok(!err.message.includes(bad.trim()), 'Error message must not echo key');
          }
          return true;
        },
      );
    }
  });

  it('encryptSecret and decryptSecret round-trip JSON credentials with distinct IVs', () => {
    const key = randomBytes(32);
    const plaintext = JSON.stringify({
      accessUrl: 'https://user123:secretpass@bridge.simplefin.org/simplefin',
    });
    const aad = 'connection:42';

    const payload1 = encryptSecret(plaintext, key, aad);
    const payload2 = encryptSecret(plaintext, key, aad);

    assert.notEqual(payload1, payload2);
    const parts1 = payload1.split(':');
    const parts2 = payload2.split(':');
    assert.equal(parts1.length, 4);
    assert.equal(parts1[0], 'v1');
    assert.notEqual(parts1[1], parts2[1], 'IV must be random per call');

    assert.equal(decryptSecret(payload1, key, aad), plaintext);
    assert.equal(decryptSecret(payload2, key, aad), plaintext);
    assert.equal(decryptSecret(encryptSecret('', key, aad), key, aad), '');
  });

  it('decryptSecret rejects tampered ciphertext, tag, IV, wrong key, or wrong AAD', () => {
    const key = randomBytes(32);
    const wrongKey = randomBytes(32);
    const plaintext = 'super-secret-consumer-token-value';
    const aad = 'connection:1';
    const payload = encryptSecret(plaintext, key, aad);
    const [ver, ivB64, tagB64, ctB64] = payload.split(':');

    const flipFirstChar = (b64: string): string => {
      const buf = Buffer.from(b64, 'base64');
      buf[0] = (buf[0]! ^ 0xff) & 0xff;
      return buf.toString('base64');
    };

    const badPayloads = [
      `${ver}:${ivB64}:${tagB64}:${flipFirstChar(ctB64!)}`,
      `${ver}:${ivB64}:${flipFirstChar(tagB64!)}:${ctB64}`,
      `${ver}:${flipFirstChar(ivB64!)}:${tagB64}:${ctB64}`,
      `v2:${ivB64}:${tagB64}:${ctB64}`,
      'malformed-payload',
    ];

    for (const bad of badPayloads) {
      assert.throws(
        () => decryptSecret(bad, key, aad),
        (err: unknown) => {
          assert.ok(err instanceof SecretCryptoError);
          assert.ok(!err.message.includes(plaintext));
          assert.ok(!err.message.includes(key.toString('hex')));
          return true;
        },
      );
    }

    assert.throws(() => decryptSecret(payload, wrongKey, aad), SecretCryptoError);
    assert.throws(() => decryptSecret(payload, key, 'connection:2'), SecretCryptoError);
  });

  it('redactUrlCredentials strips Basic Auth credentials from URLs in text', () => {
    assert.equal(
      redactUrlCredentials(
        'Fetch failed for https://u123:p456@bridge.simplefin.org/simplefin/accounts: 502',
      ),
      'Fetch failed for https://[REDACTED]@bridge.simplefin.org/simplefin/accounts: 502',
    );
    assert.equal(
      redactUrlCredentials('http://alice:secret@127.0.0.1:8080/api and https://tok@host.local/a'),
      'http://[REDACTED]@127.0.0.1:8080/api and https://[REDACTED]@host.local/a',
    );
    assert.equal(
      redactUrlCredentials('Clean URL https://bridge.simplefin.org/@handle/accounts unchanged'),
      'Clean URL https://bridge.simplefin.org/@handle/accounts unchanged',
    );
  });
});
