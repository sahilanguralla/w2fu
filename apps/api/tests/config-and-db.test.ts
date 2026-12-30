import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import { loadConfig, normalizeNextcloudPath } from '../src/config.js';
import { sanitizeLogMessage } from '../src/routes/context.js';
import {
  Database,
  PHASE1_SCHEMA_PATH,
  REQUIRED_SCHEMA_TABLES,
  type PoolClientLike,
  type PoolFactory,
  type PoolLike,
} from '../src/db.js';

describe('Config and Schema Tests', () => {
  it('requires secrets without defaults', () => {
    assert.throws(() => loadConfig({}), /DATABASE_PASSWORD/);
  });

  it('requires Nextcloud credentials without defaults', () => {
    const base = {
      DATABASE_HOST: 'postgres',
      DATABASE_NAME: 'w2fu',
      DATABASE_USER: 'w2fu_app',
      DATABASE_PASSWORD: 'strong-db-password',
    };
    assert.throws(() => loadConfig(base), /NEXTCLOUD_URL/);
    assert.throws(
      () => loadConfig({ ...base, NEXTCLOUD_URL: 'https://nextcloud.example.com' }),
      /NEXTCLOUD_USERNAME/,
    );
    assert.throws(
      () =>
        loadConfig({
          ...base,
          NEXTCLOUD_URL: 'https://nextcloud.example.com',
          NEXTCLOUD_USERNAME: 'alice',
        }),
      /NEXTCLOUD_APP_PASSWORD/,
    );
  });

  it('normalizes Nextcloud paths and rejects traversal', () => {
    assert.equal(normalizeNextcloudPath('Taxes/2026/'), '/Taxes/2026');
    assert.equal(normalizeNextcloudPath('/'), '/');
    assert.equal(normalizeNextcloudPath('///Taxes//2026///'), '/Taxes/2026');

    assert.throws(() => normalizeNextcloudPath('/Taxes/../etc'), /traversal/);
    assert.throws(() => normalizeNextcloudPath('/Taxes/%2e%2e/etc'), /traversal/);
    assert.throws(() => normalizeNextcloudPath('Taxes\\2026'), Error);
    assert.throws(() => normalizeNextcloudPath(''), Error);
  });

  it('parses Nextcloud and LLM env vars', () => {
    const cfg = loadConfig({
      DATABASE_HOST: 'postgres',
      DATABASE_NAME: 'w2fu',
      DATABASE_USER: 'w2fu_app',
      DATABASE_PASSWORD: 'strong-db-password',
      NEXTCLOUD_URL: 'https://nextcloud.example.com/',
      NEXTCLOUD_USERNAME: 'alice',
      NEXTCLOUD_APP_PASSWORD: 'app-pw',
      NEXTCLOUD_TAX_PATH: 'Taxes',
      CACHE_DIR: '/tmp/tax-cache',
    });
    assert.equal(cfg.nextcloudUrl, 'https://nextcloud.example.com');
    assert.equal(cfg.nextcloudTaxPath, '/Taxes');
    assert.equal(cfg.nextcloudSyncIntervalSeconds, 300);
    assert.equal(cfg.llmFallbackEnabled, false);
    assert.equal(cfg.llmFallbackModel, 'qwen2.5:7b');
    assert.equal(cfg.ollamaBaseUrl, 'http://ollama:11434');
    assert.equal(cfg.ollamaKeepAlive, '5m');
    assert.equal(cfg.secureCookies, true);
    assert.equal(cfg.listenHost, '127.0.0.1');
    assert.equal(cfg.listenPort, 8080);
    assert.ok(cfg.databaseDsn.includes('postgresql://w2fu_app:'));

    const inspected = BunOrNodeInspect(cfg);
    assert.ok(!inspected.includes('strong-db-password'));
    assert.ok(!inspected.includes('app-pw'));
  });

  it('enforces HTTPS unless test flag is set', () => {
    const base = {
      DATABASE_HOST: 'postgres',
      DATABASE_NAME: 'w2fu',
      DATABASE_USER: 'w2fu_app',
      DATABASE_PASSWORD: 'strong-db-password',
      NEXTCLOUD_URL: 'http://127.0.0.1:8999',
      NEXTCLOUD_USERNAME: 'alice',
      NEXTCLOUD_APP_PASSWORD: 'app-pw',
      NEXTCLOUD_TAX_PATH: '/Taxes',
    };
    assert.throws(() => loadConfig(base), /https/);

    const cfg = loadConfig({
      ...base,
      ALLOW_HTTP_NEXTCLOUD_FOR_TESTS: '1',
      ALLOW_INSECURE_TEST_COOKIES: '1',
    });
    assert.equal(cfg.nextcloudUrl, 'http://127.0.0.1:8999');
    assert.equal(cfg.secureCookies, false);
  });

  it('encodes special characters in database DSN', () => {
    const cfg = loadConfig({
      DATABASE_HOST: '127.0.0.1',
      DATABASE_PORT: '5433',
      DATABASE_NAME: 'w2fu',
      DATABASE_USER: 'w2fu_app',
      DATABASE_PASSWORD: 'p@ss:word/with?special#chars',
      NEXTCLOUD_URL: 'https://nextcloud.example.com',
      NEXTCLOUD_USERNAME: 'alice',
      NEXTCLOUD_APP_PASSWORD: 'app-pw',
      NEXTCLOUD_TAX_PATH: '/Taxes',
    });
    assert.equal(
      cfg.databaseDsn,
      'postgresql://w2fu_app:p%40ss%3Aword%2Fwith%3Fspecial%23chars@127.0.0.1:5433/w2fu',
    );
  });

  it('contains Phase 1 and Phase 2 ready tables in 001_phase1_schema.sql', () => {
    const sql = readFileSync(PHASE1_SCHEMA_PATH, 'utf8');
    for (const table of [
      'users',
      'sessions',
      'accounts',
      'documents',
      'document_pages',
      'sync_runs',
      'line_items',
      'tax_configs',
      'rsu_grants',
      'rsu_vests',
      'estimated_payments',
    ]) {
      assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `Missing table ${table}`);
    }
  });

  it('loads APP_ADMIN_* credentials fallback when ADMIN_* is empty', () => {
    const base = {
      DATABASE_HOST: 'postgres',
      DATABASE_NAME: 'w2fu',
      DATABASE_USER: 'w2fu_app',
      DATABASE_PASSWORD: 'strong-db-password',
      NEXTCLOUD_URL: 'https://nextcloud.example.com',
      NEXTCLOUD_USERNAME: 'alice',
      NEXTCLOUD_APP_PASSWORD: 'app-pw',
      NEXTCLOUD_TAX_PATH: '/Taxes',
    };
    const cfg = loadConfig({
      ...base,
      ADMIN_USERNAME: '',
      ADMIN_PASSWORD: '',
      APP_ADMIN_USERNAME: 'taxadmin',
      APP_ADMIN_PASSWORD: 'very-secret-admin-pw-123',
    });
    assert.equal(cfg.adminUsername, 'taxadmin');
    assert.equal(cfg.adminPassword, 'very-secret-admin-pw-123');
    assert.ok(!BunOrNodeInspect(cfg).includes('very-secret-admin-pw-123'));

    const overrideCfg = loadConfig({
      ...base,
      ADMIN_USERNAME: 'primaryadmin',
      ADMIN_PASSWORD: 'primary-admin-password-123',
      APP_ADMIN_USERNAME: 'taxadmin',
      APP_ADMIN_PASSWORD: 'fallback-admin-password-123',
    });
    assert.equal(overrideCfg.adminUsername, 'primaryadmin');
    assert.equal(overrideCfg.adminPassword, 'primary-admin-password-123');
  });

  it('parses AUTO_MIGRATE_ON_STARTUP with default true and never stores superuser password on AppConfig', () => {
    const base = {
      DATABASE_HOST: 'postgres',
      DATABASE_NAME: 'w2fu',
      DATABASE_USER: 'w2fu_app',
      DATABASE_PASSWORD: 'strong-db-password',
      POSTGRES_SUPERUSER_PASSWORD: 'super-secret-superuser-pw',
      NEXTCLOUD_URL: 'https://nextcloud.example.com',
      NEXTCLOUD_USERNAME: 'alice',
      NEXTCLOUD_APP_PASSWORD: 'app-pw',
      NEXTCLOUD_TAX_PATH: '/Taxes',
    };

    const defaultCfg = loadConfig(base);
    assert.equal(defaultCfg.autoMigrateOnStartup, true);
    assert.equal('postgresSuperuserPassword' in defaultCfg, false);
    assert.ok(!BunOrNodeInspect(defaultCfg).includes('super-secret-superuser-pw'));

    assert.equal(
      loadConfig({ ...base, AUTO_MIGRATE_ON_STARTUP: 'false' }).autoMigrateOnStartup,
      false,
    );
    assert.equal(loadConfig({ ...base, AUTO_MIGRATE_ON_STARTUP: '0' }).autoMigrateOnStartup, false);
    assert.equal(
      loadConfig({ ...base, AUTO_MIGRATE_ON_STARTUP: 'true' }).autoMigrateOnStartup,
      true,
    );
    assert.equal(loadConfig({ ...base, AUTO_MIGRATE_ON_STARTUP: '1' }).autoMigrateOnStartup, true);
    assert.throws(
      () => loadConfig({ ...base, AUTO_MIGRATE_ON_STARTUP: 'maybe' }),
      /AUTO_MIGRATE_ON_STARTUP/,
    );
  });

  it('loads opt-in wealth config defaults and validates/redacts wealth secrets', () => {
    const base = {
      DATABASE_HOST: 'postgres',
      DATABASE_NAME: 'w2fu',
      DATABASE_USER: 'w2fu_app',
      DATABASE_PASSWORD: 'strong-db-password',
      NEXTCLOUD_URL: 'https://nextcloud.example.com',
      NEXTCLOUD_USERNAME: 'alice',
      NEXTCLOUD_APP_PASSWORD: 'app-pw',
      NEXTCLOUD_TAX_PATH: '/Taxes',
    };

    const defaultCfg = loadConfig(base);
    assert.equal(defaultCfg.wealthSyncEnabled, true);
    assert.equal(defaultCfg.wealthEncryptionKey, null);
    assert.deepEqual(defaultCfg.simplefinAllowedHosts, [
      'bridge.simplefin.org',
      'beta-bridge.simplefin.org',
    ]);
    assert.equal(defaultCfg.simplefinSyncIntervalSeconds, 21600);
    assert.equal(defaultCfg.simplefinTimeoutMs, 90000);
    assert.equal(defaultCfg.simplefinInitialLookbackDays, 60);
    assert.equal(defaultCfg.simplefinIncrementalLookbackDays, 14);
    assert.equal(defaultCfg.snaptradeClientId, null);
    assert.equal(defaultCfg.snaptradeConsumerKey, null);
    assert.equal(defaultCfg.snaptradeSyncIntervalSeconds, 14400);
    assert.equal(defaultCfg.snaptradeBaseUrl, 'https://api.snaptrade.com');

    const customSfCfg = loadConfig({
      ...base,
      SIMPLEFIN_TIMEOUT_MS: '120000',
      SIMPLEFIN_INITIAL_LOOKBACK_DAYS: '30',
      SIMPLEFIN_INCREMENTAL_LOOKBACK_DAYS: '7',
    });
    assert.equal(customSfCfg.simplefinTimeoutMs, 120000);
    assert.equal(customSfCfg.simplefinInitialLookbackDays, 30);
    assert.equal(customSfCfg.simplefinIncrementalLookbackDays, 7);

    assert.throws(
      () => loadConfig({ ...base, SIMPLEFIN_TIMEOUT_MS: '4999' }),
      /SIMPLEFIN_TIMEOUT_MS/,
    );
    assert.throws(
      () => loadConfig({ ...base, SIMPLEFIN_TIMEOUT_MS: '300001' }),
      /SIMPLEFIN_TIMEOUT_MS/,
    );
    assert.throws(
      () => loadConfig({ ...base, SIMPLEFIN_INITIAL_LOOKBACK_DAYS: '6' }),
      /SIMPLEFIN_INITIAL_LOOKBACK_DAYS/,
    );
    assert.throws(
      () => loadConfig({ ...base, SIMPLEFIN_INCREMENTAL_LOOKBACK_DAYS: '91' }),
      /SIMPLEFIN_INCREMENTAL_LOOKBACK_DAYS/,
    );

    assert.throws(
      () => loadConfig({ ...base, SIMPLEFIN_SYNC_INTERVAL_SECONDS: '3599' }),
      /SIMPLEFIN_SYNC_INTERVAL_SECONDS/,
    );
    assert.throws(
      () => loadConfig({ ...base, SNAPTRADE_SYNC_INTERVAL_SECONDS: '899' }),
      /SNAPTRADE_SYNC_INTERVAL_SECONDS/,
    );
    assert.throws(
      () => loadConfig({ ...base, WEALTH_ENCRYPTION_KEY: 'too-short-key' }),
      (err: unknown) => err instanceof Error && !err.message.includes('too-short-key'),
    );
    assert.throws(
      () => loadConfig({ ...base, SNAPTRADE_BASE_URL: 'http://127.0.0.1:9000' }),
      /https/,
    );

    const hexKey = randomBytes(32).toString('hex');
    const consumerKey = 'snaptrade-consumer-secret-xyz';
    const customCfg = loadConfig({
      ...base,
      WEALTH_SYNC_ENABLED: 'false',
      WEALTH_ENCRYPTION_KEY: hexKey,
      SIMPLEFIN_ALLOWED_HOSTS: 'bridge.simplefin.org, beta-bridge.simplefin.org ',
      SIMPLEFIN_SYNC_INTERVAL_SECONDS: '3600',
      SNAPTRADE_CLIENT_ID: 'client-123',
      SNAPTRADE_CONSUMER_KEY: consumerKey,
      SNAPTRADE_SYNC_INTERVAL_SECONDS: '900',
      SNAPTRADE_BASE_URL: 'http://127.0.0.1:9000/',
      ALLOW_HTTP_WEALTH_FOR_TESTS: '1',
    });

    assert.equal(customCfg.wealthSyncEnabled, false);
    assert.equal(customCfg.wealthEncryptionKey, hexKey);
    assert.deepEqual(customCfg.simplefinAllowedHosts, [
      'bridge.simplefin.org',
      'beta-bridge.simplefin.org',
    ]);
    assert.equal(customCfg.simplefinSyncIntervalSeconds, 3600);
    assert.equal(customCfg.snaptradeClientId, 'client-123');
    assert.equal(customCfg.snaptradeConsumerKey, consumerKey);
    assert.equal(customCfg.snaptradeSyncIntervalSeconds, 900);
    assert.equal(customCfg.snaptradeBaseUrl, 'http://127.0.0.1:9000');

    const inspected = inspect(customCfg);
    assert.ok(!inspected.includes(hexKey), 'util.inspect must redact wealthEncryptionKey');
    assert.ok(!inspected.includes(consumerKey), 'util.inspect must redact snaptradeConsumerKey');
    assert.ok(inspected.includes('[REDACTED]'));

    const b64Key = randomBytes(32).toString('base64');
    const b64Cfg = loadConfig({ ...base, WEALTH_ENCRYPTION_KEY: b64Key });
    assert.equal(b64Cfg.wealthEncryptionKey, b64Key);

    const sanitized = sanitizeLogMessage(
      `Err key=${hexKey} ck=${consumerKey} url=https://sfuser:sfpass@bridge.simplefin.org/simplefin`,
      customCfg,
    );
    assert.ok(!sanitized.includes(hexKey));
    assert.ok(!sanitized.includes(consumerKey));
    assert.ok(!sanitized.includes('sfuser'));
    assert.ok(!sanitized.includes('sfpass'));
    assert.ok(sanitized.includes('https://[REDACTED]@bridge.simplefin.org/simplefin'));
  });

  it('exposes expected Database repository methods', () => {
    const db = new Database('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu');
    const expectedMethods = [
      'initSchema',
      'checkSchemaReadiness',
      'open',
      'close',
      'ensureAdminUser',
      'getUserByUsername',
      'createSession',
      'getSessionByTokenHash',
      'deleteUserSessions',
      'upsertDocument',
      'getDocument',
      'getDocumentBySha256',
      'getDocumentByNextcloudPath',
      'listDocuments',
      'markMissingDocuments',
      'saveExtraction',
      'getDocumentPages',
      'updateDocumentTaxYear',
      'createSyncRun',
      'finishSyncRun',
      'getLatestSyncRun',
    ] as const;
    for (const method of expectedMethods) {
      assert.equal(
        typeof (db as unknown as Record<string, unknown>)[method],
        'function',
        `Missing Database.${method}`,
      );
    }
  });

  it('rejects invalid UUIDs without creating pool or querying', async () => {
    let poolCreated = 0;
    const poolFactory: PoolFactory = () => {
      poolCreated += 1;
      throw new Error('Pool should not be created');
    };
    const db = new Database('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', { poolFactory });

    assert.equal(await db.getDocument('not-a-uuid'), null);
    assert.deepEqual(await db.getDocumentPages('not-a-uuid'), []);
    assert.equal(await db.updateDocumentTaxYear('not-a-uuid', 2026), false);
    await assert.rejects(() => db.saveExtraction('not-a-uuid', [], 'error', 0, 0), Error);
    assert.equal(poolCreated, 0);
  });

  it('uses lazy reentrant pool and parameterized queries', async () => {
    const docUuid = randomUUID();
    const fakeRow: Record<string, unknown> = {
      id: docUuid,
      sha256: 'a'.repeat(64),
      nextcloud_path: '/Taxes/2026/pay.pdf',
      original_filename: 'pay.pdf',
    };

    const queries: { sql: string; params: unknown[] | undefined }[] = [];
    let nextRow: Record<string, unknown> = fakeRow;
    let poolCreateCount = 0;
    let poolEndCount = 0;

    const mockClient: PoolClientLike = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        return { rows: [nextRow], rowCount: 1 };
      },
      release() {},
    };

    const mockPool: PoolLike = {
      async connect() {
        return mockClient;
      },
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        return { rows: [nextRow], rowCount: 1 };
      },
      async end() {
        poolEndCount += 1;
      },
    };

    const poolFactory: PoolFactory = () => {
      poolCreateCount += 1;
      return mockPool;
    };

    const db = new Database('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', { poolFactory });
    assert.equal(poolCreateCount, 0);

    const res = await db.upsertDocument({
      sha256: 'a'.repeat(64),
      nextcloud_path: '/Taxes/2026/pay.pdf',
      original_filename: 'pay.pdf',
      cache_filename: `${randomUUID().replaceAll('-', '')}.pdf`,
      size_bytes: 100,
      tax_year: 2026,
      folder_path: '/2026',
      source: 'nextcloud',
    });
    assert.equal(poolCreateCount, 1);
    assert.equal(res.id, docUuid);

    const nonTxQueries = queries.filter(
      (q) => q.sql !== 'BEGIN' && q.sql !== 'COMMIT' && q.sql !== 'ROLLBACK',
    );
    assert.equal(nonTxQueries.length, 2);
    assert.ok(nonTxQueries[1]!.sql.includes('cache_filename = EXCLUDED.cache_filename'));

    const docs = await db.listDocuments({
      taxYear: 2026,
      status: 'active',
      includeArchived: false,
    });
    assert.equal(docs.length, 1);
    assert.equal(docs[0]!.id, docUuid);

    const archived = await db.markMissingDocuments(new Set(['/Taxes/2026/other.pdf']));
    assert.equal(archived, 1);

    const sessExpires = new Date('2026-12-01T00:00:00Z');
    nextRow = {
      id: 1,
      user_id: 1,
      token_hash: 'th',
      csrf_token: 'ct',
      expires_at: sessExpires,
      created_at: sessExpires,
    };
    const sess = await db.createSession(1, 'th', 'ct', sessExpires);
    assert.equal(sess.csrf_token, 'ct');

    await db.close();
    assert.equal(poolEndCount, 1);
    await db.getLatestSyncRun();
    assert.equal(poolCreateCount, 2);
  });

  it('checks required schema tables via parameterized read-only query and reports missing tables', async () => {
    assert.ok(REQUIRED_SCHEMA_TABLES.includes('users'));
    assert.ok(REQUIRED_SCHEMA_TABLES.includes('documents'));
    assert.ok(REQUIRED_SCHEMA_TABLES.includes('ignored_missing_periods'));

    const queries: { sql: string; params: unknown[] | undefined }[] = [];
    let returnedTables: string[] = [...REQUIRED_SCHEMA_TABLES];

    const mockClient: PoolClientLike = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        return {
          rows: returnedTables.map((table_name) => ({ table_name })),
          rowCount: returnedTables.length,
        };
      },
      release() {},
    };

    const mockPool: PoolLike = {
      async connect() {
        return mockClient;
      },
      async query(sql: string, params?: unknown[]) {
        return mockClient.query(sql, params);
      },
      async end() {},
    };

    const db = new Database('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', {
      poolFactory: () => mockPool,
    });

    const readyResult = await db.checkSchemaReadiness();
    assert.equal(readyResult.ready, true);
    assert.deepEqual(readyResult.missingTables, []);
    assert.equal(queries.length, 1);
    assert.ok(queries[0]!.sql.includes('information_schema.tables'));
    assert.ok(queries[0]!.sql.includes('ANY($1::text[])'));
    assert.deepEqual(queries[0]!.params, [[...REQUIRED_SCHEMA_TABLES]]);

    returnedTables = REQUIRED_SCHEMA_TABLES.filter((t) => t !== 'ignored_missing_periods');
    const missingResult = await db.checkSchemaReadiness();
    assert.equal(missingResult.ready, false);
    assert.deepEqual(missingResult.missingTables, ['ignored_missing_periods']);
  });
});

function BunOrNodeInspect(obj: unknown): string {
  const sym = Symbol.for('nodejs.util.inspect.custom');
  const fn = (obj as Record<symbol, (() => unknown) | undefined>)[sym];
  return JSON.stringify(typeof fn === 'function' ? fn.call(obj) : obj);
}
