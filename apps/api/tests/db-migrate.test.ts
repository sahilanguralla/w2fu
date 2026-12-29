import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import type pg from 'pg';
import {
  listMigrationFiles,
  loadMigrateConfig,
  runDatabaseMigration,
  sanitizeMigrateError,
  validatePgIdentifier,
  type ClientFactory,
  type MigrateClientLike,
} from '../src/db-migrate.js';

const BASE_ENV: Record<string, string> = {
  DATABASE_HOST: 'postgres',
  DATABASE_PORT: '5432',
  DATABASE_NAME: 'w2fu',
  DATABASE_USER: 'w2fu_app',
  DATABASE_PASSWORD: "app's$P@ss:word/123!",
  POSTGRES_SUPERUSER: 'postgres',
  POSTGRES_SUPERUSER_PASSWORD: 'super$Secret/Password#456',
};

describe('DB Migrate Config & Identifier Validation', () => {
  it('requires both DATABASE_PASSWORD and POSTGRES_SUPERUSER_PASSWORD without defaults', () => {
    assert.throws(() => loadMigrateConfig({}), /DATABASE_PASSWORD/);
    assert.throws(
      () => loadMigrateConfig({ DATABASE_PASSWORD: 'app-password' }),
      /POSTGRES_SUPERUSER_PASSWORD/,
    );
  });

  it('rejects invalid PostgreSQL identifiers', () => {
    assert.throws(() => validatePgIdentifier('', 'DATABASE_USER'), /DATABASE_USER/);
    assert.throws(() => validatePgIdentifier('1bad', 'DATABASE_USER'), /DATABASE_USER/);
    assert.throws(() => validatePgIdentifier('bad-name', 'DATABASE_USER'), /DATABASE_USER/);
    assert.throws(
      () => validatePgIdentifier('a; DROP TABLE users;--', 'DATABASE_NAME'),
      /DATABASE_NAME/,
    );
    assert.throws(
      () => validatePgIdentifier('a'.repeat(64), 'POSTGRES_SUPERUSER'),
      /POSTGRES_SUPERUSER/,
    );
    assert.equal(validatePgIdentifier('w2fu_app', 'DATABASE_USER'), 'w2fu_app');
    assert.equal(validatePgIdentifier('a'.repeat(63), 'DATABASE_USER'), 'a'.repeat(63));
  });

  it('rejects DATABASE_USER matching POSTGRES_SUPERUSER (least-privilege guard)', () => {
    assert.throws(
      () =>
        loadMigrateConfig({
          ...BASE_ENV,
          DATABASE_USER: 'postgres',
          POSTGRES_SUPERUSER: 'postgres',
        }),
      /must not match/i,
    );
    assert.throws(
      () =>
        loadMigrateConfig({
          ...BASE_ENV,
          DATABASE_USER: 'POSTGRES',
          POSTGRES_SUPERUSER: 'postgres',
        }),
      /must not match/i,
    );
  });

  it('rejects invalid DATABASE_HOST and out-of-range DATABASE_PORT', () => {
    assert.throws(
      () => loadMigrateConfig({ ...BASE_ENV, DATABASE_HOST: 'evil@host/db' }),
      /DATABASE_HOST/,
    );
    assert.throws(
      () => loadMigrateConfig({ ...BASE_ENV, DATABASE_PORT: '70000' }),
      /DATABASE_PORT/,
    );
    assert.throws(() => loadMigrateConfig({ ...BASE_ENV, DATABASE_PORT: 'abc' }), /DATABASE_PORT/);
  });

  it('redacts passwords in util.inspect and sanitized errors', () => {
    const cfg = loadMigrateConfig(BASE_ENV);
    const inspected = inspect(cfg);
    assert.ok(!inspected.includes(BASE_ENV.DATABASE_PASSWORD!));
    assert.ok(!inspected.includes(BASE_ENV.POSTGRES_SUPERUSER_PASSWORD!));
    assert.ok(inspected.includes('[REDACTED]'));

    const err = new Error(
      `Failed auth with ${BASE_ENV.DATABASE_PASSWORD} and ${BASE_ENV.POSTGRES_SUPERUSER_PASSWORD}`,
    );
    const sanitized = sanitizeMigrateError(err, [cfg.appPassword, cfg.superuserPassword]);
    assert.ok(!sanitized.includes(cfg.appPassword));
    assert.ok(!sanitized.includes(cfg.superuserPassword));
    assert.ok(sanitized.includes('[REDACTED]'));
  });
});

describe('DB Migrate File Discovery', () => {
  it('lists repository SQL migrations sorted lexicographically', () => {
    const files = listMigrationFiles();
    assert.ok(files.length >= 3);
    assert.equal(files[0]!.name, '001_phase1_schema.sql');
    assert.equal(files[1]!.name, '002_phase2_schema.sql');
    assert.equal(files[2]!.name, '003_multistate_and_profiles.sql');
  });

  it('ignores non-.sql files and rejects an empty migrations directory', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'w2fu-mig-test-'));
    try {
      writeFileSync(path.join(tmpDir, 'README.txt'), 'not sql', 'utf8');
      assert.throws(() => listMigrationFiles(tmpDir), /No \.sql migration files/i);

      writeFileSync(path.join(tmpDir, '002_second.sql'), 'SELECT 2;', 'utf8');
      writeFileSync(path.join(tmpDir, '001_first.sql'), 'SELECT 1;', 'utf8');
      const files = listMigrationFiles(tmpDir);
      assert.deepEqual(
        files.map((f) => f.name),
        ['001_first.sql', '002_second.sql'],
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('DB Migrate Execution Flow', () => {
  it('bootstraps role with parameterized password, creates missing DB, runs migrations in transactions, and enforces DML-only grants', async () => {
    const cfg = loadMigrateConfig(BASE_ENV);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'w2fu-mig-exec-'));
    writeFileSync(
      path.join(tmpDir, '001_init.sql'),
      'CREATE TABLE IF NOT EXISTS t1 (id int);',
      'utf8',
    );
    writeFileSync(
      path.join(tmpDir, '002_next.sql'),
      'CREATE TABLE IF NOT EXISTS t2 (id int);',
      'utf8',
    );

    const connections: { database: string | undefined; user: string | undefined }[] = [];
    const queries: { db: string | undefined; sql: string; params: unknown[] | undefined }[] = [];

    const clientFactory: ClientFactory = (clientCfg: pg.ClientConfig): MigrateClientLike => {
      const dbName = clientCfg.database;
      connections.push({ database: dbName, user: clientCfg.user });
      return {
        async connect() {},
        async query(sql: string, params?: unknown[]) {
          queries.push({ db: dbName, sql, params });
          if (sql.includes('FROM pg_database WHERE datname = $1')) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
        async end() {},
      };
    };

    try {
      const result = await runDatabaseMigration(cfg, {
        migrationsDir: tmpDir,
        clientFactory,
        retryDelayMs: 1,
        log: () => {},
      });

      assert.equal(result.createdDatabase, true);
      assert.deepEqual(result.appliedMigrations, ['001_init.sql', '002_next.sql']);
      assert.deepEqual(connections, [
        { database: 'postgres', user: 'postgres' },
        { database: 'w2fu', user: 'postgres' },
      ]);

      // Password must NEVER appear interpolated in any SQL string
      for (const q of queries) {
        assert.ok(
          !q.sql.includes(cfg.appPassword),
          `App password was interpolated into SQL: ${q.sql}`,
        );
        assert.ok(
          !q.sql.includes(cfg.superuserPassword),
          `Superuser password was interpolated into SQL: ${q.sql}`,
        );
      }

      // Role setup uses parameterized set_config + DO $$ format('%I', ..., '%L')
      const roleSetConfig = queries.find(
        (q) => q.db === 'postgres' && q.sql.includes("set_config('w2fu.app_password'"),
      );
      assert.ok(roleSetConfig);
      assert.deepEqual(roleSetConfig.params, [cfg.appUser, cfg.appPassword]);

      const roleDoBlock = queries.find(
        (q) => q.db === 'postgres' && q.sql.includes('NOSUPERUSER NOCREATEDB NOCREATEROLE'),
      );
      assert.ok(roleDoBlock);

      // Missing DB created with owner
      const createDbQuery = queries.find(
        (q) => q.db === 'postgres' && q.sql.includes('CREATE DATABASE "w2fu" OWNER "postgres"'),
      );
      assert.ok(createDbQuery);

      // Target DB acquires and releases advisory lock
      assert.ok(queries.some((q) => q.db === 'w2fu' && q.sql.includes('pg_advisory_lock')));
      assert.ok(queries.some((q) => q.db === 'w2fu' && q.sql.includes('pg_advisory_unlock')));

      // Creates schema_migrations tracking table and records each applied migration
      assert.ok(
        queries.some(
          (q) => q.db === 'w2fu' && q.sql.includes('CREATE TABLE IF NOT EXISTS schema_migrations'),
        ),
      );
      const insertedMigrations = queries.filter(
        (q) => q.db === 'w2fu' && q.sql.includes('INSERT INTO schema_migrations'),
      );
      assert.equal(insertedMigrations.length, 2);
      assert.equal(insertedMigrations[0]!.params?.[0], '001_init.sql');
      assert.equal(insertedMigrations[1]!.params?.[0], '002_next.sql');

      // DML-only grants and schema public hardening
      const grantBlock = queries.find(
        (q) =>
          q.db === 'w2fu' &&
          q.sql.includes('REVOKE CREATE ON SCHEMA public FROM PUBLIC') &&
          q.sql.includes('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public') &&
          q.sql.includes('ALTER DEFAULT PRIVILEGES FOR ROLE'),
      );
      assert.ok(grantBlock);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips CREATE DATABASE when database already exists (upgrade path)', async () => {
    const cfg = loadMigrateConfig(BASE_ENV);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'w2fu-mig-upgrade-'));
    writeFileSync(path.join(tmpDir, '001_init.sql'), 'SELECT 1;', 'utf8');

    const queries: string[] = [];
    const clientFactory: ClientFactory = (): MigrateClientLike => ({
      async connect() {},
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes('FROM pg_database WHERE datname = $1')) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async end() {},
    });

    try {
      const result = await runDatabaseMigration(cfg, {
        migrationsDir: tmpDir,
        clientFactory,
        retryDelayMs: 1,
        log: () => {},
      });
      assert.equal(result.createdDatabase, false);
      assert.ok(!queries.some((q) => q.includes('CREATE DATABASE')));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips already-recorded migrations in schema_migrations while applying new ones and re-enforcing grants', async () => {
    const cfg = loadMigrateConfig(BASE_ENV);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'w2fu-mig-skip-'));
    writeFileSync(path.join(tmpDir, '001_init.sql'), 'SELECT 111;', 'utf8');
    writeFileSync(path.join(tmpDir, '002_new.sql'), 'SELECT 222;', 'utf8');

    const queries: string[] = [];
    const clientFactory: ClientFactory = (): MigrateClientLike => ({
      async connect() {},
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes('FROM pg_database WHERE datname = $1')) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        if (sql.includes('SELECT filename FROM schema_migrations')) {
          return { rows: [{ filename: '001_init.sql' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async end() {},
    });

    try {
      const result = await runDatabaseMigration(cfg, {
        migrationsDir: tmpDir,
        clientFactory,
        retryDelayMs: 1,
        log: () => {},
      });
      assert.deepEqual(result.appliedMigrations, ['002_new.sql']);
      assert.deepEqual(result.skippedMigrations, ['001_init.sql']);
      assert.ok(!queries.some((q) => q.includes('SELECT 111;')));
      assert.ok(queries.some((q) => q.includes('SELECT 222;')));
      assert.ok(
        queries.some((q) =>
          q.includes('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public'),
        ),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('guards 002 and 004 constraint migrations against narrowing constraints widened by 005 and 006', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const mig002 = readFileSync(
      path.join(repoRoot, 'apps/api/migrations/002_phase2_schema.sql'),
      'utf8',
    );
    const mig004 = readFileSync(
      path.join(repoRoot, 'apps/api/migrations/004_duplicate_documents.sql'),
      'utf8',
    );

    assert.ok(
      mig002.includes('pg_get_constraintdef') && mig002.includes('credit_card'),
      '002_phase2_schema.sql must skip narrowing accounts_tax_wrapper_check if already widened',
    );
    assert.ok(
      mig004.includes('pg_get_constraintdef') && mig004.includes('archived_duplicate'),
      '004_duplicate_documents.sql must skip narrowing documents_status_check if already widened',
    );
  });

  it('retries transient startup connection errors and fails fast on auth errors', async () => {
    const cfg = loadMigrateConfig(BASE_ENV);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'w2fu-mig-retry-'));
    writeFileSync(path.join(tmpDir, '001_init.sql'), 'SELECT 1;', 'utf8');

    let attempts = 0;
    const transientFactory: ClientFactory = (): MigrateClientLike => ({
      async connect() {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error('connect ECONNREFUSED') as NodeJS.ErrnoException;
          err.code = 'ECONNREFUSED';
          throw err;
        }
        if (attempts === 2) {
          const err = new Error('the database system is starting up') as Error & { code?: string };
          err.code = '57P03';
          throw err;
        }
      },
      async query(sql: string) {
        if (sql.includes('FROM pg_database WHERE datname = $1')) {
          return { rows: [{ ok: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async end() {},
    });

    try {
      await runDatabaseMigration(cfg, {
        migrationsDir: tmpDir,
        clientFactory: transientFactory,
        maxConnectAttempts: 5,
        retryDelayMs: 1,
        log: () => {},
      });
      assert.equal(attempts, 4); // 2 retries + 1 success for maintenance DB + 1 for target DB

      let authAttempts = 0;
      const authErrorFactory: ClientFactory = (): MigrateClientLike => ({
        async connect() {
          authAttempts += 1;
          const err = new Error('password authentication failed') as Error & { code?: string };
          err.code = '28P01';
          throw err;
        },
        async query() {
          return { rows: [], rowCount: 0 };
        },
        async end() {},
      });

      await assert.rejects(
        () =>
          runDatabaseMigration(cfg, {
            migrationsDir: tmpDir,
            clientFactory: authErrorFactory,
            maxConnectAttempts: 5,
            retryDelayMs: 1,
            log: () => {},
          }),
        /password authentication failed/,
      );
      assert.equal(authAttempts, 1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Komodo & Forgejo Deployment Manifests', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

  it('docker-compose.yml is Komodo-compatible and preserves security hardening', () => {
    const compose = readFileSync(path.join(repoRoot, 'docker-compose.yml'), 'utf8');

    // No top-level name or container_name overrides
    assert.ok(!/^name:/m.test(compose), 'docker-compose.yml must not hardcode top-level name:');
    assert.ok(
      !/^\s*container_name:/m.test(compose),
      'docker-compose.yml must not set container_name:',
    );

    // No relative host bind mounts
    assert.ok(!compose.includes('./deploy/'), 'docker-compose.yml must not bind-mount ./deploy/');
    assert.ok(!compose.includes('./src/'), 'docker-compose.yml must not bind-mount ./src/');
    assert.ok(!compose.includes('./apps/'), 'docker-compose.yml must not bind-mount ./apps/');

    // Configurable image, bind address, and port
    assert.ok(compose.includes('${W2FU_IMAGE:-ghcr.io/sahilanguralla/w2fu:latest}'));
    assert.ok(compose.includes('${POSTGRES_IMAGE:-postgres:17-alpine}'));
    assert.ok(compose.includes('${W2FU_BIND_ADDRESS:-127.0.0.1}:${W2FU_PORT:-8080}:8080'));

    // One-shot migrator service & completion dependency
    assert.ok(compose.includes('w2fu-migrate:'));
    assert.ok(compose.includes('apps/api/dist/db-migrate.js'));
    assert.ok(compose.includes('condition: service_completed_successfully'));

    // Hardening present for both w2fu and w2fu-migrate
    assert.equal((compose.match(/read_only:\s*true/g) ?? []).length, 2);
    assert.equal((compose.match(/no-new-privileges:true/g) ?? []).length, 2);
    assert.equal((compose.match(/cap_drop:/g) ?? []).length, 2);

    // Ensure w2fu runtime service does NOT receive POSTGRES_SUPERUSER credentials
    const w2fuBlockMatch = compose.match(/^ {2}w2fu:\n([\s\S]*?)^ {2}w2fu-migrate:/m);
    assert.ok(w2fuBlockMatch, 'Expected w2fu service block before w2fu-migrate');
    assert.ok(
      !w2fuBlockMatch[1]!.includes('POSTGRES_SUPERUSER'),
      'w2fu runtime service must never receive POSTGRES_SUPERUSER credentials',
    );

    // Optional wealth environment variables are forwarded to w2fu with safe defaults
    assert.ok(w2fuBlockMatch[1]!.includes('WEALTH_SYNC_ENABLED:'));
    assert.ok(w2fuBlockMatch[1]!.includes('WEALTH_ENCRYPTION_KEY:'));
    assert.ok(w2fuBlockMatch[1]!.includes('SIMPLEFIN_ALLOWED_HOSTS:'));
    assert.ok(w2fuBlockMatch[1]!.includes('SIMPLEFIN_SYNC_INTERVAL_SECONDS:'));
    assert.ok(w2fuBlockMatch[1]!.includes('SNAPTRADE_CLIENT_ID:'));
    assert.ok(w2fuBlockMatch[1]!.includes('SNAPTRADE_CONSUMER_KEY:'));
    assert.ok(w2fuBlockMatch[1]!.includes('SNAPTRADE_SYNC_INTERVAL_SECONDS:'));
  });

  it('Forgejo publish workflow avoids GitHub-only GHA cache and hardcoded secrets', () => {
    const workflow = readFileSync(
      path.join(repoRoot, '.forgejo/workflows/docker-publish.yml'),
      'utf8',
    );
    assert.ok(!workflow.includes('type=gha'), 'Forgejo workflow must not use type=gha cache');
    assert.ok(workflow.includes('deploy/Dockerfile'));
    assert.ok(workflow.includes('OCI_SOURCE='));
    assert.ok(workflow.includes('npm run check:repo'));
    assert.ok(workflow.includes('npm test'));
  });
});
