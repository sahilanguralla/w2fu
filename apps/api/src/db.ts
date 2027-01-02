import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type {
  AccountKind,
  AccountRecord,
  AccountSubtype,
  ActualBudgetConnectionRecord,
  ActualBudgetPayeeRecord,
  ArchiveAccountResponse,
  DocumentPageRecord,
  DocumentRecord,
  DuplicateResolveAction,
  EstimatedPaymentRecord,
  ExtractionStatus,
  HouseholdSettings,
  IgnoredMissingPeriodRecord,
  LabelMappingRecord,
  LineItemAuditRecord,
  LineItemRecord,
  MoveLogRecord,
  PriorYearReturnRecord,
  ReconciliationStatus,
  RestoreAccountResponse,
  RsuGrantRecord,
  RsuVestRecord,
  SpendCategorizationRuleRecord,
  SpendCategoryRecord,
  SyncRunRecord,
  SyncRunStats,
  TaxConfig,
  TaxWrapper,
  WealthBalanceSnapshotRecord,
  WealthConnectionRecord,
  WealthDataSource,
  WealthHoldingRecord,
  WealthHoldingSnapshotRecord,
  WealthProviderAccountRecord,
  WealthSyncRunRecord,
  WealthTransactionRecord,
} from '@w2fu/shared';
import {
  AccountRestoreConflictError,
  type ActiveSessionRecord,
  ActualBudgetConnectionWithCredentialsRecord,
  BatchUpdateWealthTransactionCategoryInput,
  CreateEstimatedPaymentInput,
  CreateSpendCategorizationRuleInput,
  CreateSpendCategoryInput,
  CreateWealthConnectionInput,
  CreateWealthSyncRunInput,
  DatabasePort,
  DocumentPageInput,
  FinishWealthSyncRunInput,
  LineItemInsertInput,
  ListDocumentsOptions,
  ListLineItemsOptions,
  ListSpendCategoriesOptions,
  ListSpendCategorizationRulesOptions,
  ListWealthBalanceSnapshotsOptions,
  ListWealthConnectionsOptions,
  ListWealthHoldingSnapshotsOptions,
  ListWealthHoldingsOptions,
  ListWealthProviderAccountsOptions,
  ListWealthSyncRunsOptions,
  ListWealthTransactionsOptions,
  ListWealthTransactionsResult,
  OverrideLineItemDbInput,
  RecordMoveLogInput,
  SaveDocumentParseInput,
  SchemaReadinessResult,
  SessionRecord,
  SyncActualBudgetSnapshotInput,
  SyncActualBudgetSnapshotResult,
  TaxConfigRow,
  UpdateAccountInput,
  UpdateActualBudgetConnectionSyncStateInput,
  UpdateDocumentPathInput,
  UpdateRsuGrantInput,
  UpdateRsuVestInput,
  UpdateSpendCategorizationRuleInput,
  UpdateWealthConnectionSyncStateInput,
  UpdateWealthHoldingInput,
  UpdateWealthProviderAccountLinkInput,
  UpdateWealthTransactionCategoryInput,
  UpdateWealthTransactionInput,
  UpsertAccountInput,
  UpsertActualBudgetConnectionInput,
  UpsertDocumentInput,
  UpsertLabelMappingInput,
  UpsertPriorYearInput,
  UpsertRsuGrantInput,
  UpsertRsuVestInput,
  UpsertWealthBalanceSnapshotInput,
  UpsertWealthHoldingInput,
  UpsertWealthHoldingSnapshotInput,
  UpsertWealthProviderAccountInput,
  UpsertWealthTransactionInput,
  UserRecord,
  UserWithPasswordRecord,
  WealthConnectionWithCredentialsRecord,
} from './types/db.js';
import { SpendsRepository } from './spends/spends-repository.js';
import { WealthRepository } from './wealth/wealth-repository.js';
import {
  HOUSEHOLD_SETTINGS_KEY,
  normalizeHouseholdSettings,
  validateHouseholdSettingsPayload,
} from './state-registry.js';

// Parse BIGINT (OID 20) as JS number and DATE (OID 1082) as YYYY-MM-DD string.
pg.types.setTypeParser(20, (v: string) => Number(v));
pg.types.setTypeParser(1082, (v: string) => v);

const currentFilename = fileURLToPath(import.meta.url);
const currentDirname = path.dirname(currentFilename);
const localMigrationsDir = path.resolve(currentDirname, '..', 'migrations');
const sourceMigrationsDir = path.resolve(currentDirname, '..', '..', 'migrations');

export const MIGRATIONS_DIR = existsSync(localMigrationsDir)
  ? localMigrationsDir
  : sourceMigrationsDir;
export const PHASE1_SCHEMA_PATH = path.join(MIGRATIONS_DIR, '001_phase1_schema.sql');

export const REQUIRED_SCHEMA_TABLES: readonly string[] = Object.freeze([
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
  'label_mappings',
  'line_item_overrides_audit',
  'nextcloud_move_log',
  'prior_year_returns',
  'app_settings',
  'ignored_missing_periods',
  'wealth_connections',
  'wealth_provider_accounts',
  'wealth_balance_snapshots',
  'wealth_holdings',
  'wealth_holding_snapshots',
  'wealth_transactions',
  'wealth_sync_runs',
  'actual_budget_connections',
  'spend_categories',
  'actual_budget_payees',
  'spend_categorization_rules',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface QueryResultLike {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

export interface PoolClientLike {
  query(sql: string, params?: unknown[]): Promise<QueryResultLike>;
  release(err?: Error | boolean): void;
}

export interface PoolLike {
  connect(): Promise<PoolClientLike>;
  query(sql: string, params?: unknown[]): Promise<QueryResultLike>;
  end(): Promise<void>;
}

export type PoolFactory = (config: pg.PoolConfig) => PoolLike;

export interface PostgresDatabaseOptions {
  minSize?: number;
  maxSize?: number;
  poolFactory?: PoolFactory;
}

function parseUuid(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!UUID_RE.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
}

function stripNul(text: string): string {
  return text.replaceAll('\x00', '');
}

function stripNulNullable(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return stripNul(String(value));
}

function stripNulJson<T>(value: T): T {
  if (typeof value === 'string') {
    return stripNul(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripNulJson(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[stripNul(k)] = stripNulJson(v);
    }
    return out as T;
  }
  return value;
}

function jsonParam(value: unknown): string {
  return JSON.stringify(stripNulJson(value));
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(row)) {
    if (val instanceof Date) {
      out[key] = val.toISOString();
    } else {
      out[key] = val;
    }
  }
  return out;
}

function normalizeDocRow(row: Record<string, unknown> | undefined): DocumentRecord | null {
  if (!row) {
    return null;
  }
  const out = normalizeRow(row);
  if (out.id !== undefined && out.id !== null) {
    out.id = String(out.id);
  }
  if (out.duplicate_of_document_id !== undefined && out.duplicate_of_document_id !== null) {
    out.duplicate_of_document_id = String(out.duplicate_of_document_id);
  }
  return out as unknown as DocumentRecord;
}

function normalizePageRow<T>(row: Record<string, unknown>): T {
  const out = normalizeRow(row);
  if (out.document_id !== undefined && out.document_id !== null) {
    out.document_id = String(out.document_id);
  }
  return out as unknown as T;
}

function defaultAccountKindForWrapper(wrapper: TaxWrapper): AccountKind {
  if (wrapper === 'credit_card' || wrapper === 'loan_mortgage' || wrapper === 'other_liability') {
    return 'liability';
  }
  return 'asset';
}

function defaultAccountSubtypeForWrapper(wrapper: TaxWrapper): AccountSubtype {
  switch (wrapper) {
    case 'credit_card':
      return 'credit_card';
    case 'hsa':
      return 'hsa';
    case '529':
      return '529';
    case 'tax_deferred_401k_ira':
    case 'roth':
      return 'retirement';
    case 'real_estate':
      return 'real_estate';
    case 'loan_mortgage':
      return 'loan';
    default:
      return 'general';
  }
}

function defaultPoolFactory(config: pg.PoolConfig): PoolLike {
  return new pg.Pool(config);
}

/**
 * Parameterized PostgreSQL repository for w2fu.
 */
export class PostgresDatabase implements DatabasePort {
  private readonly dsn: string;

  private readonly minSize: number;

  private readonly maxSize: number;

  private readonly poolFactory: PoolFactory;

  private readonly wealthRepo: WealthRepository;

  private readonly spendsRepo: SpendsRepository;

  private pool: PoolLike | null = null;

  constructor(dsn: string, opts?: PostgresDatabaseOptions) {
    this.dsn = dsn;
    this.minSize = opts?.minSize ?? 1;
    this.maxSize = opts?.maxSize ?? 10;
    this.poolFactory = opts?.poolFactory ?? defaultPoolFactory;
    const executor = {
      withClient: <T>(fn: (client: PoolClientLike) => Promise<T>) => this.withClient(fn),
      withTransaction: <T>(fn: (client: PoolClientLike) => Promise<T>) => this.withTransaction(fn),
    };
    this.wealthRepo = new WealthRepository(executor);
    this.spendsRepo = new SpendsRepository(executor);
  }

  private ensurePool(): PoolLike {
    if (this.pool === null) {
      this.pool = this.poolFactory({
        connectionString: this.dsn,
        min: this.minSize,
        max: this.maxSize,
      });
    }
    return this.pool;
  }

  async open(opts?: { wait?: boolean }): Promise<void> {
    const pool = this.ensurePool();
    if (opts?.wait) {
      const client = await pool.connect();
      client.release();
    }
  }

  async close(): Promise<void> {
    const { pool } = this;
    this.pool = null;
    if (pool !== null) {
      await pool.end();
    }
  }

  private async withClient<T>(fn: (client: PoolClientLike) => Promise<T>): Promise<T> {
    const pool = this.ensurePool();
    const client = await pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  private async withTransaction<T>(fn: (client: PoolClientLike) => Promise<T>): Promise<T> {
    const pool = this.ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async initSchema(): Promise<void> {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    await this.withTransaction(async (client) => {
      for (const file of files) {
        const sql = readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
        await client.query(sql);
      }
    });
  }

  async checkSchemaReadiness(
    requiredTables: readonly string[] = REQUIRED_SCHEMA_TABLES,
  ): Promise<SchemaReadinessResult> {
    const tables = [...requiredTables];
    if (tables.length === 0) {
      return { ready: true, missingTables: [] };
    }
    const existing = await this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_type = 'BASE TABLE'
          AND table_name = ANY($1::text[])
        `,
        [tables],
      );
      return new Set(res.rows.map((row) => String(row.table_name)));
    });
    const missingTables = tables.filter((tableName) => !existing.has(tableName));
    return {
      ready: missingTables.length === 0,
      missingTables,
    };
  }

  async ensureAdminUser(username: string, passwordHash: string): Promise<UserRecord> {
    return this.withTransaction(async (client) => {
      await client.query(
        `
        INSERT INTO users (username, password_hash, role, is_active)
        VALUES ($1, $2, 'admin', TRUE)
        ON CONFLICT (username) DO NOTHING
        `,
        [stripNul(username), passwordHash],
      );
      const res = await client.query(
        `
        SELECT id, username, role, is_active, created_at, updated_at
        FROM users
        WHERE username = $1
        `,
        [stripNul(username)],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error(`Failed to fetch admin user ${username}`);
      }
      return normalizeRow(row) as unknown as UserRecord;
    });
  }

  async getUserByUsername(username: string): Promise<UserWithPasswordRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT id, username, password_hash, role, is_active, created_at, updated_at
        FROM users
        WHERE username = $1
        `,
        [stripNul(username)],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as UserWithPasswordRecord) : null;
    });
  }

  async createSession(
    userId: number,
    tokenHash: string,
    csrfToken: string,
    expiresAt: Date,
  ): Promise<SessionRecord> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO sessions (user_id, token_hash, csrf_token, expires_at)
        VALUES ($1, $2, $3, $4)
        RETURNING id, user_id, token_hash, csrf_token, expires_at, created_at
        `,
        [userId, tokenHash, csrfToken, expiresAt],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to create session');
      }
      return normalizeRow(row) as unknown as SessionRecord;
    });
  }

  async getSessionByTokenHash(tokenHash: string): Promise<ActiveSessionRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT s.id, s.user_id, u.username, u.role, u.is_active,
               s.token_hash, s.csrf_token, s.expires_at, s.created_at
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1
          AND s.expires_at > NOW()
          AND u.is_active = TRUE
        `,
        [tokenHash],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as ActiveSessionRecord) : null;
    });
  }

  async deleteUserSessions(userId: number): Promise<void> {
    await this.withClient(async (client) => {
      await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    });
  }

  async upsertDocument(doc: UpsertDocumentInput): Promise<DocumentRecord> {
    let docId: string;
    if (doc.id === undefined || doc.id === null) {
      docId = randomUUID();
    } else {
      const parsed = parseUuid(doc.id);
      if (parsed === null) {
        throw new Error('Invalid document UUID');
      }
      docId = parsed;
    }

    const sha256 = String(doc.sha256);
    const nextcloudPath =
      doc.nextcloud_path !== undefined && doc.nextcloud_path !== null
        ? stripNul(doc.nextcloud_path)
        : null;
    const nextcloudEtag =
      doc.nextcloud_etag !== undefined && doc.nextcloud_etag !== null
        ? stripNul(doc.nextcloud_etag)
        : null;
    const originalFilename = stripNul(String(doc.original_filename));
    const cacheFilename = stripNul(String(doc.cache_filename));
    const sizeBytes = Math.trunc(doc.size_bytes);
    const taxYear = doc.tax_year ?? null;
    const folderPath = stripNul(String(doc.folder_path ?? ''));
    const source = String(doc.source);
    const status = String(doc.status ?? 'active');
    const extractionStatus = String(doc.extraction_status ?? 'pending');
    const pageCount = Math.trunc(doc.page_count ?? 0);
    const textCharCount = Math.trunc(doc.text_char_count ?? 0);
    const extractionError = stripNulNullable(doc.extraction_error);
    const accountId = doc.account_id ?? null;
    const lastSyncedAt = doc.last_synced_at ?? null;

    return this.withTransaction(async (client) => {
      if (nextcloudPath !== null) {
        await client.query(
          `
          UPDATE documents
          SET nextcloud_path = NULL,
              status = CASE
                WHEN status IN ('archived_duplicate', 'archived_user') THEN status
                ELSE 'archived_missing_in_nextcloud'
              END,
              updated_at = NOW()
          WHERE nextcloud_path = $1 AND sha256 <> $2
          `,
          [nextcloudPath, sha256],
        );
      }

      const res = await client.query(
        `
        INSERT INTO documents (
            id, sha256, nextcloud_path, nextcloud_etag, original_filename,
            cache_filename, size_bytes, tax_year, folder_path, source,
            status, extraction_status, page_count, text_char_count,
            extraction_error, account_id, last_synced_at
        )
        VALUES (
            $1::uuid, $2, $3, $4, $5,
            $6, $7, $8, $9, $10,
            $11, $12, $13, $14,
            $15, $16, $17
        )
        ON CONFLICT (sha256) DO UPDATE SET
            nextcloud_path = COALESCE(EXCLUDED.nextcloud_path, documents.nextcloud_path),
            nextcloud_etag = COALESCE(EXCLUDED.nextcloud_etag, documents.nextcloud_etag),
            original_filename = EXCLUDED.original_filename,
            cache_filename = EXCLUDED.cache_filename,
            tax_year = COALESCE(EXCLUDED.tax_year, documents.tax_year),
            folder_path = EXCLUDED.folder_path,
            status = EXCLUDED.status,
            last_synced_at = COALESCE(EXCLUDED.last_synced_at, documents.last_synced_at),
            updated_at = NOW()
        RETURNING *
        `,
        [
          docId,
          sha256,
          nextcloudPath,
          nextcloudEtag,
          originalFilename,
          cacheFilename,
          sizeBytes,
          taxYear,
          folderPath,
          source,
          status,
          extractionStatus,
          pageCount,
          textCharCount,
          extractionError,
          accountId,
          lastSyncedAt,
        ],
      );
      const normalized = normalizeDocRow(res.rows[0]);
      if (!normalized) {
        throw new Error('Failed to upsert document');
      }
      return normalized;
    });
  }

  async getDocument(docId: string): Promise<DocumentRecord | null> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      return null;
    }
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM documents WHERE id = $1::uuid', [parsedId]);
      return normalizeDocRow(res.rows[0]);
    });
  }

  async getDocumentBySha256(sha256: string): Promise<DocumentRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM documents WHERE sha256 = $1', [sha256]);
      return normalizeDocRow(res.rows[0]);
    });
  }

  async getDocumentByNextcloudPath(nextcloudPath: string): Promise<DocumentRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM documents WHERE nextcloud_path = $1', [
        nextcloudPath,
      ]);
      return normalizeDocRow(res.rows[0]);
    });
  }

  async listDocuments(opts?: ListDocumentsOptions): Promise<DocumentRecord[]> {
    const taxYear = opts?.taxYear ?? null;
    const status = opts?.status ?? null;
    const includeArchived = opts?.includeArchived ?? false;
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM documents
        WHERE ($1::integer IS NULL OR tax_year = $2::integer)
          AND (
            ($3::text IS NOT NULL AND status = $4::text)
            OR ($5::text IS NULL AND ($6::boolean = TRUE OR status = 'active'))
          )
        ORDER BY tax_year DESC NULLS LAST, folder_path ASC, original_filename ASC
        `,
        [taxYear, taxYear, status, status, status, includeArchived],
      );
      return res.rows
        .map((row) => normalizeDocRow(row))
        .filter((doc): doc is DocumentRecord => doc !== null);
    });
  }

  async markMissingDocuments(presentPaths: Set<string>): Promise<number> {
    return this.withClient(async (client) => {
      if (presentPaths.size === 0) {
        const res = await client.query(
          `
          UPDATE documents
          SET status = 'archived_missing_in_nextcloud',
              updated_at = NOW()
          WHERE status = 'active'
            AND nextcloud_path IS NOT NULL
          `,
        );
        return res.rowCount ?? 0;
      }
      const res = await client.query(
        `
        UPDATE documents
        SET status = 'archived_missing_in_nextcloud',
            updated_at = NOW()
        WHERE status = 'active'
          AND nextcloud_path IS NOT NULL
          AND NOT (nextcloud_path = ANY($1::text[]))
        `,
        [Array.from(presentPaths)],
      );
      return res.rowCount ?? 0;
    });
  }

  async saveExtraction(
    docId: string,
    pages: DocumentPageInput[],
    extractionStatus: ExtractionStatus,
    pageCount: number,
    textCharCount: number,
    errorMessage: string | null = null,
  ): Promise<void> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      throw new Error('Invalid document UUID');
    }
    const cleanError = stripNulNullable(errorMessage);
    await this.withTransaction(async (client) => {
      const updateRes = await client.query(
        `
        UPDATE documents
        SET extraction_status = $1,
            page_count = $2,
            text_char_count = $3,
            extraction_error = $4,
            updated_at = NOW()
        WHERE id = $5::uuid
        `,
        [extractionStatus, pageCount, textCharCount, cleanError, parsedId],
      );
      if ((updateRes.rowCount ?? 0) === 0) {
        throw new Error(`Document not found: ${parsedId}`);
      }

      await client.query('DELETE FROM document_pages WHERE document_id = $1::uuid', [parsedId]);
      for (const page of pages) {
        const tables = page.tables_json ?? page.tables ?? [];
        const cleanText = stripNul(String(page.raw_text ?? ''));
        await client.query(
          `
          INSERT INTO document_pages (document_id, page_number, raw_text, tables_json)
          VALUES ($1::uuid, $2, $3, $4::jsonb)
          `,
          [parsedId, Math.trunc(page.page_number), cleanText, jsonParam(tables)],
        );
      }
    });
  }

  async getDocumentPages(docId: string): Promise<DocumentPageRecord[]> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      return [];
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT id, document_id, page_number, raw_text, tables_json, created_at
        FROM document_pages
        WHERE document_id = $1::uuid
        ORDER BY page_number ASC
        `,
        [parsedId],
      );
      return res.rows.map((row) => normalizePageRow<DocumentPageRecord>(row));
    });
  }

  async updateDocumentTaxYear(docId: string, taxYear: number | null): Promise<boolean> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      return false;
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE documents
        SET tax_year = $1,
            updated_at = NOW()
        WHERE id = $2::uuid
        `,
        [taxYear, parsedId],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async createSyncRun(trigger: string): Promise<number> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO sync_runs (trigger, status)
        VALUES ($1, 'running')
        RETURNING id
        `,
        [stripNul(trigger)],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to create sync run');
      }
      return Number(row.id);
    });
  }

  async finishSyncRun(
    runId: number,
    status: 'success' | 'error',
    statsJson: SyncRunStats,
    errorMessage: string | null = null,
  ): Promise<void> {
    const cleanError = stripNulNullable(errorMessage);
    await this.withClient(async (client) => {
      await client.query(
        `
        UPDATE sync_runs
        SET status = $1,
            stats_json = $2::jsonb,
            error_message = $3,
            finished_at = NOW()
        WHERE id = $4
        `,
        [status, jsonParam(statsJson), cleanError, runId],
      );
    });
  }

  async getLatestSyncRun(): Promise<SyncRunRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT id, trigger, status, stats_json, error_message, started_at, finished_at
        FROM sync_runs
        ORDER BY id DESC
        LIMIT 1
        `,
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as SyncRunRecord) : null;
    });
  }

  // --- Phase 2: Accounts ---

  async listAccounts(opts?: {
    activeOnly?: boolean;
    includeArchived?: boolean;
  }): Promise<AccountRecord[]> {
    const activeOnly = opts?.activeOnly ?? false;
    const includeArchived = opts?.includeArchived ?? false;
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM accounts
        WHERE (
          ($1::boolean = FALSE AND $2::boolean = FALSE)
          OR is_active = TRUE
          OR (
            $2::boolean = TRUE
            AND is_active = FALSE
            AND COALESCE(assumptions_json->>'archived_reason', '') = 'user'
            AND (assumptions_json->'merged_into_account_id') IS NULL
          )
        )
        ORDER BY owner ASC, institution ASC, account_last4 ASC, id ASC
        `,
        [activeOnly, includeArchived],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as AccountRecord);
    });
  }

  async getAccount(accountId: number): Promise<AccountRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM accounts WHERE id = $1', [
        Math.trunc(accountId),
      ]);
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as AccountRecord) : null;
    });
  }

  async upsertAccount(input: UpsertAccountInput): Promise<AccountRecord> {
    const cleanInst = stripNul(input.institution.trim());
    const cleanLabel = stripNul(input.account_label.trim());
    const cleanLast4 = stripNul((input.account_last4 ?? '').trim());
    const owner = input.owner ?? 'joint';
    const taxWrapper = input.tax_wrapper ?? 'taxable';
    const cleanPlan = stripNul((input.plan_number ?? '').trim());
    const cleanDisambiguator = stripNul((input.disambiguator ?? '').trim());
    const cleanAssumptions = input.assumptions_json ?? {};
    const isActive = input.is_active ?? true;
    const accountKind = input.account_kind ?? defaultAccountKindForWrapper(taxWrapper);
    const accountSubtype = input.account_subtype ?? defaultAccountSubtypeForWrapper(taxWrapper);
    const rsuBalanceMode = input.rsu_balance_mode ?? 'full_balance';
    const sourceKind = input.source_kind ?? 'document';
    const includeInNetWorth = input.include_in_net_worth ?? true;
    const currency = stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD';
    const balancePriority = input.balance_source_priority ?? 'snaptrade_first';
    const holdingsPriority = input.holdings_source_priority ?? 'snaptrade_first';
    const transactionsPriority = input.transactions_source_priority ?? 'snaptrade_first';

    return this.withTransaction(async (client) => {
      const existingRes = await client.query(
        `
        SELECT *
        FROM accounts
        WHERE lower(institution) = lower($1)
          AND account_last4 = $2
          AND owner = $3
          AND plan_number = $4
          AND disambiguator = $5
        `,
        [cleanInst, cleanLast4, owner, cleanPlan, cleanDisambiguator],
      );
      if (existingRes.rows[0]) {
        return normalizeRow(existingRes.rows[0]) as unknown as AccountRecord;
      }

      const insertRes = await client.query(
        `
        INSERT INTO accounts (
            institution, account_label, account_last4, owner,
            tax_wrapper, plan_number, disambiguator, assumptions_json, is_active,
            account_kind, account_subtype, rsu_balance_mode, source_kind, include_in_net_worth,
            currency, balance_source_priority, holdings_source_priority,
            transactions_source_priority
        )
        VALUES (
            $1, $2, $3, $4,
            $5, $6, $7, $8::jsonb, $9,
            $10, $11, $12, $13, $14,
            $15, $16, $17,
            $18
        )
        RETURNING *
        `,
        [
          cleanInst,
          cleanLabel,
          cleanLast4,
          owner,
          taxWrapper,
          cleanPlan,
          cleanDisambiguator,
          jsonParam(cleanAssumptions),
          Boolean(isActive),
          accountKind,
          accountSubtype,
          rsuBalanceMode,
          sourceKind,
          Boolean(includeInNetWorth),
          currency,
          balancePriority,
          holdingsPriority,
          transactionsPriority,
        ],
      );
      const row = insertRes.rows[0];
      if (!row) {
        throw new Error('Failed to insert account');
      }
      return normalizeRow(row) as unknown as AccountRecord;
    });
  }

  async updateAccount(accountId: number, input: UpdateAccountInput): Promise<AccountRecord | null> {
    return this.withTransaction(async (client) => {
      const existingRes = await client.query('SELECT * FROM accounts WHERE id = $1', [
        Math.trunc(accountId),
      ]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const nextLabel =
        input.account_label !== undefined && input.account_label !== null
          ? stripNul(input.account_label.trim())
          : existing.account_label;
      const nextOwner =
        input.owner !== undefined && input.owner !== null ? input.owner : existing.owner;
      const nextWrapper =
        input.tax_wrapper !== undefined && input.tax_wrapper !== null
          ? input.tax_wrapper
          : existing.tax_wrapper;
      const nextPlanNumber =
        input.plan_number !== undefined && input.plan_number !== null
          ? stripNul(input.plan_number.trim())
          : (existing.plan_number ?? '');
      const nextAssumptions =
        input.assumptions_json !== undefined && input.assumptions_json !== null
          ? input.assumptions_json
          : (existing.assumptions_json ?? {});
      const nextActive =
        input.is_active !== undefined && input.is_active !== null
          ? Boolean(input.is_active)
          : existing.is_active;
      const nextKind =
        input.account_kind !== undefined && input.account_kind !== null
          ? input.account_kind
          : (existing.account_kind ?? 'asset');
      const nextSubtype =
        input.account_subtype !== undefined && input.account_subtype !== null
          ? input.account_subtype
          : (existing.account_subtype ?? 'general');
      const nextRsuBalanceMode =
        input.rsu_balance_mode !== undefined && input.rsu_balance_mode !== null
          ? input.rsu_balance_mode
          : (existing.rsu_balance_mode ?? 'full_balance');
      const nextDisambiguator =
        input.disambiguator !== undefined && input.disambiguator !== null
          ? stripNul(input.disambiguator.trim())
          : (existing.disambiguator ?? '');
      const nextSourceKind =
        input.source_kind !== undefined && input.source_kind !== null
          ? input.source_kind
          : (existing.source_kind ?? 'document');
      const nextIncludeInNetWorth =
        input.include_in_net_worth !== undefined && input.include_in_net_worth !== null
          ? Boolean(input.include_in_net_worth)
          : (existing.include_in_net_worth ?? true);
      const nextCurrency =
        input.currency !== undefined && input.currency !== null
          ? stripNul(input.currency.trim().toUpperCase()) || 'USD'
          : (existing.currency ?? 'USD');
      const nextBalancePriority =
        input.balance_source_priority !== undefined && input.balance_source_priority !== null
          ? input.balance_source_priority
          : (existing.balance_source_priority ?? 'snaptrade_first');
      const nextHoldingsPriority =
        input.holdings_source_priority !== undefined && input.holdings_source_priority !== null
          ? input.holdings_source_priority
          : (existing.holdings_source_priority ?? 'snaptrade_first');
      const nextTransactionsPriority =
        input.transactions_source_priority !== undefined &&
        input.transactions_source_priority !== null
          ? input.transactions_source_priority
          : (existing.transactions_source_priority ?? 'snaptrade_first');
      const nextParentId: number | null =
        input.parent_account_id === undefined
          ? existing.parent_account_id == null
            ? null
            : Number(existing.parent_account_id)
          : input.parent_account_id;
      const isCard = (row: { tax_wrapper?: string; account_subtype?: string }) =>
        row.tax_wrapper === 'credit_card' || row.account_subtype === 'credit_card';
      const children = await client.query(
        'SELECT id FROM accounts WHERE parent_account_id = $1 AND is_active = TRUE LIMIT 1',
        [accountId],
      );
      if (
        children.rows.length &&
        !isCard({ tax_wrapper: String(nextWrapper), account_subtype: String(nextSubtype) })
      ) {
        throw new Error('A primary card with add-on cards must remain a credit card');
      }
      if (nextParentId != null) {
        if (
          !Number.isSafeInteger(nextParentId) ||
          nextParentId <= 0 ||
          nextParentId === accountId ||
          children.rows.length ||
          !isCard({ tax_wrapper: String(nextWrapper), account_subtype: String(nextSubtype) })
        ) {
          throw new Error('Invalid primary credit card');
        }
        const parentRes = await client.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [
          nextParentId,
        ]);
        const parent = parentRes.rows[0];
        if (
          !parent ||
          !parent.is_active ||
          parent.parent_account_id != null ||
          !isCard(parent) ||
          String(parent.currency).toUpperCase() !== nextCurrency
        ) {
          throw new Error(
            'Primary card must be an active top-level credit card in the same currency',
          );
        }
      }
      const finalIncludeInNetWorth =
        input.include_in_net_worth == null &&
        nextParentId !==
          (existing.parent_account_id == null ? null : Number(existing.parent_account_id))
          ? nextParentId == null
          : nextIncludeInNetWorth;

      const res = await client.query(
        `
        UPDATE accounts
        SET account_label = $1,
            owner = $2,
            tax_wrapper = $3,
            plan_number = $4,
            assumptions_json = $5::jsonb,
            is_active = $6,
            account_kind = $7,
            account_subtype = $8,
            rsu_balance_mode = $9,
            disambiguator = $10,
            source_kind = $11,
            include_in_net_worth = $12,
            parent_account_id = $18,
            currency = $13,
            balance_source_priority = $14,
            holdings_source_priority = $15,
            transactions_source_priority = $16,
            updated_at = NOW()
        WHERE id = $17
        RETURNING *
        `,
        [
          nextLabel,
          nextOwner,
          nextWrapper,
          nextPlanNumber,
          jsonParam(nextAssumptions),
          nextActive,
          nextKind,
          nextSubtype,
          nextRsuBalanceMode,
          nextDisambiguator,
          nextSourceKind,
          finalIncludeInNetWorth,
          nextCurrency,
          nextBalancePriority,
          nextHoldingsPriority,
          nextTransactionsPriority,
          Math.trunc(accountId),
          nextParentId,
        ],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as AccountRecord) : null;
    });
  }

  async archiveAccount(accountId: number): Promise<ArchiveAccountResponse | null> {
    const id = Math.trunc(accountId);
    return this.withTransaction(async (client) => {
      const existingRes = await client.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [
        id,
      ]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const archivedAt = new Date().toISOString();
      const prevAssumptions =
        existing.assumptions_json && typeof existing.assumptions_json === 'object'
          ? (existing.assumptions_json as Record<string, unknown>)
          : {};
      const nextAssumptions = {
        ...prevAssumptions,
        archived_at: archivedAt,
        archived_reason: 'user',
      };

      const updatedRes = await client.query(
        `
        UPDATE accounts
        SET is_active = FALSE,
            parent_account_id = NULL,
            assumptions_json = $1::jsonb,
            updated_at = NOW()
        WHERE id = $2
        RETURNING *
        `,
        [jsonParam(nextAssumptions), id],
      );
      await client.query(
        'UPDATE accounts SET parent_account_id = NULL, include_in_net_worth = TRUE, updated_at = NOW() WHERE parent_account_id = $1 AND is_active = TRUE',
        [id],
      );
      await client.query(
        'UPDATE wealth_transactions SET duplicate_of_tx_id = NULL, updated_at = NOW() WHERE account_id = $1 OR duplicate_of_tx_id IN (SELECT id FROM wealth_transactions WHERE account_id = $1)',
        [id],
      );

      const ignoredRes = await client.query(
        `
        UPDATE wealth_provider_accounts
        SET sync_status = 'ignored',
            canonical_account_id = NULL,
            metadata_json = COALESCE(metadata_json, '{}'::jsonb) || jsonb_build_object('archived_from_account_id', $1::bigint),
            updated_at = NOW()
        WHERE canonical_account_id = $1
          AND sync_status IN ('linked', 'pending_review')
        RETURNING id
        `,
        [id],
      );

      const docCountRes = await client.query(
        `
        SELECT COUNT(*)::int AS cnt
        FROM documents
        WHERE account_id = $1
          AND status = 'active'
        `,
        [id],
      );

      const account = normalizeRow(updatedRes.rows[0]!) as unknown as AccountRecord;
      const ignoredIds = ignoredRes.rows.map((r) => Number(r.id));
      const linkedDocumentCount = Number(docCountRes.rows[0]?.cnt ?? 0);

      return {
        account,
        ignored_provider_account_ids: ignoredIds,
        linked_document_count: linkedDocumentCount,
      };
    });
  }

  async restoreAccount(accountId: number): Promise<RestoreAccountResponse | null> {
    const id = Math.trunc(accountId);
    return this.withTransaction(async (client) => {
      const existingRes = await client.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [
        id,
      ]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const prevAssumptions =
        existing.assumptions_json && typeof existing.assumptions_json === 'object'
          ? { ...(existing.assumptions_json as Record<string, unknown>) }
          : {};

      if (existing.is_active === true) {
        return {
          account: normalizeRow(existing) as unknown as AccountRecord,
          relinked_provider_account_ids: [],
        };
      }

      if (
        prevAssumptions.merged_into_account_id !== undefined &&
        prevAssumptions.merged_into_account_id !== null
      ) {
        throw new AccountRestoreConflictError('Merged duplicate accounts cannot be restored');
      }
      if (prevAssumptions.archived_reason !== 'user') {
        throw new AccountRestoreConflictError('Legacy inactive accounts cannot be restored');
      }

      delete prevAssumptions.archived_at;
      delete prevAssumptions.archived_reason;

      const updatedRes = await client.query(
        `
        UPDATE accounts
        SET is_active = TRUE,
            assumptions_json = $1::jsonb,
            updated_at = NOW()
        WHERE id = $2
        RETURNING *
        `,
        [jsonParam(prevAssumptions), id],
      );

      const relinkedRes = await client.query(
        `
        UPDATE wealth_provider_accounts wpa
        SET sync_status = 'linked',
            canonical_account_id = $1,
            metadata_json = COALESCE(wpa.metadata_json, '{}'::jsonb) - 'archived_from_account_id',
            updated_at = NOW()
        FROM wealth_connections wc
        WHERE wpa.connection_id = wc.id
          AND wpa.sync_status = 'ignored'
          AND wpa.canonical_account_id IS NULL
          AND (wpa.metadata_json->>'archived_from_account_id') = $2
        RETURNING wpa.id
        `,
        [id, String(id)],
      );

      const account = normalizeRow(updatedRes.rows[0]!) as unknown as AccountRecord;
      const relinkedIds = relinkedRes.rows.map((r) => Number(r.id));
      return {
        account,
        relinked_provider_account_ids: relinkedIds,
      };
    });
  }

  // --- Phase 2: Document Parse & Line Items ---

  async saveDocumentParse(
    docId: string,
    opts: SaveDocumentParseInput,
  ): Promise<DocumentRecord | null> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      throw new Error('Invalid document UUID');
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE documents
        SET doc_owner = $1,
            doc_category = $2,
            institution = $3,
            parser_name = $4,
            parser_version = $5,
            parse_status = $6,
            parse_metadata_json = $7::jsonb,
            account_id = COALESCE($8, account_id),
            tax_year = COALESCE($9, tax_year),
            parsed_at = NOW(),
            updated_at = NOW()
        WHERE id = $10::uuid
        RETURNING *
        `,
        [
          opts.docOwner,
          stripNulNullable(opts.docCategory),
          stripNulNullable(opts.institution),
          stripNul(opts.parserName),
          stripNul(opts.parserVersion),
          opts.parseStatus,
          jsonParam(opts.parseMetadataJson),
          opts.accountId ?? null,
          opts.taxYear ?? null,
          parsedId,
        ],
      );
      return normalizeDocRow(res.rows[0]);
    });
  }

  async replaceDocumentLineItems(
    docId: string,
    items: LineItemInsertInput[],
    opts?: { preserveOverridden?: boolean },
  ): Promise<LineItemRecord[]> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      throw new Error('Invalid document UUID');
    }
    const preserveOverridden = opts?.preserveOverridden ?? true;

    return this.withTransaction(async (client) => {
      if (preserveOverridden) {
        await client.query(
          `
          DELETE FROM line_items
          WHERE document_id = $1::uuid
            AND confidence_status <> 'overridden'
          `,
          [parsedId],
        );
      } else {
        await client.query('DELETE FROM line_items WHERE document_id = $1::uuid', [parsedId]);
      }

      const inserted: LineItemRecord[] = [];
      for (const item of items) {
        const res = await client.query(
          `
          INSERT INTO line_items (
              document_id, account_id, tax_year, page_number, category, label,
              raw_line, amount_cents, owner, jurisdiction, state_code, taxable_fed, taxable_ca,
              taxable_ny, taxable_fica, amount_scope, pay_period_start, pay_period_end,
              parser_tier, confidence_status, reconciliation_status, reconciliation_note,
              explanation, statement_date, source_metadata_json
          )
          VALUES (
              $1::uuid, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, $11, $12, $13,
              $14, $15, $16, $17, $18,
              $19, $20, $21, $22,
              $23, $24, $25::jsonb
          )
          RETURNING *
          `,
          [
            parsedId,
            item.account_id ?? null,
            Math.trunc(item.tax_year),
            item.page_number ?? null,
            stripNul(String(item.category)),
            stripNul(String(item.label)),
            stripNulNullable(item.raw_line),
            Math.trunc(item.amount_cents),
            String(item.owner ?? 'joint'),
            String(item.jurisdiction ?? 'all'),
            stripNulNullable(item.state_code),
            Boolean(item.taxable_fed ?? true),
            Boolean(item.taxable_ca ?? true),
            Boolean(item.taxable_ny ?? false),
            Boolean(item.taxable_fica ?? false),
            String(item.amount_scope ?? 'period'),
            item.pay_period_start ?? null,
            item.pay_period_end ?? null,
            String(item.parser_tier ?? 'tier1'),
            String(item.confidence_status ?? 'confirmed'),
            String(item.reconciliation_status ?? 'active'),
            stripNulNullable(item.reconciliation_note),
            stripNulNullable(item.explanation),
            item.statement_date ?? null,
            jsonParam(item.source_metadata_json ?? {}),
          ],
        );
        if (res.rows[0]) {
          inserted.push(normalizePageRow<LineItemRecord>(res.rows[0]));
        }
      }
      return inserted;
    });
  }

  async listLineItems(opts?: ListLineItemsOptions): Promise<LineItemRecord[]> {
    const taxYear = opts?.taxYear ?? null;
    const rawDocId = opts?.documentId ?? null;
    const parsedDocId = rawDocId !== null ? parseUuid(rawDocId) : null;
    if (rawDocId !== null && parsedDocId === null) {
      return [];
    }
    const activeDocsOnly = opts?.activeDocsOnly ?? true;

    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT li.*
        FROM line_items li
        JOIN documents d ON d.id = li.document_id
        WHERE ($1::integer IS NULL OR li.tax_year = $2::integer)
          AND ($3::uuid IS NULL OR li.document_id = $4::uuid)
          AND ($5::boolean = FALSE OR d.status = 'active')
        ORDER BY li.tax_year DESC, li.document_id ASC, li.page_number ASC NULLS LAST, li.id ASC
        `,
        [taxYear, taxYear, parsedDocId, parsedDocId, activeDocsOnly],
      );
      return res.rows.map((row) => normalizePageRow<LineItemRecord>(row));
    });
  }

  async getLineItem(itemId: number): Promise<LineItemRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM line_items WHERE id = $1', [
        Math.trunc(itemId),
      ]);
      const row = res.rows[0];
      return row ? normalizePageRow<LineItemRecord>(row) : null;
    });
  }

  async updateLineItemReconciliation(
    updates:
      Map<number, [ReconciliationStatus, string]> | Record<number, [ReconciliationStatus, string]>,
  ): Promise<number> {
    const entries: [number, [ReconciliationStatus, string]][] =
      updates instanceof Map
        ? Array.from(updates.entries())
        : Object.entries(updates).map(([k, v]) => [Number(k), v]);

    if (entries.length === 0) {
      return 0;
    }

    return this.withTransaction(async (client) => {
      let updated = 0;
      for (const [itemId, [reconStatus, note]] of entries) {
        const res = await client.query(
          `
          UPDATE line_items
          SET reconciliation_status = $1,
              reconciliation_note = $2,
              updated_at = NOW()
          WHERE id = $3
            AND confidence_status <> 'excluded'
            AND reconciliation_status <> 'excluded_user'
          `,
          [reconStatus, stripNulNullable(note), Math.trunc(itemId)],
        );
        updated += res.rowCount ?? 0;
      }
      return updated;
    });
  }

  async overrideLineItem(
    itemId: number,
    input: OverrideLineItemDbInput,
  ): Promise<LineItemRecord | null> {
    return this.withTransaction(async (client) => {
      const beforeRes = await client.query('SELECT * FROM line_items WHERE id = $1', [
        Math.trunc(itemId),
      ]);
      const before = beforeRes.rows[0];
      if (!before) {
        return null;
      }

      const beforeSnapshot = {
        amount_cents: before.amount_cents,
        category: before.category,
        taxable_fed: before.taxable_fed,
        taxable_ca: before.taxable_ca,
        taxable_ny: before.taxable_ny,
        taxable_fica: before.taxable_fica,
        confidence_status: before.confidence_status,
        reconciliation_status: before.reconciliation_status,
      };

      const newAmount =
        input.amountCents !== undefined && input.amountCents !== null
          ? Math.trunc(input.amountCents)
          : before.amount_cents;
      const newCategory =
        input.category !== undefined && input.category !== null
          ? stripNul(input.category.trim())
          : before.category;
      const newFed =
        input.taxableFed !== undefined && input.taxableFed !== null
          ? Boolean(input.taxableFed)
          : before.taxable_fed;
      const newCa =
        input.taxableCa !== undefined && input.taxableCa !== null
          ? Boolean(input.taxableCa)
          : before.taxable_ca;
      const newNy =
        input.taxableNy !== undefined && input.taxableNy !== null
          ? Boolean(input.taxableNy)
          : before.taxable_ny;
      const newFica =
        input.taxableFica !== undefined && input.taxableFica !== null
          ? Boolean(input.taxableFica)
          : before.taxable_fica;

      let newConf: string;
      let newRecon: string;
      let action: string;
      if (input.exclude === true) {
        newConf = 'excluded';
        newRecon = 'excluded_user';
        action = 'exclude';
      } else if (input.exclude === false) {
        newConf = 'overridden';
        newRecon = 'active';
        action = 'restore';
      } else {
        newConf = 'overridden';
        newRecon =
          before.reconciliation_status === 'excluded_user'
            ? 'active'
            : String(before.reconciliation_status);
        action = 'override';
      }

      const origAmount =
        before.original_amount_cents !== null && before.original_amount_cents !== undefined
          ? before.original_amount_cents
          : before.amount_cents;
      const origCat =
        before.original_category !== null && before.original_category !== undefined
          ? before.original_category
          : before.category;

      const afterRes = await client.query(
        `
        UPDATE line_items
        SET amount_cents = $1,
            category = $2,
            taxable_fed = $3,
            taxable_ca = $4,
            taxable_ny = $5,
            taxable_fica = $6,
            confidence_status = $7,
            reconciliation_status = $8,
            original_amount_cents = $9,
            original_category = $10,
            updated_at = NOW()
        WHERE id = $11
        RETURNING *
        `,
        [
          newAmount,
          newCategory,
          newFed,
          newCa,
          newNy,
          newFica,
          newConf,
          newRecon,
          origAmount,
          origCat,
          Math.trunc(itemId),
        ],
      );
      const after = afterRes.rows[0];
      if (!after) {
        throw new Error('Failed to update line item');
      }

      const afterSnapshot = {
        amount_cents: after.amount_cents,
        category: after.category,
        taxable_fed: after.taxable_fed,
        taxable_ca: after.taxable_ca,
        taxable_ny: after.taxable_ny,
        taxable_fica: after.taxable_fica,
        confidence_status: after.confidence_status,
        reconciliation_status: after.reconciliation_status,
      };

      const reason = input.reason ? stripNul(input.reason.trim()) : null;
      await client.query(
        `
        INSERT INTO line_item_overrides_audit (
            line_item_id, user_id, action, before_json, after_json, reason
        )
        VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)
        `,
        [
          Math.trunc(itemId),
          input.userId,
          action,
          jsonParam(beforeSnapshot),
          jsonParam(afterSnapshot),
          reason || null,
        ],
      );

      return normalizePageRow<LineItemRecord>(after);
    });
  }

  async confirmLineItem(
    itemId: number,
    opts: { userId: number | null },
  ): Promise<LineItemRecord | null> {
    return this.withTransaction(async (client) => {
      const beforeRes = await client.query('SELECT * FROM line_items WHERE id = $1', [
        Math.trunc(itemId),
      ]);
      const before = beforeRes.rows[0];
      if (!before) {
        return null;
      }

      const afterRes = await client.query(
        `
        UPDATE line_items
        SET confidence_status = 'confirmed',
            updated_at = NOW()
        WHERE id = $1
        RETURNING *
        `,
        [Math.trunc(itemId)],
      );
      const after = afterRes.rows[0];
      if (!after) {
        throw new Error('Failed to confirm line item');
      }

      await client.query(
        `
        INSERT INTO line_item_overrides_audit (
            line_item_id, user_id, action, before_json, after_json, reason
        )
        VALUES ($1, $2, 'confirm', $3::jsonb, $4::jsonb, $5)
        `,
        [
          Math.trunc(itemId),
          opts.userId,
          jsonParam({ confidence_status: before.confidence_status }),
          jsonParam({ confidence_status: 'confirmed' }),
          'User confirmed Tier 2 extracted item',
        ],
      );

      return normalizePageRow<LineItemRecord>(after);
    });
  }

  async listLineItemAudit(itemId: number): Promise<LineItemAuditRecord[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT a.*, u.username
        FROM line_item_overrides_audit a
        LEFT JOIN users u ON u.id = a.user_id
        WHERE a.line_item_id = $1
        ORDER BY a.id DESC
        `,
        [Math.trunc(itemId)],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as LineItemAuditRecord);
    });
  }

  // --- Phase 2: Label Mappings ---

  async listLabelMappings(institution: string | null = null): Promise<LabelMappingRecord[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM label_mappings
        WHERE ($1::text IS NULL OR lower(institution) = lower($2::text))
        ORDER BY institution ASC, raw_label ASC
        `,
        [institution, institution],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as LabelMappingRecord);
    });
  }

  async upsertLabelMapping(input: UpsertLabelMappingInput): Promise<LabelMappingRecord> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO label_mappings (
            institution, raw_label, mapped_category,
            taxable_fed, taxable_ca, taxable_ny, taxable_fica, explanation
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (institution, raw_label) DO UPDATE SET
            mapped_category = EXCLUDED.mapped_category,
            taxable_fed = EXCLUDED.taxable_fed,
            taxable_ca = EXCLUDED.taxable_ca,
            taxable_ny = EXCLUDED.taxable_ny,
            taxable_fica = EXCLUDED.taxable_fica,
            explanation = EXCLUDED.explanation,
            updated_at = NOW()
        RETURNING *
        `,
        [
          stripNul(input.institution.trim()),
          stripNul(input.raw_label.trim()),
          stripNul(input.mapped_category.trim()),
          Boolean(input.taxable_fed),
          Boolean(input.taxable_ca),
          Boolean(input.taxable_ny),
          Boolean(input.taxable_fica ?? false),
          input.explanation ? stripNul(input.explanation.trim()) || null : null,
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert label mapping');
      }
      return normalizeRow(row) as unknown as LabelMappingRecord;
    });
  }

  // --- Phase 2: Nextcloud Move Log ---

  async recordMoveLog(input: RecordMoveLogInput): Promise<MoveLogRecord> {
    const parsedId = parseUuid(input.documentId);
    if (parsedId === null) {
      throw new Error('Invalid document UUID');
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO nextcloud_move_log (
            document_id, from_path, to_path, reason, status, initiated_by
        )
        VALUES ($1::uuid, $2, $3, $4, 'moved', $5)
        RETURNING *
        `,
        [
          parsedId,
          stripNul(input.fromPath),
          stripNul(input.toPath),
          stripNul(input.reason),
          stripNul(input.initiatedBy),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to record move log');
      }
      return normalizePageRow<MoveLogRecord>(row);
    });
  }

  async listMoveLogs(limit = 100): Promise<MoveLogRecord[]> {
    const clamped = Math.max(1, Math.min(Math.trunc(limit), 500));
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT m.*, d.original_filename
        FROM nextcloud_move_log m
        LEFT JOIN documents d ON d.id = m.document_id
        ORDER BY m.id DESC
        LIMIT $1
        `,
        [clamped],
      );
      return res.rows.map((row) => normalizePageRow<MoveLogRecord>(row));
    });
  }

  async getMoveLog(moveId: number): Promise<MoveLogRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM nextcloud_move_log WHERE id = $1', [
        Math.trunc(moveId),
      ]);
      const row = res.rows[0];
      return row ? normalizePageRow<MoveLogRecord>(row) : null;
    });
  }

  async markMoveUndone(moveId: number): Promise<MoveLogRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE nextcloud_move_log
        SET status = 'undone',
            undone_at = NOW()
        WHERE id = $1
        RETURNING *
        `,
        [Math.trunc(moveId)],
      );
      const row = res.rows[0];
      return row ? normalizePageRow<MoveLogRecord>(row) : null;
    });
  }

  async updateDocumentPathAfterMove(
    docId: string,
    opts: UpdateDocumentPathInput,
  ): Promise<DocumentRecord | null> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      throw new Error('Invalid document UUID');
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE documents
        SET nextcloud_path = $1,
            folder_path = $2,
            original_filename = $3,
            tax_year = COALESCE($4, tax_year),
            nextcloud_etag = COALESCE($5, nextcloud_etag),
            updated_at = NOW()
        WHERE id = $6::uuid
        RETURNING *
        `,
        [
          stripNul(opts.nextcloudPath),
          stripNul(opts.folderPath),
          stripNul(opts.originalFilename),
          opts.taxYear,
          opts.nextcloudEtag ?? null,
          parsedId,
        ],
      );
      return normalizeDocRow(res.rows[0]);
    });
  }

  async resolveDuplicateDocuments(opts: {
    canonicalDocumentId: string;
    duplicateDocumentIds: string[];
    action: DuplicateResolveAction;
    userId: number | null;
    reason?: string;
  }): Promise<{
    processedDocumentIds: string[];
    preservedOverridesCount: number;
    affectedTaxYears: number[];
  }> {
    const canonicalId = parseUuid(opts.canonicalDocumentId);
    if (canonicalId === null) {
      throw new Error('Invalid canonical document UUID');
    }

    const reasonText = stripNul(opts.reason?.trim() || 'Resolved duplicate document');
    const nowIso = new Date().toISOString();

    return this.withTransaction(async (client) => {
      const canonicalRes = await client.query(
        'SELECT * FROM documents WHERE id = $1::uuid FOR UPDATE',
        [canonicalId],
      );
      const canonicalDoc = normalizeDocRow(canonicalRes.rows[0]);
      if (!canonicalDoc || canonicalDoc.status !== 'active') {
        throw new Error('Canonical document not found or not active');
      }

      const affectedYears = new Set<number>();
      if (canonicalDoc.tax_year !== null && canonicalDoc.tax_year !== undefined) {
        affectedYears.add(Number(canonicalDoc.tax_year));
      }

      const canonicalItemsRes = await client.query(
        'SELECT * FROM line_items WHERE document_id = $1::uuid ORDER BY id ASC',
        [canonicalId],
      );
      const canonicalItems = canonicalItemsRes.rows.map((row) =>
        normalizePageRow<LineItemRecord>(row),
      );

      const matchKeyFor = (li: LineItemRecord): string =>
        [
          li.amount_scope,
          li.original_category ?? li.category,
          li.label.trim().toLowerCase(),
          String(li.original_amount_cents ?? li.amount_cents),
          li.pay_period_start ?? '',
          li.pay_period_end ?? '',
          li.statement_date ?? '',
        ].join('\0');

      const canonicalByKey = new Map<string, LineItemRecord[]>();
      for (const cli of canonicalItems) {
        const key = matchKeyFor(cli);
        const bucket = canonicalByKey.get(key);
        if (bucket) {
          bucket.push(cli);
        } else {
          canonicalByKey.set(key, [cli]);
        }
      }

      const processedDocumentIds: string[] = [];
      const seenDupIds = new Set<string>();
      let preservedOverridesCount = 0;

      for (const rawDupId of opts.duplicateDocumentIds) {
        const dupId = parseUuid(rawDupId);
        if (dupId === null || dupId === canonicalId || seenDupIds.has(dupId)) {
          continue;
        }
        seenDupIds.add(dupId);

        const dupRes = await client.query(
          'SELECT * FROM documents WHERE id = $1::uuid FOR UPDATE',
          [dupId],
        );
        const dupDoc = normalizeDocRow(dupRes.rows[0]);
        if (!dupDoc) {
          continue;
        }

        if (dupDoc.tax_year !== null && dupDoc.tax_year !== undefined) {
          affectedYears.add(Number(dupDoc.tax_year));
        }

        const dupItemsRes = await client.query(
          'SELECT * FROM line_items WHERE document_id = $1::uuid ORDER BY id ASC',
          [dupId],
        );
        const dupItems = dupItemsRes.rows.map((row) => normalizePageRow<LineItemRecord>(row));

        const auditedItemIds = new Set<number>();
        if (dupItems.length > 0) {
          const auditRes = await client.query(
            `
            SELECT DISTINCT line_item_id
            FROM line_item_overrides_audit
            WHERE line_item_id = ANY($1::bigint[])
            `,
            [dupItems.map((i) => Math.trunc(i.id))],
          );
          for (const row of auditRes.rows) {
            auditedItemIds.add(Number(row.line_item_id));
          }
        }

        const usedCanonicalIds = new Set<number>();

        for (const dItem of dupItems) {
          const hasOverride =
            dItem.confidence_status === 'overridden' ||
            dItem.confidence_status === 'excluded' ||
            auditedItemIds.has(dItem.id);
          if (!hasOverride) {
            continue;
          }

          const candidates = canonicalByKey.get(matchKeyFor(dItem)) ?? [];
          const target = candidates.find((c) => !usedCanonicalIds.has(c.id)) ?? null;

          if (target !== null) {
            usedCanonicalIds.add(target.id);
            const beforeSnapshot = {
              amount_cents: target.amount_cents,
              category: target.category,
              taxable_fed: target.taxable_fed,
              taxable_ca: target.taxable_ca,
              taxable_ny: target.taxable_ny,
              taxable_fica: target.taxable_fica,
              confidence_status: target.confidence_status,
              reconciliation_status: target.reconciliation_status,
            };

            if (
              target.confidence_status !== 'overridden' &&
              target.confidence_status !== 'excluded'
            ) {
              const origAmount =
                target.original_amount_cents !== null && target.original_amount_cents !== undefined
                  ? target.original_amount_cents
                  : target.amount_cents;
              const origCat =
                target.original_category !== null && target.original_category !== undefined
                  ? target.original_category
                  : target.category;

              await client.query(
                `
                UPDATE line_items
                SET amount_cents = $1,
                    category = $2,
                    taxable_fed = $3,
                    taxable_ca = $4,
                    taxable_ny = $5,
                    taxable_fica = $6,
                    confidence_status = $7,
                    reconciliation_status = $8,
                    reconciliation_note = $9,
                    original_amount_cents = $10,
                    original_category = $11,
                    updated_at = NOW()
                WHERE id = $12
                `,
                [
                  Math.trunc(dItem.amount_cents),
                  stripNul(String(dItem.category)),
                  Boolean(dItem.taxable_fed),
                  Boolean(dItem.taxable_ca),
                  Boolean(dItem.taxable_ny),
                  Boolean(dItem.taxable_fica),
                  dItem.confidence_status,
                  dItem.reconciliation_status,
                  stripNulNullable(dItem.reconciliation_note),
                  Math.trunc(origAmount),
                  stripNul(String(origCat)),
                  Math.trunc(target.id),
                ],
              );

              target.original_amount_cents = origAmount;
              target.original_category = origCat;
              target.amount_cents = dItem.amount_cents;
              target.category = dItem.category;
              target.taxable_fed = dItem.taxable_fed;
              target.taxable_ca = dItem.taxable_ca;
              target.taxable_ny = dItem.taxable_ny;
              target.taxable_fica = dItem.taxable_fica;
              target.confidence_status = dItem.confidence_status;
              target.reconciliation_status = dItem.reconciliation_status;
              target.reconciliation_note = dItem.reconciliation_note;
            }

            await client.query(
              `
              UPDATE line_item_overrides_audit
              SET line_item_id = $1
              WHERE line_item_id = $2
              `,
              [Math.trunc(target.id), Math.trunc(dItem.id)],
            );

            await client.query(
              `
              INSERT INTO line_item_overrides_audit (
                  line_item_id, user_id, action, before_json, after_json, reason
              )
              VALUES ($1, $2, 'dedup_merge', $3::jsonb, $4::jsonb, $5)
              `,
              [
                Math.trunc(target.id),
                opts.userId,
                jsonParam(beforeSnapshot),
                jsonParam({
                  amount_cents: target.amount_cents,
                  category: target.category,
                  taxable_fed: target.taxable_fed,
                  taxable_ca: target.taxable_ca,
                  taxable_ny: target.taxable_ny,
                  taxable_fica: target.taxable_fica,
                  confidence_status: target.confidence_status,
                  reconciliation_status: target.reconciliation_status,
                  merged_from_document_id: dupId,
                }),
                reasonText,
              ],
            );
            preservedOverridesCount += 1;
          } else {
            await client.query(
              `
              UPDATE line_items
              SET document_id = $1::uuid,
                  updated_at = NOW()
              WHERE id = $2
              `,
              [canonicalId, Math.trunc(dItem.id)],
            );

            await client.query(
              `
              INSERT INTO line_item_overrides_audit (
                  line_item_id, user_id, action, before_json, after_json, reason
              )
              VALUES ($1, $2, 'dedup_merge', $3::jsonb, $4::jsonb, $5)
              `,
              [
                Math.trunc(dItem.id),
                opts.userId,
                jsonParam({ document_id: dupId }),
                jsonParam({ document_id: canonicalId }),
                reasonText,
              ],
            );
            preservedOverridesCount += 1;
          }
        }

        await client.query(
          `
          UPDATE rsu_vests
          SET reconciled_document_id = $1::uuid,
              updated_at = NOW()
          WHERE reconciled_document_id = $2::uuid
          `,
          [canonicalId, dupId],
        );

        await client.query(
          `
          UPDATE prior_year_returns
          SET source_document_id = $1::uuid,
              updated_at = NOW()
          WHERE source_document_id = $2::uuid
          `,
          [canonicalId, dupId],
        );

        if (opts.action === 'archive') {
          await client.query(
            `
            UPDATE documents
            SET status = 'archived_duplicate',
                duplicate_of_document_id = $1::uuid,
                parse_metadata_json = COALESCE(parse_metadata_json, '{}'::jsonb) || $2::jsonb,
                updated_at = NOW()
            WHERE id = $3::uuid
            `,
            [
              canonicalId,
              jsonParam({
                duplicate_of_document_id: canonicalId,
                duplicate_resolved_reason: reasonText,
                duplicate_resolved_at: nowIso,
              }),
              dupId,
            ],
          );
        } else {
          await client.query('DELETE FROM documents WHERE id = $1::uuid', [dupId]);
        }

        processedDocumentIds.push(dupId);
      }

      return {
        processedDocumentIds,
        preservedOverridesCount,
        affectedTaxYears: Array.from(affectedYears).sort((a, b) => a - b),
      };
    });
  }

  async getTaxConfig(taxYear: number): Promise<TaxConfigRow | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM tax_configs WHERE tax_year = $1', [
        Math.trunc(taxYear),
      ]);
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as TaxConfigRow) : null;
    });
  }

  async upsertTaxConfig(taxYear: number, configJson: TaxConfig): Promise<TaxConfigRow> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO tax_configs (tax_year, config_json)
        VALUES ($1, $2::jsonb)
        ON CONFLICT (tax_year) DO UPDATE SET
            config_json = EXCLUDED.config_json,
            updated_at = NOW()
        RETURNING *
        `,
        [Math.trunc(taxYear), jsonParam(configJson)],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert tax config');
      }
      return normalizeRow(row) as unknown as TaxConfigRow;
    });
  }

  async getPriorYearReturn(taxYear: number): Promise<PriorYearReturnRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM prior_year_returns WHERE tax_year = $1', [
        Math.trunc(taxYear),
      ]);
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      const out = normalizeRow(row);
      if (out.source_document_id !== undefined && out.source_document_id !== null) {
        out.source_document_id = String(out.source_document_id);
      }
      return out as unknown as PriorYearReturnRecord;
    });
  }

  async upsertPriorYearReturn(
    taxYear: number,
    data: UpsertPriorYearInput,
  ): Promise<PriorYearReturnRecord> {
    const sourceDocId = data.source_document_id ? parseUuid(data.source_document_id) : null;
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO prior_year_returns (
            tax_year, filing_status, fed_agi_cents, fed_total_tax_cents,
            ca_agi_cents, ca_total_tax_cents, ny_agi_cents, ny_total_tax_cents,
            fed_cap_loss_carryforward_cents, ca_cap_loss_carryforward_cents,
            state_returns_json, source_document_id, confirmed, notes
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::uuid, $13, $14)
        ON CONFLICT (tax_year) DO UPDATE SET
            filing_status = EXCLUDED.filing_status,
            fed_agi_cents = EXCLUDED.fed_agi_cents,
            fed_total_tax_cents = EXCLUDED.fed_total_tax_cents,
            ca_agi_cents = EXCLUDED.ca_agi_cents,
            ca_total_tax_cents = EXCLUDED.ca_total_tax_cents,
            ny_agi_cents = EXCLUDED.ny_agi_cents,
            ny_total_tax_cents = EXCLUDED.ny_total_tax_cents,
            fed_cap_loss_carryforward_cents = EXCLUDED.fed_cap_loss_carryforward_cents,
            ca_cap_loss_carryforward_cents = EXCLUDED.ca_cap_loss_carryforward_cents,
            state_returns_json = EXCLUDED.state_returns_json,
            source_document_id = COALESCE(EXCLUDED.source_document_id, prior_year_returns.source_document_id),
            confirmed = EXCLUDED.confirmed,
            notes = EXCLUDED.notes,
            updated_at = NOW()
        RETURNING *
        `,
        [
          Math.trunc(taxYear),
          String(data.filing_status ?? 'mfj'),
          Math.trunc(data.fed_agi_cents ?? 0),
          Math.trunc(data.fed_total_tax_cents ?? 0),
          Math.trunc(data.ca_agi_cents ?? 0),
          Math.trunc(data.ca_total_tax_cents ?? 0),
          Math.trunc(data.ny_agi_cents ?? 0),
          Math.trunc(data.ny_total_tax_cents ?? 0),
          Math.trunc(data.fed_cap_loss_carryforward_cents ?? 0),
          Math.trunc(data.ca_cap_loss_carryforward_cents ?? 0),
          jsonParam(data.state_returns_json ?? {}),
          sourceDocId,
          Boolean(data.confirmed ?? false),
          stripNulNullable(data.notes),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert prior year return');
      }
      const out = normalizeRow(row);
      if (out.source_document_id !== undefined && out.source_document_id !== null) {
        out.source_document_id = String(out.source_document_id);
      }
      return out as unknown as PriorYearReturnRecord;
    });
  }

  // --- Phase 2: RSU Grants, Vests & Estimated Payments ---

  async listRsuGrants(): Promise<RsuGrantRecord[]> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM rsu_grants ORDER BY grant_label ASC');
      return res.rows.map((row) => normalizeRow(row) as unknown as RsuGrantRecord);
    });
  }

  async getRsuGrant(grantId: number): Promise<RsuGrantRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT * FROM rsu_grants WHERE id = $1', [
        Math.trunc(grantId),
      ]);
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as RsuGrantRecord) : null;
    });
  }

  async upsertRsuGrant(data: UpsertRsuGrantInput): Promise<RsuGrantRecord> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO rsu_grants (
            grant_label, ticker, assumed_share_price_cents,
            ny_allocation_pct, ca_allocation_pct, state_allocations_json,
            owner, employer, ny_workdays, total_workdays, grant_date, notes
        )
        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (grant_label) DO UPDATE SET
            ticker = CASE WHEN EXCLUDED.ticker <> '' THEN EXCLUDED.ticker ELSE rsu_grants.ticker END,
            assumed_share_price_cents = COALESCE(EXCLUDED.assumed_share_price_cents, rsu_grants.assumed_share_price_cents),
            ny_allocation_pct = EXCLUDED.ny_allocation_pct,
            ca_allocation_pct = EXCLUDED.ca_allocation_pct,
            state_allocations_json = CASE
                WHEN EXCLUDED.state_allocations_json <> '{}'::jsonb THEN EXCLUDED.state_allocations_json
                ELSE rsu_grants.state_allocations_json
            END,
            owner = EXCLUDED.owner,
            employer = CASE WHEN EXCLUDED.employer <> '' THEN EXCLUDED.employer ELSE rsu_grants.employer END,
            ny_workdays = COALESCE(EXCLUDED.ny_workdays, rsu_grants.ny_workdays),
            total_workdays = COALESCE(EXCLUDED.total_workdays, rsu_grants.total_workdays),
            grant_date = COALESCE(EXCLUDED.grant_date, rsu_grants.grant_date),
            notes = COALESCE(EXCLUDED.notes, rsu_grants.notes),
            updated_at = NOW()
        RETURNING *
        `,
        [
          stripNul(String(data.grant_label).trim()),
          stripNul(String(data.ticker ?? '').trim()),
          data.assumed_share_price_cents ?? null,
          data.ny_allocation_pct ?? 0,
          data.ca_allocation_pct ?? 100,
          jsonParam(data.state_allocations_json ?? {}),
          String(data.owner ?? 'user'),
          stripNul(String(data.employer ?? '').trim()),
          data.ny_workdays ?? null,
          data.total_workdays ?? null,
          data.grant_date ?? null,
          stripNulNullable(data.notes),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert RSU grant');
      }
      return normalizeRow(row) as unknown as RsuGrantRecord;
    });
  }

  async updateRsuGrant(grantId: number, data: UpdateRsuGrantInput): Promise<RsuGrantRecord | null> {
    return this.withTransaction(async (client) => {
      const existingRes = await client.query('SELECT * FROM rsu_grants WHERE id = $1', [
        Math.trunc(grantId),
      ]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const grantLabel = data.grant_label
        ? stripNul(String(data.grant_label).trim())
        : existing.grant_label;
      const owner = data.owner === 'user' || data.owner === 'spouse' ? data.owner : existing.owner;
      const employer =
        data.employer !== undefined && data.employer !== null
          ? stripNul(String(data.employer).trim())
          : existing.employer;
      const ticker =
        data.ticker !== undefined && data.ticker !== null
          ? stripNul(String(data.ticker))
          : existing.ticker;
      const assumedPrice =
        'assumed_share_price_cents' in data
          ? data.assumed_share_price_cents
          : existing.assumed_share_price_cents;
      const nyAlloc =
        'ny_allocation_pct' in data &&
        data.ny_allocation_pct !== null &&
        data.ny_allocation_pct !== undefined
          ? data.ny_allocation_pct
          : existing.ny_allocation_pct;
      const caAlloc =
        'ca_allocation_pct' in data &&
        data.ca_allocation_pct !== null &&
        data.ca_allocation_pct !== undefined
          ? data.ca_allocation_pct
          : existing.ca_allocation_pct;
      const stateAllocJson =
        'state_allocations_json' in data &&
        data.state_allocations_json &&
        typeof data.state_allocations_json === 'object'
          ? data.state_allocations_json
          : (existing.state_allocations_json ?? {});
      const nyWorkdays = 'ny_workdays' in data ? data.ny_workdays : existing.ny_workdays;
      const totalWorkdays =
        'total_workdays' in data ? data.total_workdays : existing.total_workdays;
      const grantDate = 'grant_date' in data ? data.grant_date : existing.grant_date;
      const notes =
        data.notes !== undefined && data.notes !== null
          ? stripNul(String(data.notes))
          : existing.notes;

      const res = await client.query(
        `
        UPDATE rsu_grants
        SET grant_label = $1,
            owner = $2,
            employer = $3,
            ticker = $4,
            assumed_share_price_cents = $5,
            ny_allocation_pct = $6,
            ca_allocation_pct = $7,
            state_allocations_json = $8::jsonb,
            ny_workdays = $9,
            total_workdays = $10,
            grant_date = $11,
            notes = $12,
            updated_at = NOW()
        WHERE id = $13
        RETURNING *
        `,
        [
          grantLabel,
          owner,
          employer,
          ticker,
          assumedPrice ?? null,
          nyAlloc,
          caAlloc,
          jsonParam(stateAllocJson),
          nyWorkdays ?? null,
          totalWorkdays ?? null,
          grantDate ?? null,
          notes ?? null,
          Math.trunc(grantId),
        ],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as RsuGrantRecord) : null;
    });
  }

  async listRsuVests(grantId: number | null = null): Promise<RsuVestRecord[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM rsu_vests
        WHERE ($1::bigint IS NULL OR grant_id = $2::bigint)
        ORDER BY vest_date ASC, id ASC
        `,
        [grantId, grantId],
      );
      return res.rows.map((row) => {
        const item = normalizeRow(row);
        if (item.reconciled_document_id !== undefined && item.reconciled_document_id !== null) {
          item.reconciled_document_id = String(item.reconciled_document_id);
        }
        return item as unknown as RsuVestRecord;
      });
    });
  }

  async upsertRsuVest(data: UpsertRsuVestInput): Promise<RsuVestRecord> {
    const docId = data.reconciled_document_id ? parseUuid(data.reconciled_document_id) : null;
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO rsu_vests (
            grant_id, vest_date, shares, status, actual_fmv_cents,
            actual_gross_cents, tax_shares_sold, net_shares,
            sale_price_cents, total_taxes_cents, reconciled_document_id
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid)
        ON CONFLICT (grant_id, vest_date) DO UPDATE SET
            shares = EXCLUDED.shares,
            status = EXCLUDED.status,
            actual_fmv_cents = COALESCE(EXCLUDED.actual_fmv_cents, rsu_vests.actual_fmv_cents),
            actual_gross_cents = COALESCE(EXCLUDED.actual_gross_cents, rsu_vests.actual_gross_cents),
            tax_shares_sold = COALESCE(EXCLUDED.tax_shares_sold, rsu_vests.tax_shares_sold),
            net_shares = COALESCE(EXCLUDED.net_shares, rsu_vests.net_shares),
            sale_price_cents = COALESCE(EXCLUDED.sale_price_cents, rsu_vests.sale_price_cents),
            total_taxes_cents = COALESCE(EXCLUDED.total_taxes_cents, rsu_vests.total_taxes_cents),
            reconciled_document_id = COALESCE(EXCLUDED.reconciled_document_id, rsu_vests.reconciled_document_id),
            updated_at = NOW()
        RETURNING *
        `,
        [
          Math.trunc(data.grant_id),
          data.vest_date,
          data.shares,
          String(data.status ?? 'projected'),
          data.actual_fmv_cents ?? null,
          data.actual_gross_cents ?? null,
          data.tax_shares_sold ?? null,
          data.net_shares ?? null,
          data.sale_price_cents ?? null,
          data.total_taxes_cents ?? null,
          docId,
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert RSU vest');
      }
      const item = normalizeRow(row);
      if (item.reconciled_document_id !== undefined && item.reconciled_document_id !== null) {
        item.reconciled_document_id = String(item.reconciled_document_id);
      }
      return item as unknown as RsuVestRecord;
    });
  }

  async updateRsuVest(vestId: number, data: UpdateRsuVestInput): Promise<RsuVestRecord | null> {
    return this.withTransaction(async (client) => {
      const existingRes = await client.query('SELECT * FROM rsu_vests WHERE id = $1', [
        Math.trunc(vestId),
      ]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const docId = data.reconciled_document_id
        ? parseUuid(data.reconciled_document_id)
        : existing.reconciled_document_id;

      const res = await client.query(
        `
        UPDATE rsu_vests
        SET vest_date = $1,
            shares = $2,
            status = $3,
            actual_fmv_cents = $4,
            actual_gross_cents = $5,
            tax_shares_sold = $6,
            net_shares = $7,
            sale_price_cents = $8,
            total_taxes_cents = $9,
            reconciled_document_id = $10,
            updated_at = NOW()
        WHERE id = $11
        RETURNING *
        `,
        [
          data.vest_date !== undefined && data.vest_date !== null
            ? data.vest_date
            : existing.vest_date,
          data.shares !== undefined && data.shares !== null ? data.shares : existing.shares,
          data.status !== undefined && data.status !== null ? data.status : existing.status,
          'actual_fmv_cents' in data ? data.actual_fmv_cents : existing.actual_fmv_cents,
          'actual_gross_cents' in data ? data.actual_gross_cents : existing.actual_gross_cents,
          'tax_shares_sold' in data ? data.tax_shares_sold : existing.tax_shares_sold,
          'net_shares' in data ? data.net_shares : existing.net_shares,
          'sale_price_cents' in data ? data.sale_price_cents : existing.sale_price_cents,
          'total_taxes_cents' in data ? data.total_taxes_cents : existing.total_taxes_cents,
          docId ?? null,
          Math.trunc(vestId),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      const item = normalizeRow(row);
      if (item.reconciled_document_id !== undefined && item.reconciled_document_id !== null) {
        item.reconciled_document_id = String(item.reconciled_document_id);
      }
      return item as unknown as RsuVestRecord;
    });
  }

  async deleteRsuVest(vestId: number): Promise<boolean> {
    return this.withClient(async (client) => {
      const res = await client.query('DELETE FROM rsu_vests WHERE id = $1', [Math.trunc(vestId)]);
      return (res.rowCount ?? 0) > 0;
    });
  }

  async deleteProjectedRsuVests(grantId: number, afterDate: string): Promise<number> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        DELETE FROM rsu_vests
        WHERE grant_id = $1
          AND status = 'projected'
          AND vest_date > $2
        `,
        [Math.trunc(grantId), afterDate],
      );
      return res.rowCount ?? 0;
    });
  }

  async upsertProjectedRsuVest(input: {
    grant_id: number;
    vest_date: string;
    shares: string;
  }): Promise<RsuVestRecord | null> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO rsu_vests (grant_id, vest_date, shares, status)
        VALUES ($1, $2, $3, 'projected')
        ON CONFLICT (grant_id, vest_date) DO UPDATE SET
            shares = EXCLUDED.shares,
            updated_at = NOW()
        WHERE rsu_vests.status = 'projected'
        RETURNING *
        `,
        [Math.trunc(input.grant_id), input.vest_date, input.shares],
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      const item = normalizeRow(row);
      if (item.reconciled_document_id !== undefined && item.reconciled_document_id !== null) {
        item.reconciled_document_id = String(item.reconciled_document_id);
      }
      return item as unknown as RsuVestRecord;
    });
  }

  async listEstimatedPayments(taxYear: number): Promise<EstimatedPaymentRecord[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM estimated_payments
        WHERE tax_year = $1
        ORDER BY payment_date ASC, id ASC
        `,
        [Math.trunc(taxYear)],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as EstimatedPaymentRecord);
    });
  }

  async createEstimatedPayment(
    input: CreateEstimatedPaymentInput,
  ): Promise<EstimatedPaymentRecord> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO estimated_payments (
            tax_year, jurisdiction, payment_date, amount_cents, quarter, notes
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
        `,
        [
          Math.trunc(input.taxYear),
          String(input.jurisdiction),
          input.paymentDate,
          Math.trunc(input.amountCents),
          input.quarter ?? null,
          stripNulNullable(input.notes),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to create estimated payment');
      }
      return normalizeRow(row) as unknown as EstimatedPaymentRecord;
    });
  }

  async deleteEstimatedPayment(paymentId: number): Promise<boolean> {
    return this.withClient(async (client) => {
      const res = await client.query('DELETE FROM estimated_payments WHERE id = $1', [
        Math.trunc(paymentId),
      ]);
      return (res.rowCount ?? 0) > 0;
    });
  }

  async getAppSetting(key: string): Promise<Record<string, unknown> | null> {
    return this.withClient(async (client) => {
      const res = await client.query('SELECT value_json FROM app_settings WHERE key = $1', [
        String(key),
      ]);
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      const val = row.value_json;
      return val && typeof val === 'object' && !Array.isArray(val)
        ? { ...(val as Record<string, unknown>) }
        : null;
    });
  }

  async upsertAppSetting(
    key: string,
    valueJson: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO app_settings (key, value_json)
        VALUES ($1, $2::jsonb)
        ON CONFLICT (key) DO UPDATE SET
            value_json = EXCLUDED.value_json,
            updated_at = NOW()
        RETURNING *
        `,
        [stripNul(String(key)), jsonParam(valueJson)],
      );
      const row = res.rows[0];
      const val = row?.value_json;
      return val && typeof val === 'object' && !Array.isArray(val)
        ? { ...(val as Record<string, unknown>) }
        : {};
    });
  }

  async getHouseholdSettings(): Promise<HouseholdSettings> {
    const raw = await this.getAppSetting(HOUSEHOLD_SETTINGS_KEY);
    return normalizeHouseholdSettings(raw);
  }

  async saveHouseholdSettings(payload: HouseholdSettings): Promise<HouseholdSettings> {
    const normalized = validateHouseholdSettingsPayload(payload);
    const saved = await this.upsertAppSetting(
      HOUSEHOLD_SETTINGS_KEY,
      normalized as unknown as Record<string, unknown>,
    );
    return normalizeHouseholdSettings(saved);
  }

  async archiveDocument(docId: string, opts?: { reason?: string }): Promise<DocumentRecord | null> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      return null;
    }
    const nowIso = new Date().toISOString();
    const metaPatch: Record<string, unknown> = {
      archived_at: nowIso,
    };
    if (opts?.reason !== undefined && opts.reason.trim().length > 0) {
      metaPatch.archived_reason = stripNul(opts.reason.trim());
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE documents
        SET status = 'archived_user',
            parse_metadata_json = COALESCE(parse_metadata_json, '{}'::jsonb) || $1::jsonb,
            updated_at = NOW()
        WHERE id = $2::uuid
        RETURNING *
        `,
        [jsonParam(metaPatch), parsedId],
      );
      return normalizeDocRow(res.rows[0]);
    });
  }

  async restoreDocument(docId: string): Promise<DocumentRecord | null> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      return null;
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE documents
        SET status = 'active',
            duplicate_of_document_id = NULL,
            updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING *
        `,
        [parsedId],
      );
      return normalizeDocRow(res.rows[0]);
    });
  }

  async deleteDocument(
    docId: string,
  ): Promise<{ deleted: boolean; taxYear: number | null; cacheFilename: string | null }> {
    const parsedId = parseUuid(docId);
    if (parsedId === null) {
      return { deleted: false, taxYear: null, cacheFilename: null };
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        DELETE FROM documents
        WHERE id = $1::uuid
        RETURNING tax_year, cache_filename
        `,
        [parsedId],
      );
      const row = res.rows[0];
      if (!row) {
        return { deleted: false, taxYear: null, cacheFilename: null };
      }
      const taxYear =
        typeof row.tax_year === 'number' && Number.isInteger(row.tax_year) ? row.tax_year : null;
      const cacheFilename = typeof row.cache_filename === 'string' ? row.cache_filename : null;
      return { deleted: true, taxYear, cacheFilename };
    });
  }

  async listIgnoredMissingPeriods(opts?: {
    taxYear?: number | null;
  }): Promise<IgnoredMissingPeriodRecord[]> {
    const taxYear = opts?.taxYear ?? null;
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT id, series_key, tax_year, period_key, reason, created_by, created_at
        FROM ignored_missing_periods
        WHERE ($1::integer IS NULL OR tax_year = $2::integer)
        ORDER BY tax_year DESC, series_key ASC, period_key ASC
        `,
        [taxYear, taxYear],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as IgnoredMissingPeriodRecord);
    });
  }

  async upsertIgnoredMissingPeriod(input: {
    seriesKey: string;
    taxYear: number;
    periodKey: string;
    reason?: string | null;
    userId?: number | null;
  }): Promise<IgnoredMissingPeriodRecord> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO ignored_missing_periods (series_key, tax_year, period_key, reason, created_by)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (series_key, tax_year, period_key) DO UPDATE SET
            reason = EXCLUDED.reason,
            created_by = COALESCE(EXCLUDED.created_by, ignored_missing_periods.created_by)
        RETURNING id, series_key, tax_year, period_key, reason, created_by, created_at
        `,
        [
          stripNul(input.seriesKey.trim()),
          Math.trunc(input.taxYear),
          stripNul(input.periodKey.trim()),
          stripNulNullable(input.reason ?? null),
          input.userId ?? null,
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to save ignored missing period');
      }
      return normalizeRow(row) as unknown as IgnoredMissingPeriodRecord;
    });
  }

  async deleteIgnoredMissingPeriod(input: {
    seriesKey: string;
    taxYear: number;
    periodKey: string;
  }): Promise<boolean> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `
        DELETE FROM ignored_missing_periods
        WHERE series_key = $1
          AND tax_year = $2
          AND period_key = $3
        `,
        [
          stripNul(input.seriesKey.trim()),
          Math.trunc(input.taxYear),
          stripNul(input.periodKey.trim()),
        ],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  // --- Total Wealth Monitoring (delegated to WealthRepository) ---

  createWealthConnection(input: CreateWealthConnectionInput): Promise<WealthConnectionRecord> {
    return this.wealthRepo.createWealthConnection(input);
  }

  getWealthConnection(connectionId: number): Promise<WealthConnectionRecord | null> {
    return this.wealthRepo.getWealthConnection(connectionId);
  }

  getWealthConnectionWithCredentials(
    connectionId: number,
  ): Promise<WealthConnectionWithCredentialsRecord | null> {
    return this.wealthRepo.getWealthConnectionWithCredentials(connectionId);
  }

  listWealthConnections(opts?: ListWealthConnectionsOptions): Promise<WealthConnectionRecord[]> {
    return this.wealthRepo.listWealthConnections(opts);
  }

  updateWealthConnectionSyncState(
    connectionId: number,
    input: UpdateWealthConnectionSyncStateInput,
  ): Promise<WealthConnectionRecord | null> {
    return this.wealthRepo.updateWealthConnectionSyncState(connectionId, input);
  }

  incrementWealthConnectionRequestCount(
    connectionId: number,
    utcDate?: string,
  ): Promise<WealthConnectionRecord | null> {
    return this.wealthRepo.incrementWealthConnectionRequestCount(connectionId, utcDate);
  }

  deleteWealthConnection(connectionId: number): Promise<boolean> {
    return this.wealthRepo.deleteWealthConnection(connectionId);
  }

  upsertWealthProviderAccount(
    input: UpsertWealthProviderAccountInput,
  ): Promise<WealthProviderAccountRecord> {
    return this.wealthRepo.upsertWealthProviderAccount(input);
  }

  getWealthProviderAccount(providerAccountId: number): Promise<WealthProviderAccountRecord | null> {
    return this.wealthRepo.getWealthProviderAccount(providerAccountId);
  }

  listWealthProviderAccounts(
    opts?: ListWealthProviderAccountsOptions,
  ): Promise<WealthProviderAccountRecord[]> {
    return this.wealthRepo.listWealthProviderAccounts(opts);
  }

  updateWealthProviderAccountLink(
    providerAccountId: number,
    input: UpdateWealthProviderAccountLinkInput,
  ): Promise<WealthProviderAccountRecord | null> {
    return this.wealthRepo.updateWealthProviderAccountLink(providerAccountId, input);
  }

  mergeCanonicalAccounts(sourceAccountId: number, targetAccountId: number): Promise<void> {
    return this.wealthRepo.mergeCanonicalAccounts(sourceAccountId, targetAccountId);
  }

  upsertWealthBalanceSnapshot(
    input: UpsertWealthBalanceSnapshotInput,
  ): Promise<WealthBalanceSnapshotRecord> {
    return this.wealthRepo.upsertWealthBalanceSnapshot(input);
  }

  batchUpsertWealthBalanceSnapshots(
    inputs: UpsertWealthBalanceSnapshotInput[],
  ): Promise<WealthBalanceSnapshotRecord[]> {
    return this.wealthRepo.batchUpsertWealthBalanceSnapshots(inputs);
  }

  listWealthBalanceSnapshots(
    opts?: ListWealthBalanceSnapshotsOptions,
  ): Promise<WealthBalanceSnapshotRecord[]> {
    return this.wealthRepo.listWealthBalanceSnapshots(opts);
  }

  upsertWealthHolding(input: UpsertWealthHoldingInput): Promise<WealthHoldingRecord> {
    return this.wealthRepo.upsertWealthHolding(input);
  }

  deleteMissingProviderHoldings(
    accountId: number,
    source: WealthDataSource,
    keepKeys: string[],
  ): Promise<number> {
    return this.wealthRepo.deleteMissingProviderHoldings(accountId, source, keepKeys);
  }

  listWealthHoldings(opts?: ListWealthHoldingsOptions): Promise<WealthHoldingRecord[]> {
    return this.wealthRepo.listWealthHoldings(opts);
  }

  getWealthHolding(holdingId: number): Promise<WealthHoldingRecord | null> {
    return this.wealthRepo.getWealthHolding(holdingId);
  }

  updateWealthHolding(
    holdingId: number,
    input: UpdateWealthHoldingInput,
  ): Promise<WealthHoldingRecord | null> {
    return this.wealthRepo.updateWealthHolding(holdingId, input);
  }

  deleteManualWealthHolding(holdingId: number): Promise<boolean> {
    return this.wealthRepo.deleteManualWealthHolding(holdingId);
  }

  upsertWealthHoldingSnapshot(
    input: UpsertWealthHoldingSnapshotInput,
  ): Promise<WealthHoldingSnapshotRecord> {
    return this.wealthRepo.upsertWealthHoldingSnapshot(input);
  }

  listWealthHoldingSnapshots(
    opts?: ListWealthHoldingSnapshotsOptions,
  ): Promise<WealthHoldingSnapshotRecord[]> {
    return this.wealthRepo.listWealthHoldingSnapshots(opts);
  }

  upsertWealthTransactions(
    inputs: UpsertWealthTransactionInput[],
  ): Promise<WealthTransactionRecord[]> {
    return this.wealthRepo.upsertWealthTransactions(inputs);
  }

  listWealthTransactions(
    opts?: ListWealthTransactionsOptions,
  ): Promise<ListWealthTransactionsResult> {
    return this.wealthRepo.listWealthTransactions(opts);
  }

  getWealthTransaction(txId: number): Promise<WealthTransactionRecord | null> {
    return this.wealthRepo.getWealthTransaction(txId);
  }

  updateWealthTransaction(
    txId: number,
    input: UpdateWealthTransactionInput,
  ): Promise<WealthTransactionRecord | null> {
    return this.wealthRepo.updateWealthTransaction(txId, input);
  }

  applyAddonCardDuplicateLinks(
    primaryAccountId: number,
    clearIds: number[],
    pairs: [number, number][],
  ): Promise<void> {
    return this.wealthRepo.applyAddonCardDuplicateLinks(primaryAccountId, clearIds, pairs);
  }

  createWealthSyncRun(input: CreateWealthSyncRunInput): Promise<WealthSyncRunRecord> {
    return this.wealthRepo.createWealthSyncRun(input);
  }

  finishWealthSyncRun(
    runId: number,
    input: FinishWealthSyncRunInput,
  ): Promise<WealthSyncRunRecord | null> {
    return this.wealthRepo.finishWealthSyncRun(runId, input);
  }

  listWealthSyncRuns(opts?: ListWealthSyncRunsOptions): Promise<WealthSyncRunRecord[]> {
    return this.wealthRepo.listWealthSyncRuns(opts);
  }

  // --- Spends & Actual Budget Rules ---

  getActualBudgetConnection(): Promise<ActualBudgetConnectionRecord | null> {
    return this.spendsRepo.getActualBudgetConnection();
  }

  getActualBudgetConnectionWithCredentials(
    connectionId?: number,
  ): Promise<ActualBudgetConnectionWithCredentialsRecord | null> {
    return this.spendsRepo.getActualBudgetConnectionWithCredentials(connectionId);
  }

  upsertActualBudgetConnection(
    input: UpsertActualBudgetConnectionInput,
  ): Promise<ActualBudgetConnectionRecord> {
    return this.spendsRepo.upsertActualBudgetConnection(input);
  }

  updateActualBudgetConnectionSyncState(
    connectionId: number,
    input: UpdateActualBudgetConnectionSyncStateInput,
  ): Promise<ActualBudgetConnectionRecord | null> {
    return this.spendsRepo.updateActualBudgetConnectionSyncState(connectionId, input);
  }

  deleteActualBudgetConnection(
    connectionId: number,
  ): Promise<{ deleted: boolean; promotedLockedCategoriesCount: number }> {
    return this.spendsRepo.deleteActualBudgetConnection(connectionId);
  }

  listSpendCategories(opts?: ListSpendCategoriesOptions): Promise<SpendCategoryRecord[]> {
    return this.spendsRepo.listSpendCategories(opts);
  }

  getSpendCategory(categoryId: number): Promise<SpendCategoryRecord | null> {
    return this.spendsRepo.getSpendCategory(categoryId);
  }

  createSpendCategory(input: CreateSpendCategoryInput): Promise<SpendCategoryRecord> {
    return this.spendsRepo.createSpendCategory(input);
  }

  syncActualBudgetSnapshot(
    connectionId: number,
    snapshot: SyncActualBudgetSnapshotInput,
  ): Promise<SyncActualBudgetSnapshotResult> {
    return this.spendsRepo.syncActualBudgetSnapshot(connectionId, snapshot);
  }

  listActualBudgetPayees(connectionId?: number | null): Promise<ActualBudgetPayeeRecord[]> {
    return this.spendsRepo.listActualBudgetPayees(connectionId);
  }

  listSpendCategorizationRules(
    opts?: ListSpendCategorizationRulesOptions,
  ): Promise<SpendCategorizationRuleRecord[]> {
    return this.spendsRepo.listSpendCategorizationRules(opts);
  }

  createSpendCategorizationRule(
    input: CreateSpendCategorizationRuleInput,
  ): Promise<SpendCategorizationRuleRecord> {
    return this.spendsRepo.createSpendCategorizationRule(input);
  }

  updateSpendCategorizationRule(
    ruleId: number,
    input: UpdateSpendCategorizationRuleInput,
  ): Promise<SpendCategorizationRuleRecord | null> {
    return this.spendsRepo.updateSpendCategorizationRule(ruleId, input);
  }

  deleteSpendCategorizationRule(ruleId: number): Promise<boolean> {
    return this.spendsRepo.deleteSpendCategorizationRule(ruleId);
  }

  updateWealthTransactionCategory(
    txId: number,
    input: UpdateWealthTransactionCategoryInput,
  ): Promise<WealthTransactionRecord | null> {
    return this.spendsRepo.updateWealthTransactionCategory(txId, input);
  }

  batchUpdateWealthTransactionCategories(
    updates: BatchUpdateWealthTransactionCategoryInput[],
  ): Promise<number> {
    return this.spendsRepo.batchUpdateWealthTransactionCategories(updates);
  }
}

export { PostgresDatabase as Database };
