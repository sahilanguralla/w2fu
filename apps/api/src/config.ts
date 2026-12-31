import { inspect } from 'node:util';
import type { AppConfig } from '@w2fu/shared';
import { parseEncryptionKey } from './crypto-secrets.js';

export type { AppConfig };

export const DEFAULT_SIMPLEFIN_ALLOWED_HOSTS: readonly string[] = [
  'bridge.simplefin.org',
  'beta-bridge.simplefin.org',
];

const SAFE_UNQUOTE_RE = /(%[0-9A-Fa-f]{2})+/g;

function safeDecodeURIComponent(raw: string): string {
  return raw.replace(SAFE_UNQUOTE_RE, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

function quotePlus(value: string): string {
  return encodeURIComponent(value)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
    .replace(/%20/g, '+');
}

/**
 * Normalize and validate a Nextcloud WebDAV folder path against traversal.
 */
export function normalizeNextcloudPath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('Nextcloud path must be a string');
  }

  const stripped = raw.trim();
  if (!stripped) {
    throw new Error('Nextcloud path must not be empty');
  }

  const unquoted = safeDecodeURIComponent(stripped);
  for (const candidate of [stripped, unquoted]) {
    if (candidate.includes('\x00')) {
      throw new Error('Invalid Nextcloud path: null byte not allowed');
    }
    if (candidate.includes('\\')) {
      throw new Error('Invalid Nextcloud path: backslash is not allowed');
    }
    for (const segment of candidate.split('/')) {
      if (segment === '..') {
        throw new Error("Invalid Nextcloud path: path traversal ('..') is not allowed");
      }
    }
  }

  const segments = stripped.split('/').filter((seg) => seg !== '' && seg !== '.');
  if (segments.length === 0) {
    return '/';
  }
  return `/${segments.join('/')}`;
}

function requireNonEmpty(env: Record<string, string | undefined>, name: string): string {
  const val = (env[name] ?? '').trim();
  if (!val) {
    throw new Error(`Required environment variable ${name} is missing or empty`);
  }
  return val;
}

function parseBool(raw: string | undefined, defaultVal: boolean, name: string): boolean {
  if (raw === undefined || raw.trim() === '') {
    return defaultVal;
  }
  const lowered = raw.trim().toLowerCase();
  if (lowered === '1' || lowered === 'true' || lowered === 'yes' || lowered === 'on') {
    return true;
  }
  if (lowered === '0' || lowered === 'false' || lowered === 'no' || lowered === 'off') {
    return false;
  }
  throw new Error(`Invalid boolean value for ${name}: ${JSON.stringify(raw)}`);
}

function parseIntStrict(
  raw: string | undefined,
  defaultVal: number,
  name: string,
  opts: { minValue: number; maxValue?: number },
): number {
  if (raw === undefined || raw.trim() === '') {
    return defaultVal;
  }
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer value for ${name}: ${JSON.stringify(raw)}`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < opts.minValue ||
    (opts.maxValue !== undefined && parsed > opts.maxValue)
  ) {
    throw new Error(`${name} out of allowed range: ${parsed}`);
  }
  return parsed;
}

function validateUrl(raw: string, name: string, allowedSchemes: readonly string[]): string {
  const cleaned = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    const schemesLabel = allowedSchemes.join('/');
    throw new Error(`${name} must use ${schemesLabel} URL scheme`);
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (!allowedSchemes.includes(scheme)) {
    const schemesLabel = allowedSchemes.join('/');
    throw new Error(`${name} must use ${schemesLabel} URL scheme`);
  }
  if (!parsed.host) {
    throw new Error(`${name} must include a valid host`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${name} must not embed credentials in URL`);
  }
  return cleaned;
}

function parseAllowedHosts(
  raw: string | undefined,
  defaultHosts: readonly string[],
  envName = 'SIMPLEFIN_ALLOWED_HOSTS',
  allowEmpty = false,
): string[] {
  if (raw === undefined || raw.trim() === '') {
    return [...defaultHosts];
  }
  const hosts = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  if (hosts.length === 0) {
    if (allowEmpty) {
      return [];
    }
    throw new Error(`${envName} must contain at least one host`);
  }
  for (const host of hosts) {
    if (
      host.includes('://') ||
      host.includes('/') ||
      host.includes('?') ||
      host.includes('#') ||
      host.includes('@') ||
      /\s/.test(host)
    ) {
      throw new Error(`Invalid host in ${envName}: ${host}`);
    }
  }
  return hosts;
}

/**
 * Load and strictly validate application configuration from environment variables.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const databasePassword = requireNonEmpty(env, 'DATABASE_PASSWORD');
  const databaseHost = (env.DATABASE_HOST ?? 'postgres').trim() || 'postgres';
  if (['@', '/', '?', '#', ' '].some((ch) => databaseHost.includes(ch))) {
    throw new Error('Invalid DATABASE_HOST');
  }
  const databasePort = parseIntStrict(env.DATABASE_PORT, 5432, 'DATABASE_PORT', {
    minValue: 1,
    maxValue: 65535,
  });
  const databaseName = (env.DATABASE_NAME ?? 'w2fu').trim() || 'w2fu';
  const databaseUser = (env.DATABASE_USER ?? 'w2fu_app').trim() || 'w2fu_app';

  const allowHttpNextcloud = (env.ALLOW_HTTP_NEXTCLOUD_FOR_TESTS ?? '').trim() === '1';
  const allowedNcSchemes = allowHttpNextcloud ? ['https', 'http'] : ['https'];

  const nextcloudUrl = validateUrl(
    requireNonEmpty(env, 'NEXTCLOUD_URL'),
    'NEXTCLOUD_URL',
    allowedNcSchemes,
  );
  const nextcloudUsername = requireNonEmpty(env, 'NEXTCLOUD_USERNAME');
  const nextcloudAppPassword = requireNonEmpty(env, 'NEXTCLOUD_APP_PASSWORD');
  const rawTaxPath = env.NEXTCLOUD_TAX_PATH ?? '/Taxes';
  const nextcloudTaxPath = normalizeNextcloudPath(rawTaxPath);

  const nextcloudSyncIntervalSeconds = parseIntStrict(
    env.NEXTCLOUD_SYNC_INTERVAL_SECONDS,
    300,
    'NEXTCLOUD_SYNC_INTERVAL_SECONDS',
    { minValue: 1 },
  );

  const cacheDir = (env.CACHE_DIR ?? '/data/cache').trim() || '/data/cache';
  const listenHost = (env.LISTEN_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const listenPort = parseIntStrict(env.LISTEN_PORT, 8080, 'LISTEN_PORT', {
    minValue: 1,
    maxValue: 65535,
  });
  const sessionTtlHours = parseIntStrict(env.SESSION_TTL_HOURS, 24, 'SESSION_TTL_HOURS', {
    minValue: 1,
    maxValue: 24 * 90,
  });

  const rawSecureCookies = env.SECURE_COOKIES;
  let secureCookies = true;
  if ((env.ALLOW_INSECURE_TEST_COOKIES ?? '').trim() === '1') {
    secureCookies = false;
  } else if (rawSecureCookies !== undefined && rawSecureCookies.trim() !== '') {
    secureCookies = parseBool(rawSecureCookies, true, 'SECURE_COOKIES');
  }

  const llmFallbackEnabled = parseBool(env.LLM_FALLBACK_ENABLED, false, 'LLM_FALLBACK_ENABLED');
  const ollamaBaseUrl = validateUrl(
    env.OLLAMA_BASE_URL ?? 'http://ollama:11434',
    'OLLAMA_BASE_URL',
    ['http', 'https'],
  );
  const llmFallbackModel = (env.LLM_FALLBACK_MODEL ?? 'qwen2.5:7b').trim() || 'qwen2.5:7b';
  const ollamaKeepAlive = (env.OLLAMA_KEEP_ALIVE ?? '5m').trim() || '5m';
  const autoFileOnSync = parseBool(env.AUTO_FILE_ON_SYNC, false, 'AUTO_FILE_ON_SYNC');
  const stockPriceEnabled = parseBool(env.STOCK_PRICE_ENABLED, true, 'STOCK_PRICE_ENABLED');
  const autoMigrateOnStartup = parseBool(
    env.AUTO_MIGRATE_ON_STARTUP,
    true,
    'AUTO_MIGRATE_ON_STARTUP',
  );

  const wealthSyncEnabled = parseBool(env.WEALTH_SYNC_ENABLED, true, 'WEALTH_SYNC_ENABLED');
  const rawWealthKey = (env.WEALTH_ENCRYPTION_KEY ?? '').trim();
  let wealthEncryptionKey: string | null = null;
  if (rawWealthKey) {
    parseEncryptionKey(rawWealthKey);
    wealthEncryptionKey = rawWealthKey;
  }
  const simplefinAllowedHosts = parseAllowedHosts(
    env.SIMPLEFIN_ALLOWED_HOSTS,
    DEFAULT_SIMPLEFIN_ALLOWED_HOSTS,
  );
  const simplefinSyncIntervalSeconds = parseIntStrict(
    env.SIMPLEFIN_SYNC_INTERVAL_SECONDS,
    21600,
    'SIMPLEFIN_SYNC_INTERVAL_SECONDS',
    { minValue: 3600, maxValue: 86400 },
  );
  const simplefinTimeoutMs = parseIntStrict(
    env.SIMPLEFIN_TIMEOUT_MS,
    90000,
    'SIMPLEFIN_TIMEOUT_MS',
    { minValue: 5000, maxValue: 300000 },
  );
  const simplefinInitialLookbackDays = parseIntStrict(
    env.SIMPLEFIN_INITIAL_LOOKBACK_DAYS,
    60,
    'SIMPLEFIN_INITIAL_LOOKBACK_DAYS',
    { minValue: 7, maxValue: 180 },
  );
  const simplefinIncrementalLookbackDays = parseIntStrict(
    env.SIMPLEFIN_INCREMENTAL_LOOKBACK_DAYS,
    14,
    'SIMPLEFIN_INCREMENTAL_LOOKBACK_DAYS',
    { minValue: 1, maxValue: 90 },
  );
  const snaptradeClientId = (env.SNAPTRADE_CLIENT_ID ?? '').trim() || null;
  const snaptradeConsumerKey = (env.SNAPTRADE_CONSUMER_KEY ?? '').trim() || null;
  const snaptradeSyncIntervalSeconds = parseIntStrict(
    env.SNAPTRADE_SYNC_INTERVAL_SECONDS,
    14400,
    'SNAPTRADE_SYNC_INTERVAL_SECONDS',
    { minValue: 900, maxValue: 86400 },
  );
  const allowHttpWealth = (env.ALLOW_HTTP_WEALTH_FOR_TESTS ?? '').trim() === '1';
  const rawSnaptradeBaseUrl = (env.SNAPTRADE_BASE_URL ?? '').trim() || 'https://api.snaptrade.com';
  const snaptradeBaseUrl = validateUrl(
    rawSnaptradeBaseUrl,
    'SNAPTRADE_BASE_URL',
    allowHttpWealth ? ['https', 'http'] : ['https'],
  );

  const actualAllowHttp = parseBool(env.ACTUAL_ALLOW_HTTP, false, 'ACTUAL_ALLOW_HTTP');
  const actualAllowedHosts = parseAllowedHosts(
    env.ACTUAL_ALLOWED_HOSTS,
    [],
    'ACTUAL_ALLOWED_HOSTS',
    true,
  );

  const adminUsername =
    (env.ADMIN_USERNAME ?? '').trim() || (env.APP_ADMIN_USERNAME ?? '').trim() || null;
  const adminPassword = env.ADMIN_PASSWORD || env.APP_ADMIN_PASSWORD || null;

  const appOrigin = validateUrl(
    env.APP_ORIGIN ?? 'https://w2fu.example.com',
    'APP_ORIGIN',
    secureCookies ? ['https'] : ['https', 'http'],
  );

  const databaseDsn = `postgresql://${quotePlus(databaseUser)}:${quotePlus(databasePassword)}@${databaseHost}:${databasePort}/${quotePlus(databaseName)}`;

  const config: AppConfig = {
    databaseHost,
    databasePort,
    databaseName,
    databaseUser,
    databasePassword,
    databaseDsn,
    nextcloudUrl,
    nextcloudUsername,
    nextcloudAppPassword,
    nextcloudTaxPath,
    nextcloudSyncIntervalSeconds,
    cacheDir,
    listenHost,
    listenPort,
    sessionTtlHours,
    secureCookies,
    llmFallbackEnabled,
    ollamaBaseUrl,
    llmFallbackModel,
    ollamaKeepAlive,
    autoFileOnSync,
    adminUsername,
    adminPassword,
    appOrigin,
    stockPriceEnabled,
    autoMigrateOnStartup,
    wealthSyncEnabled,
    wealthEncryptionKey,
    simplefinAllowedHosts,
    simplefinSyncIntervalSeconds,
    simplefinTimeoutMs,
    simplefinInitialLookbackDays,
    simplefinIncrementalLookbackDays,
    snaptradeClientId,
    snaptradeConsumerKey,
    snaptradeSyncIntervalSeconds,
    snaptradeBaseUrl,
    actualAllowHttp,
    actualAllowedHosts,
  };

  Object.defineProperty(config, inspect.custom, {
    enumerable: false,
    value() {
      return {
        ...config,
        databasePassword: '[REDACTED]',
        databaseDsn: '[REDACTED]',
        nextcloudAppPassword: '[REDACTED]',
        adminPassword: config.adminPassword ? '[REDACTED]' : null,
        wealthEncryptionKey: config.wealthEncryptionKey ? '[REDACTED]' : null,
        snaptradeConsumerKey: config.snaptradeConsumerKey ? '[REDACTED]' : null,
      };
    },
  });

  return Object.freeze(config);
}
