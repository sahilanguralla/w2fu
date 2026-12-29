import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const B64_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const URL_CREDENTIALS_RE = /(https?:\/\/)[^\s/@?#]+@/gi;

/**
 * Error raised for secret encryption, decryption, or key validation failures.
 * Messages intentionally omit plaintext, ciphertext, and key material.
 */
export class SecretCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretCryptoError';
  }
}

/**
 * Parse a 32-byte symmetric encryption key from 64-char hex or 44-char base64.
 */
export function parseEncryptionKey(rawKey: string | null | undefined): Buffer {
  if (typeof rawKey !== 'string') {
    throw new SecretCryptoError('WEALTH_ENCRYPTION_KEY is missing or empty');
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new SecretCryptoError('WEALTH_ENCRYPTION_KEY is missing or empty');
  }

  if (HEX_KEY_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  if (trimmed.length === 44 && B64_KEY_RE.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === KEY_LENGTH_BYTES && decoded.toString('base64') === trimmed) {
      return decoded;
    }
  }

  throw new SecretCryptoError(
    'WEALTH_ENCRYPTION_KEY must be a 64-character hex string or 44-character base64 32-byte key',
  );
}

function assertValidKeyBuffer(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_LENGTH_BYTES) {
    throw new SecretCryptoError('Encryption key must be a 32-byte Buffer');
  }
}

function decodeStrictBase64(b64: string, allowEmpty = false): Buffer {
  if (b64.length === 0) {
    if (allowEmpty) {
      return Buffer.alloc(0);
    }
    throw new SecretCryptoError('Encrypted secret component must not be empty');
  }
  if (!STRICT_B64_RE.test(b64)) {
    throw new SecretCryptoError('Encrypted secret contains invalid base64');
  }
  const decoded = Buffer.from(b64, 'base64');
  if (decoded.toString('base64') !== b64) {
    throw new SecretCryptoError('Encrypted secret contains malformed base64');
  }
  return decoded;
}

/**
 * Encrypt a UTF-8 plaintext secret using AES-256-GCM with a random 12-byte IV and AAD.
 * Output format: `v1:<iv_b64>:<tag_b64>:<ct_b64>`.
 */
export function encryptSecret(plaintext: string, key: Buffer, aad: string): string {
  assertValidKeyBuffer(key);
  if (typeof plaintext !== 'string' || typeof aad !== 'string') {
    throw new SecretCryptoError('Plaintext and AAD must be strings');
  }

  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypt and authenticate a `v1:<iv_b64>:<tag_b64>:<ct_b64>` AES-256-GCM payload.
 */
export function decryptSecret(payload: string, key: Buffer, aad: string): string {
  assertValidKeyBuffer(key);
  if (typeof payload !== 'string' || typeof aad !== 'string') {
    throw new SecretCryptoError('Encrypted payload and AAD must be strings');
  }

  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new SecretCryptoError('Unsupported encrypted secret format');
  }

  const iv = decodeStrictBase64(parts[1] ?? '');
  if (iv.length !== IV_LENGTH_BYTES) {
    throw new SecretCryptoError('Invalid encrypted secret IV length');
  }

  const authTag = decodeStrictBase64(parts[2] ?? '');
  if (authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new SecretCryptoError('Invalid encrypted secret auth tag length');
  }

  const ciphertext = decodeStrictBase64(parts[3] ?? '', true);

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new SecretCryptoError('Failed to decrypt secret: authentication failed');
  }
}

/**
 * Strip embedded Basic Auth userinfo (`https://user:pass@host`) from URLs in log/error strings.
 */
export function redactUrlCredentials(text: string): string {
  return String(text).replace(URL_CREDENTIALS_RE, '$1[REDACTED]@');
}
