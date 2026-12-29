import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import pg from 'pg';
import { MIGRATIONS_DIR } from './db.js';

const PG_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const ADVISORY_LOCK_KEY = 'w2fu_db_migrate';
const TRANSIENT_PG_CODES = new Set(['57P03', '57P01', '57P02', '08001', '08006']);
const TRANSIENT_ERR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
]);

export interface MigrateConfig {
  readonly host: string;
  readonly port: number;
  readonly databaseName: string;
  readonly appUser: string;
  readonly appPassword: string;
  readonly superuser: string;
  readonly superuserPassword: string;
  readonly maintenanceDatabase: string;
}

export interface MigrateQueryResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

export interface MigrateClientLike {
  connect(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<MigrateQueryResult>;
  end(): Promise<void>;
}

export type ClientFactory = (config: pg.ClientConfig) => MigrateClientLike;

export interface RunMigrationOptions {
  migrationsDir?: string;
  clientFactory?: ClientFactory;
  maxConnectAttempts?: number;
  retryDelayMs?: number;
  log?: (message: string) => void;
}

export interface MigrationFile {
  readonly name: string;
  readonly fullPath: string;
}

export interface MigrationResult {
  readonly createdDatabase: boolean;
  readonly appliedMigrations: readonly string[];
  readonly skippedMigrations?: readonly string[];
}

export function validatePgIdentifier(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  if (!PG_IDENTIFIER_RE.test(trimmed)) {
    throw new Error(`Invalid PostgreSQL identifier for ${fieldName}`);
  }
  return trimmed;
}

function quoteValidatedPgIdentifier(raw: string, fieldName: string): string {
  const validated = validatePgIdentifier(raw, fieldName);
  return `"${validated}"`;
}

function requireNonEmpty(env: Record<string, string | undefined>, name: string): string {
  const value = (env[name] ?? '').trim();
  if (!value) {
    throw new Error(`Required environment variable ${name} is missing or empty`);
  }
  return value;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return 5432;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error('Invalid integer value for DATABASE_PORT');
  }
  const port = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`DATABASE_PORT out of allowed range: ${port}`);
  }
  return port;
}

export function loadMigrateConfig(
  env: Record<string, string | undefined> = process.env,
): MigrateConfig {
  const appPassword = requireNonEmpty(env, 'DATABASE_PASSWORD');
  const superuserPassword = requireNonEmpty(env, 'POSTGRES_SUPERUSER_PASSWORD');

  const host = (env.DATABASE_HOST ?? 'postgres').trim() || 'postgres';
  if (/[@/?#\s]/.test(host)) {
    throw new Error('Invalid DATABASE_HOST');
  }

  const port = parsePort(env.DATABASE_PORT);
  const databaseName = validatePgIdentifier(
    (env.DATABASE_NAME ?? 'w2fu').trim() || 'w2fu',
    'DATABASE_NAME',
  );
  const appUser = validatePgIdentifier(
    (env.DATABASE_USER ?? 'w2fu_app').trim() || 'w2fu_app',
    'DATABASE_USER',
  );
  const superuser = validatePgIdentifier(
    (env.POSTGRES_SUPERUSER ?? 'postgres').trim() || 'postgres',
    'POSTGRES_SUPERUSER',
  );
  const maintenanceDatabase = validatePgIdentifier(
    (env.POSTGRES_MAINTENANCE_DB ?? 'postgres').trim() || 'postgres',
    'POSTGRES_MAINTENANCE_DB',
  );

  if (appUser.toLowerCase() === superuser.toLowerCase()) {
    throw new Error(
      'DATABASE_USER must not match POSTGRES_SUPERUSER; runtime role must remain non-superuser',
    );
  }

  const config: MigrateConfig = {
    host,
    port,
    databaseName,
    appUser,
    appPassword,
    superuser,
    superuserPassword,
    maintenanceDatabase,
  };

  Object.defineProperty(config, inspect.custom, {
    enumerable: false,
    value() {
      return {
        ...config,
        appPassword: '[REDACTED]',
        superuserPassword: '[REDACTED]',
      };
    },
  });

  return Object.freeze(config);
}

export function sanitizeMigrateError(err: unknown, secrets: readonly string[]): string {
  let text = err instanceof Error ? err.message : String(err);
  for (const secret of secrets) {
    if (!secret) continue;
    text = text.replaceAll(secret, '[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      text = text.replaceAll(encoded, '[REDACTED]');
    }
  }
  return text;
}

function extractErrorCodes(err: unknown): string[] {
  const codes: string[] = [];
  if (typeof err === 'object' && err !== null) {
    const rec = err as { code?: unknown; errors?: unknown };
    if (typeof rec.code === 'string') {
      codes.push(rec.code);
    }
    if (Array.isArray(rec.errors)) {
      for (const nested of rec.errors) {
        codes.push(...extractErrorCodes(nested));
      }
    }
  }
  return codes;
}

export function isTransientConnectionError(err: unknown): boolean {
  for (const code of extractErrorCodes(err)) {
    if (TRANSIENT_ERR_CODES.has(code) || TRANSIENT_PG_CODES.has(code)) {
      return true;
    }
  }
  return false;
}

export function listMigrationFiles(migrationsDir: string = MIGRATIONS_DIR): MigrationFile[] {
  const rootDir = path.resolve(migrationsDir);
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`Migrations directory not found: ${rootDir}`);
  }

  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  const names = readdirSync(rootDir)
    .filter((entry) => entry.endsWith('.sql') && path.basename(entry) === entry)
    .sort();

  const files: MigrationFile[] = [];
  for (const name of names) {
    if (name.includes('..') || name.includes('/') || name.includes('\\')) {
      throw new Error(`Unsafe migration filename: ${name}`);
    }
    const fullPath = path.resolve(rootDir, name);
    if (!fullPath.startsWith(rootPrefix)) {
      throw new Error(`Migration path escapes migrations directory: ${name}`);
    }
    if (statSync(fullPath).isFile()) {
      files.push({ name, fullPath });
    }
  }

  if (files.length === 0) {
    throw new Error(`No .sql migration files found in ${rootDir}`);
  }

  return files;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function connectWithRetry(
  clientFactory: ClientFactory,
  clientConfig: pg.ClientConfig,
  maxAttempts: number,
  retryDelayMs: number,
  log: (message: string) => void,
): Promise<MigrateClientLike> {
  const attempts = Math.max(1, maxAttempts);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const client = clientFactory(clientConfig);
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (isTransientConnectionError(err) && attempt < attempts) {
        log(
          `Waiting for PostgreSQL (${clientConfig.host}:${clientConfig.port}/${clientConfig.database}, attempt ${attempt}/${attempts})...`,
        );
        await sleep(retryDelayMs);
        continue;
      }
      throw err;
    }
  }
  throw new Error('Exhausted PostgreSQL connection retries');
}

async function withClientTransaction(
  client: MigrateClientLike,
  fn: () => Promise<void>,
): Promise<void> {
  await client.query('BEGIN');
  try {
    await fn();
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

const ENSURE_APP_ROLE_DO_SQL = `
DO $$
DECLARE
  v_user text := current_setting('w2fu.app_user');
  v_pass text := current_setting('w2fu.app_password');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_user) THEN
    EXECUTE format(
      'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD %L',
      v_user,
      v_pass
    );
  ELSE
    EXECUTE format(
      'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD %L',
      v_user,
      v_pass
    );
  END IF;
END $$;
`;

const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

const ENFORCE_DML_GRANTS_DO_SQL = `
DO $$
DECLARE
  v_db text := current_setting('w2fu.app_db');
  v_user text := current_setting('w2fu.app_user');
  v_owner text := current_setting('w2fu.owner_user');
BEGIN
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', v_user);
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', v_db);
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', v_db, v_user);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', v_db, v_user);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_user);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', v_user);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', v_user);
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
    v_owner,
    v_user
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I',
    v_owner,
    v_user
  );
END $$;
`;

export async function runDatabaseMigration(
  config: MigrateConfig,
  options: RunMigrationOptions = {},
): Promise<MigrationResult> {
  // TODO(security): Internal Docker Compose bridge connections use non-TLS matching src/db.ts;
  // for external PostgreSQL instances, configure libpq/pg TLS (PGSSLMODE / mTLS client certs).
  const clientFactory: ClientFactory =
    options.clientFactory ?? ((cfg: pg.ClientConfig) => new pg.Client(cfg));
  const maxConnectAttempts = options.maxConnectAttempts ?? 15;
  const retryDelayMs = options.retryDelayMs ?? 1000;
  const log = options.log ?? ((message: string) => console.log(`[w2fu-migrate] ${message}`));

  const migrationFiles = listMigrationFiles(options.migrationsDir ?? MIGRATIONS_DIR);

  // Phase 1: Ensure least-privilege non-superuser role and target database exist
  let createdDatabase = false;
  const adminClient = await connectWithRetry(
    clientFactory,
    {
      host: config.host,
      port: config.port,
      database: config.maintenanceDatabase,
      user: config.superuser,
      password: config.superuserPassword,
    },
    maxConnectAttempts,
    retryDelayMs,
    log,
  );

  try {
    await withClientTransaction(adminClient, async () => {
      await adminClient.query(
        "SELECT set_config('w2fu.app_user', $1, true), set_config('w2fu.app_password', $2, true)",
        [config.appUser, config.appPassword],
      );
      await adminClient.query(ENSURE_APP_ROLE_DO_SQL);
    });
    log(`Ensured least-privilege role ${config.appUser}.`);

    const dbCheck = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      config.databaseName,
    ]);
    if (dbCheck.rows.length === 0) {
      // CREATE DATABASE cannot run inside a transaction block; identifiers are strictly validated.
      const quotedDb = quoteValidatedPgIdentifier(config.databaseName, 'DATABASE_NAME');
      const quotedOwner = quoteValidatedPgIdentifier(config.superuser, 'POSTGRES_SUPERUSER');
      await adminClient.query(`CREATE DATABASE ${quotedDb} OWNER ${quotedOwner}`);
      createdDatabase = true;
      log(`Created database ${config.databaseName} owned by ${config.superuser}.`);
    }
  } finally {
    await adminClient.end().catch(() => {});
  }

  // Phase 2: Apply pending SQL migrations (tracked in schema_migrations) and enforce DML-only grants
  const appliedMigrations: string[] = [];
  const skippedMigrations: string[] = [];
  const targetClient = await connectWithRetry(
    clientFactory,
    {
      host: config.host,
      port: config.port,
      database: config.databaseName,
      user: config.superuser,
      password: config.superuserPassword,
    },
    maxConnectAttempts,
    retryDelayMs,
    log,
  );

  let lockAcquired = false;
  try {
    await targetClient.query('SELECT pg_advisory_lock(hashtext($1))', [ADVISORY_LOCK_KEY]);
    lockAcquired = true;

    await targetClient.query(CREATE_SCHEMA_MIGRATIONS_SQL);
    const existingRes = await targetClient.query('SELECT filename FROM schema_migrations');
    const alreadyApplied = new Set<string>(
      existingRes.rows
        .map((row) => (typeof row.filename === 'string' ? row.filename : ''))
        .filter((name) => name.length > 0),
    );

    for (const migration of migrationFiles) {
      if (alreadyApplied.has(migration.name)) {
        skippedMigrations.push(migration.name);
        continue;
      }
      const sql = readFileSync(migration.fullPath, 'utf8');
      const sha256 = createHash('sha256').update(sql, 'utf8').digest('hex');
      await withClientTransaction(targetClient, async () => {
        await targetClient.query(sql);
        await targetClient.query(
          'INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2) ON CONFLICT (filename) DO NOTHING',
          [migration.name, sha256],
        );
      });
      appliedMigrations.push(migration.name);
      log(`Applied migration ${migration.name}.`);
    }

    await withClientTransaction(targetClient, async () => {
      await targetClient.query(
        "SELECT set_config('w2fu.app_db', $1, true), set_config('w2fu.app_user', $2, true), set_config('w2fu.owner_user', $3, true)",
        [config.databaseName, config.appUser, config.superuser],
      );
      await targetClient.query(ENFORCE_DML_GRANTS_DO_SQL);
    });
    log(`Enforced DML-only privileges on ${config.databaseName} for ${config.appUser}.`);
  } finally {
    if (lockAcquired) {
      await targetClient
        .query('SELECT pg_advisory_unlock(hashtext($1))', [ADVISORY_LOCK_KEY])
        .catch(() => {});
    }
    await targetClient.end().catch(() => {});
  }

  return {
    createdDatabase,
    appliedMigrations,
    skippedMigrations,
  };
}

export async function main(
  env: Record<string, string | undefined> = process.env,
  options: RunMigrationOptions = {},
): Promise<number> {
  const secrets = [env.DATABASE_PASSWORD ?? '', env.POSTGRES_SUPERUSER_PASSWORD ?? ''];
  try {
    const config = loadMigrateConfig(env);
    await runDatabaseMigration(config, options);
    return 0;
  } catch (err) {
    console.error(`[w2fu-migrate] ERROR: ${sanitizeMigrateError(err, secrets)}`);
    return 1;
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().then((code) => {
    process.exitCode = code;
  });
}
