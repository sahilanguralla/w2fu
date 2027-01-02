import type {
  WealthBalanceSnapshotRecord,
  WealthConnectionRecord,
  WealthDataSource,
  WealthHoldingRecord,
  WealthHoldingSnapshotRecord,
  WealthProviderAccountRecord,
  WealthSyncRunRecord,
  WealthTransactionRecord,
} from '@w2fu/shared';
import type {
  CreateWealthConnectionInput,
  CreateWealthSyncRunInput,
  FinishWealthSyncRunInput,
  ListWealthBalanceSnapshotsOptions,
  ListWealthConnectionsOptions,
  ListWealthHoldingSnapshotsOptions,
  ListWealthHoldingsOptions,
  ListWealthProviderAccountsOptions,
  ListWealthSyncRunsOptions,
  ListWealthTransactionsOptions,
  ListWealthTransactionsResult,
  UpdateWealthConnectionSyncStateInput,
  UpdateWealthHoldingInput,
  UpdateWealthProviderAccountLinkInput,
  UpdateWealthTransactionInput,
  UpsertWealthBalanceSnapshotInput,
  UpsertWealthHoldingInput,
  UpsertWealthHoldingSnapshotInput,
  UpsertWealthProviderAccountInput,
  UpsertWealthTransactionInput,
  WealthConnectionWithCredentialsRecord,
} from '../types/db.js';

export interface WealthQueryResultLike {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

export interface WealthQueryClientLike {
  query(sql: string, params?: unknown[]): Promise<WealthQueryResultLike>;
}

export interface WealthDbExecutor {
  withClient<T>(fn: (client: WealthQueryClientLike) => Promise<T>): Promise<T>;
  withTransaction<T>(fn: (client: WealthQueryClientLike) => Promise<T>): Promise<T>;
}

const CONNECTION_SAFE_COLUMNS = `
  id, provider, label, default_owner, status, external_user_id,
  last_synced_at, last_error, requests_today_count, requests_today_date,
  created_at, updated_at
`;

const CONNECTION_WITH_CREDENTIALS_COLUMNS = `
  id, provider, label, default_owner, status, external_user_id,
  encrypted_credentials, last_synced_at, last_error,
  requests_today_count, requests_today_date, created_at, updated_at
`;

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
    out[key] = val instanceof Date ? val.toISOString() : val;
  }
  return out;
}

function normalizeSafeConnectionRow(row: Record<string, unknown>): WealthConnectionRecord {
  const normalized = normalizeRow(row);
  delete normalized.encrypted_credentials;
  return normalized as unknown as WealthConnectionRecord;
}

function toDateParam(val: string | Date | null | undefined): string | null {
  if (val === null || val === undefined || val === '') {
    return null;
  }
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  return stripNul(String(val).slice(0, 10));
}

function toTimestampParam(val: string | Date | null | undefined): string | null {
  if (val === null || val === undefined || val === '') {
    return null;
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  return stripNul(String(val));
}

function escapeLikePattern(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/**
 * Parameterized PostgreSQL repository for total wealth monitoring tables.
 */
export class WealthRepository {
  private readonly executor: WealthDbExecutor;

  constructor(executor: WealthDbExecutor) {
    this.executor = executor;
  }

  // --- Connections ---

  async createWealthConnection(
    input: CreateWealthConnectionInput,
  ): Promise<WealthConnectionRecord> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO wealth_connections (
            provider, label, default_owner, status, external_user_id, encrypted_credentials
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING ${CONNECTION_SAFE_COLUMNS}
        `,
        [
          input.provider,
          stripNul(input.label.trim()),
          input.default_owner ?? 'joint',
          input.status ?? 'active',
          stripNulNullable(input.external_user_id),
          stripNul(input.encrypted_credentials),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to create wealth connection');
      }
      return normalizeSafeConnectionRow(row);
    });
  }

  async getWealthConnection(connectionId: number): Promise<WealthConnectionRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT ${CONNECTION_SAFE_COLUMNS}
        FROM wealth_connections
        WHERE id = $1
        `,
        [Math.trunc(connectionId)],
      );
      const row = res.rows[0];
      return row ? normalizeSafeConnectionRow(row) : null;
    });
  }

  async getWealthConnectionWithCredentials(
    connectionId: number,
  ): Promise<WealthConnectionWithCredentialsRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT ${CONNECTION_WITH_CREDENTIALS_COLUMNS}
        FROM wealth_connections
        WHERE id = $1
        `,
        [Math.trunc(connectionId)],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthConnectionWithCredentialsRecord) : null;
    });
  }

  async listWealthConnections(
    opts?: ListWealthConnectionsOptions,
  ): Promise<WealthConnectionRecord[]> {
    const provider = opts?.provider ?? null;
    const status = opts?.status ?? null;
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT ${CONNECTION_SAFE_COLUMNS}
        FROM wealth_connections
        WHERE ($1::text IS NULL OR provider = $1::text)
          AND ($2::text IS NULL OR status = $2::text)
        ORDER BY id ASC
        `,
        [provider, status],
      );
      return res.rows.map((row) => normalizeSafeConnectionRow(row));
    });
  }

  async updateWealthConnectionSyncState(
    connectionId: number,
    input: UpdateWealthConnectionSyncStateInput,
  ): Promise<WealthConnectionRecord | null> {
    const setClauses: string[] = [];
    const params: unknown[] = [];
    const pushSet = (column: string, value: unknown): void => {
      params.push(value);
      setClauses.push(`${column} = $${params.length}`);
    };

    if (input.label !== undefined && input.label !== null) {
      pushSet('label', stripNul(input.label.trim()));
    }
    if (input.default_owner !== undefined && input.default_owner !== null) {
      pushSet('default_owner', input.default_owner);
    }
    if (input.status !== undefined && input.status !== null) {
      pushSet('status', input.status);
    }
    if ('external_user_id' in input && input.external_user_id !== undefined) {
      pushSet('external_user_id', stripNulNullable(input.external_user_id));
    }
    if (input.encrypted_credentials !== undefined && input.encrypted_credentials !== null) {
      pushSet('encrypted_credentials', stripNul(input.encrypted_credentials));
    }
    if ('last_synced_at' in input && input.last_synced_at !== undefined) {
      pushSet('last_synced_at', toTimestampParam(input.last_synced_at));
    }
    if ('last_error' in input && input.last_error !== undefined) {
      pushSet('last_error', stripNulNullable(input.last_error));
    }
    if (input.requests_today_count !== undefined && input.requests_today_count !== null) {
      pushSet('requests_today_count', Math.max(0, Math.trunc(input.requests_today_count)));
    }
    if ('requests_today_date' in input && input.requests_today_date !== undefined) {
      pushSet('requests_today_date', toDateParam(input.requests_today_date));
    }

    if (setClauses.length === 0) {
      return this.getWealthConnection(connectionId);
    }

    setClauses.push('updated_at = NOW()');
    params.push(Math.trunc(connectionId));

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE wealth_connections
        SET ${setClauses.join(', ')}
        WHERE id = $${params.length}
        RETURNING ${CONNECTION_SAFE_COLUMNS}
        `,
        params,
      );
      const row = res.rows[0];
      return row ? normalizeSafeConnectionRow(row) : null;
    });
  }

  async incrementWealthConnectionRequestCount(
    connectionId: number,
    utcDate?: string,
  ): Promise<WealthConnectionRecord | null> {
    const targetDate = toDateParam(utcDate) ?? new Date().toISOString().slice(0, 10);
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE wealth_connections
        SET requests_today_count = CASE
              WHEN requests_today_date = $2::date THEN requests_today_count + 1
              ELSE 1
            END,
            requests_today_date = $2::date,
            updated_at = NOW()
        WHERE id = $1
        RETURNING ${CONNECTION_SAFE_COLUMNS}
        `,
        [Math.trunc(connectionId), targetDate],
      );
      const row = res.rows[0];
      return row ? normalizeSafeConnectionRow(row) : null;
    });
  }

  async deleteWealthConnection(connectionId: number): Promise<boolean> {
    return this.executor.withClient(async (client) => {
      const res = await client.query('DELETE FROM wealth_connections WHERE id = $1', [
        Math.trunc(connectionId),
      ]);
      return (res.rowCount ?? 0) > 0;
    });
  }

  // --- Provider Accounts ---

  async upsertWealthProviderAccount(
    input: UpsertWealthProviderAccountInput,
  ): Promise<WealthProviderAccountRecord> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO wealth_provider_accounts (
            connection_id, provider, external_account_id, institution_name,
            account_name, account_number_last4, account_type_raw, currency,
            canonical_account_id, sync_status, raw_balance_cents,
            available_balance_cents, balance_as_of, last_synced_at, metadata_json
        )
        VALUES (
            $1, $2, $3, $4,
            $5, $6, $7, $8,
            $9, COALESCE($10::text, 'linked'), $11,
            $12, $13, $14, $15::jsonb
        )
        ON CONFLICT (connection_id, external_account_id) DO UPDATE SET
            institution_name = EXCLUDED.institution_name,
            account_name = EXCLUDED.account_name,
            account_number_last4 = EXCLUDED.account_number_last4,
            account_type_raw = EXCLUDED.account_type_raw,
            currency = EXCLUDED.currency,
            canonical_account_id = COALESCE(EXCLUDED.canonical_account_id, wealth_provider_accounts.canonical_account_id),
            sync_status = COALESCE($10::text, wealth_provider_accounts.sync_status),
            raw_balance_cents = EXCLUDED.raw_balance_cents,
            available_balance_cents = EXCLUDED.available_balance_cents,
            balance_as_of = EXCLUDED.balance_as_of,
            last_synced_at = EXCLUDED.last_synced_at,
            metadata_json = EXCLUDED.metadata_json,
            updated_at = NOW()
        RETURNING *
        `,
        [
          Math.trunc(input.connection_id),
          input.provider,
          stripNul(input.external_account_id.trim()),
          stripNul((input.institution_name ?? '').trim()),
          stripNul((input.account_name ?? '').trim()),
          stripNul((input.account_number_last4 ?? '').trim()),
          stripNul((input.account_type_raw ?? '').trim()),
          stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD',
          input.canonical_account_id !== undefined && input.canonical_account_id !== null
            ? Math.trunc(input.canonical_account_id)
            : null,
          input.sync_status ?? null,
          input.raw_balance_cents !== undefined && input.raw_balance_cents !== null
            ? Math.trunc(input.raw_balance_cents)
            : null,
          input.available_balance_cents !== undefined && input.available_balance_cents !== null
            ? Math.trunc(input.available_balance_cents)
            : null,
          toTimestampParam(input.balance_as_of),
          toTimestampParam(input.last_synced_at),
          jsonParam(input.metadata_json ?? {}),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert wealth provider account');
      }
      return normalizeRow(row) as unknown as WealthProviderAccountRecord;
    });
  }

  async getWealthProviderAccount(
    providerAccountId: number,
  ): Promise<WealthProviderAccountRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query('SELECT * FROM wealth_provider_accounts WHERE id = $1', [
        Math.trunc(providerAccountId),
      ]);
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthProviderAccountRecord) : null;
    });
  }

  async listWealthProviderAccounts(
    opts?: ListWealthProviderAccountsOptions,
  ): Promise<WealthProviderAccountRecord[]> {
    const connectionId =
      opts?.connectionId !== undefined && opts.connectionId !== null
        ? Math.trunc(opts.connectionId)
        : null;
    const canonicalAccountId =
      opts?.canonicalAccountId !== undefined && opts.canonicalAccountId !== null
        ? Math.trunc(opts.canonicalAccountId)
        : null;
    const provider = opts?.provider ?? null;
    const syncStatus = opts?.syncStatus ?? null;

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM wealth_provider_accounts
        WHERE ($1::bigint IS NULL OR connection_id = $1::bigint)
          AND ($2::bigint IS NULL OR canonical_account_id = $2::bigint)
          AND ($3::text IS NULL OR provider = $3::text)
          AND ($4::text IS NULL OR sync_status = $4::text)
        ORDER BY connection_id ASC, institution_name ASC, account_name ASC, id ASC
        `,
        [connectionId, canonicalAccountId, provider, syncStatus],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as WealthProviderAccountRecord);
    });
  }

  async updateWealthProviderAccountLink(
    providerAccountId: number,
    input: UpdateWealthProviderAccountLinkInput,
  ): Promise<WealthProviderAccountRecord | null> {
    return this.executor.withTransaction(async (client) => {
      const existingRes = await client.query(
        'SELECT * FROM wealth_provider_accounts WHERE id = $1',
        [Math.trunc(providerAccountId)],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const nextCanonicalId =
        'canonical_account_id' in input
          ? input.canonical_account_id !== null && input.canonical_account_id !== undefined
            ? Math.trunc(input.canonical_account_id)
            : null
          : existing.canonical_account_id;
      const nextSyncStatus =
        input.sync_status !== undefined && input.sync_status !== null
          ? input.sync_status
          : existing.sync_status;

      const res = await client.query(
        `
        UPDATE wealth_provider_accounts
        SET canonical_account_id = $1,
            sync_status = $2,
            updated_at = NOW()
        WHERE id = $3
        RETURNING *
        `,
        [nextCanonicalId ?? null, nextSyncStatus, Math.trunc(providerAccountId)],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthProviderAccountRecord) : null;
    });
  }

  // --- Transactional Canonical Account Merge (Spec Section 3.3) ---

  async mergeCanonicalAccounts(sourceAccountId: number, targetAccountId: number): Promise<void> {
    const sourceId = Math.trunc(sourceAccountId);
    const targetId = Math.trunc(targetAccountId);
    if (sourceId === targetId) {
      throw new Error('Cannot merge an account into the same account');
    }

    await this.executor.withTransaction(async (client) => {
      const checkRes = await client.query(
        'SELECT id FROM accounts WHERE id = ANY($1::bigint[]) FOR UPDATE',
        [[sourceId, targetId]],
      );
      const foundIds = new Set(checkRes.rows.map((row) => Number(row.id)));
      if (!foundIds.has(sourceId) || !foundIds.has(targetId)) {
        throw new Error('Source or target canonical account not found');
      }
      await client.query(
        'UPDATE accounts SET parent_account_id = NULL WHERE id = $1 AND parent_account_id = $2',
        [targetId, sourceId],
      );
      await client.query(
        'UPDATE accounts SET parent_account_id = $2 WHERE parent_account_id = $1 AND id <> $2',
        [sourceId, targetId],
      );
      await client.query('UPDATE accounts SET parent_account_id = NULL WHERE id = $1', [sourceId]);
      await client.query(
        `UPDATE wealth_transactions p SET duplicate_of_tx_id = NULL
        FROM wealth_transactions a WHERE p.duplicate_of_tx_id = a.id
        AND p.account_id = $2 AND a.account_id IN ($1, $2)`,
        [sourceId, targetId],
      );

      // 1. Repoint wealth_provider_accounts from source (B) -> target (A)
      await client.query(
        `
        UPDATE wealth_provider_accounts
        SET canonical_account_id = $2,
            updated_at = NOW()
        WHERE canonical_account_id = $1
        `,
        [sourceId, targetId],
      );

      // 2. Merge non-overlapping wealth_balance_snapshots from B -> A (keep A on date collisions)
      await client.query(
        `
        INSERT INTO wealth_balance_snapshots (
            account_id, snapshot_date, balance_cents, available_balance_cents, source, captured_at
        )
        SELECT $2, snapshot_date, balance_cents, available_balance_cents, source, captured_at
        FROM wealth_balance_snapshots
        WHERE account_id = $1
        ON CONFLICT (account_id, snapshot_date) DO NOTHING
        `,
        [sourceId, targetId],
      );

      // 3a. Repoint wealth_holdings from B -> A (favoring A on unique-key conflict)
      await client.query(
        `
        DELETE FROM wealth_holdings src
        USING wealth_holdings dst
        WHERE src.account_id = $1
          AND dst.account_id = $2
          AND src.source = dst.source
          AND src.external_holding_key = dst.external_holding_key
        `,
        [sourceId, targetId],
      );
      await client.query(
        `
        UPDATE wealth_holdings
        SET account_id = $2,
            updated_at = NOW()
        WHERE account_id = $1
        `,
        [sourceId, targetId],
      );

      // 3b. Repoint wealth_holding_snapshots from B -> A (favoring A on unique-key conflict)
      await client.query(
        `
        DELETE FROM wealth_holding_snapshots src
        USING wealth_holding_snapshots dst
        WHERE src.account_id = $1
          AND dst.account_id = $2
          AND src.snapshot_date = dst.snapshot_date
          AND src.holding_key = dst.holding_key
        `,
        [sourceId, targetId],
      );
      await client.query(
        `
        UPDATE wealth_holding_snapshots
        SET account_id = $2
        WHERE account_id = $1
        `,
        [sourceId, targetId],
      );

      // 3c. Repoint wealth_transactions from B -> A (favoring A on unique-key conflict)
      await client.query(
        `
        DELETE FROM wealth_transactions src
        USING wealth_transactions dst
        WHERE src.account_id = $1
          AND dst.account_id = $2
          AND src.provider = dst.provider
          AND src.external_tx_id = dst.external_tx_id
        `,
        [sourceId, targetId],
      );
      await client.query(
        `
        UPDATE wealth_transactions
        SET account_id = $2,
            updated_at = NOW()
        WHERE account_id = $1
        `,
        [sourceId, targetId],
      );
      await client.query(
        `UPDATE wealth_transactions p SET duplicate_of_tx_id = NULL
        FROM wealth_transactions a WHERE p.duplicate_of_tx_id = a.id AND p.account_id = a.account_id AND p.account_id = $1`,
        [targetId],
      );

      // 4. Repoint tax documents and line_items from B -> A
      await client.query(
        `
        UPDATE documents
        SET account_id = $2,
            updated_at = NOW()
        WHERE account_id = $1
        `,
        [sourceId, targetId],
      );
      await client.query(
        `
        UPDATE line_items
        SET account_id = $2,
            updated_at = NOW()
        WHERE account_id = $1
        `,
        [sourceId, targetId],
      );

      // 5. Deactivate source account B so carried-forward snapshots never double-count
      //    and stamp merged_into_account_id so merged stubs cannot be user-restored.
      await client.query(
        `
        UPDATE accounts
        SET is_active = FALSE,
            include_in_net_worth = FALSE,
            assumptions_json = COALESCE(assumptions_json, '{}'::jsonb)
              || jsonb_build_object('merged_into_account_id', $2::bigint),
            updated_at = NOW()
        WHERE id = $1
        `,
        [sourceId, targetId],
      );
    });
  }

  // --- Balance Snapshots ---

  async upsertWealthBalanceSnapshot(
    input: UpsertWealthBalanceSnapshotInput,
  ): Promise<WealthBalanceSnapshotRecord> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO wealth_balance_snapshots (
            account_id, snapshot_date, balance_cents, available_balance_cents, source, captured_at
        )
        VALUES ($1, $2::date, $3, $4, $5, COALESCE($6::timestamptz, NOW()))
        ON CONFLICT (account_id, snapshot_date) DO UPDATE SET
            balance_cents = EXCLUDED.balance_cents,
            available_balance_cents = EXCLUDED.available_balance_cents,
            source = EXCLUDED.source,
            captured_at = EXCLUDED.captured_at
        RETURNING *
        `,
        [
          Math.trunc(input.account_id),
          toDateParam(input.snapshot_date),
          Math.trunc(input.balance_cents),
          input.available_balance_cents !== undefined && input.available_balance_cents !== null
            ? Math.trunc(input.available_balance_cents)
            : null,
          input.source,
          toTimestampParam(input.captured_at),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert wealth balance snapshot');
      }
      return normalizeRow(row) as unknown as WealthBalanceSnapshotRecord;
    });
  }

  async batchUpsertWealthBalanceSnapshots(
    inputs: UpsertWealthBalanceSnapshotInput[],
  ): Promise<WealthBalanceSnapshotRecord[]> {
    if (inputs.length === 0) {
      return [];
    }
    return this.executor.withTransaction(async (client) => {
      const results: WealthBalanceSnapshotRecord[] = [];
      for (const input of inputs) {
        const res = await client.query(
          `
          INSERT INTO wealth_balance_snapshots (
              account_id, snapshot_date, balance_cents, available_balance_cents, source, captured_at
          )
          VALUES ($1, $2::date, $3, $4, $5, COALESCE($6::timestamptz, NOW()))
          ON CONFLICT (account_id, snapshot_date) DO UPDATE SET
              balance_cents = EXCLUDED.balance_cents,
              available_balance_cents = EXCLUDED.available_balance_cents,
              source = EXCLUDED.source,
              captured_at = EXCLUDED.captured_at
          RETURNING *
          `,
          [
            Math.trunc(input.account_id),
            toDateParam(input.snapshot_date),
            Math.trunc(input.balance_cents),
            input.available_balance_cents !== undefined && input.available_balance_cents !== null
              ? Math.trunc(input.available_balance_cents)
              : null,
            input.source,
            toTimestampParam(input.captured_at),
          ],
        );
        if (res.rows[0]) {
          results.push(normalizeRow(res.rows[0]) as unknown as WealthBalanceSnapshotRecord);
        }
      }
      return results;
    });
  }

  async listWealthBalanceSnapshots(
    opts?: ListWealthBalanceSnapshotsOptions,
  ): Promise<WealthBalanceSnapshotRecord[]> {
    if (opts?.accountIds !== undefined && opts.accountIds.length === 0) {
      return [];
    }
    const accountIds =
      opts?.accountIds !== undefined ? opts.accountIds.map((id) => Math.trunc(id)) : null;
    const fromDate = toDateParam(opts?.fromDate);
    const toDate = toDateParam(opts?.toDate);

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM wealth_balance_snapshots
        WHERE ($1::bigint[] IS NULL OR account_id = ANY($1::bigint[]))
          AND ($2::date IS NULL OR snapshot_date >= $2::date)
          AND ($3::date IS NULL OR snapshot_date <= $3::date)
        ORDER BY snapshot_date ASC, account_id ASC
        `,
        [accountIds, fromDate, toDate],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as WealthBalanceSnapshotRecord);
    });
  }

  // --- Holdings & Holding Snapshots ---

  async upsertWealthHolding(input: UpsertWealthHoldingInput): Promise<WealthHoldingRecord> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO wealth_holdings (
            account_id, source, external_holding_key, symbol, security_name,
            asset_type, currency, shares, market_price_cents, market_value_cents,
            raw_cost_basis_cents, cost_basis_total_cents, cost_basis_per_share_cents,
            cost_basis_mode, cost_basis_needs_review, as_of
        )
        VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10,
            $11, $12, $13,
            $14, $15, $16
        )
        ON CONFLICT (account_id, source, external_holding_key) DO UPDATE SET
            symbol = EXCLUDED.symbol,
            security_name = EXCLUDED.security_name,
            asset_type = EXCLUDED.asset_type,
            currency = EXCLUDED.currency,
            shares = EXCLUDED.shares,
            market_price_cents = EXCLUDED.market_price_cents,
            market_value_cents = EXCLUDED.market_value_cents,
            raw_cost_basis_cents = EXCLUDED.raw_cost_basis_cents,
            cost_basis_total_cents = CASE
                WHEN wealth_holdings.cost_basis_mode = 'manual' THEN wealth_holdings.cost_basis_total_cents
                ELSE EXCLUDED.cost_basis_total_cents
            END,
            cost_basis_per_share_cents = CASE
                WHEN wealth_holdings.cost_basis_mode = 'manual' THEN wealth_holdings.cost_basis_per_share_cents
                ELSE EXCLUDED.cost_basis_per_share_cents
            END,
            cost_basis_mode = wealth_holdings.cost_basis_mode,
            cost_basis_needs_review = CASE
                WHEN wealth_holdings.cost_basis_mode = 'manual' THEN wealth_holdings.cost_basis_needs_review
                ELSE EXCLUDED.cost_basis_needs_review
            END,
            as_of = EXCLUDED.as_of,
            updated_at = NOW()
        RETURNING *
        `,
        [
          Math.trunc(input.account_id),
          input.source,
          stripNul(input.external_holding_key.trim()),
          stripNul((input.symbol ?? '').trim()),
          stripNul((input.security_name ?? '').trim()),
          stripNul((input.asset_type ?? 'equity').trim()) || 'equity',
          stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD',
          String(input.shares),
          input.market_price_cents !== undefined && input.market_price_cents !== null
            ? Math.trunc(input.market_price_cents)
            : null,
          Math.trunc(input.market_value_cents),
          input.raw_cost_basis_cents !== undefined && input.raw_cost_basis_cents !== null
            ? Math.trunc(input.raw_cost_basis_cents)
            : null,
          input.cost_basis_total_cents !== undefined && input.cost_basis_total_cents !== null
            ? Math.trunc(input.cost_basis_total_cents)
            : null,
          input.cost_basis_per_share_cents !== undefined &&
          input.cost_basis_per_share_cents !== null
            ? Math.trunc(input.cost_basis_per_share_cents)
            : null,
          input.cost_basis_mode ?? 'auto',
          Boolean(input.cost_basis_needs_review ?? false),
          toTimestampParam(input.as_of),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert wealth holding');
      }
      return normalizeRow(row) as unknown as WealthHoldingRecord;
    });
  }

  async deleteMissingProviderHoldings(
    accountId: number,
    source: WealthDataSource,
    keepKeys: string[],
  ): Promise<number> {
    const cleanKeepKeys = keepKeys.map((k) => stripNul(k.trim()));
    return this.executor.withClient(async (client) => {
      if (cleanKeepKeys.length === 0) {
        const res = await client.query(
          `
          DELETE FROM wealth_holdings
          WHERE account_id = $1
            AND source = $2
          `,
          [Math.trunc(accountId), source],
        );
        return res.rowCount ?? 0;
      }
      const res = await client.query(
        `
        DELETE FROM wealth_holdings
        WHERE account_id = $1
          AND source = $2
          AND NOT (external_holding_key = ANY($3::text[]))
        `,
        [Math.trunc(accountId), source, cleanKeepKeys],
      );
      return res.rowCount ?? 0;
    });
  }

  async listWealthHoldings(opts?: ListWealthHoldingsOptions): Promise<WealthHoldingRecord[]> {
    if (opts?.accountIds !== undefined && opts.accountIds.length === 0) {
      return [];
    }
    if (opts?.sources !== undefined && opts.sources.length === 0) {
      return [];
    }
    const accountIds =
      opts?.accountIds !== undefined ? opts.accountIds.map((id) => Math.trunc(id)) : null;
    const sources = opts?.sources !== undefined ? [...opts.sources] : null;
    const needsReviewOnly = opts?.needsReviewOnly ?? false;

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM wealth_holdings
        WHERE ($1::bigint[] IS NULL OR account_id = ANY($1::bigint[]))
          AND ($2::text[] IS NULL OR source = ANY($2::text[]))
          AND ($3::boolean = FALSE OR cost_basis_needs_review = TRUE)
        ORDER BY market_value_cents DESC, symbol ASC, id ASC
        `,
        [accountIds, sources, needsReviewOnly],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as WealthHoldingRecord);
    });
  }

  async getWealthHolding(holdingId: number): Promise<WealthHoldingRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query('SELECT * FROM wealth_holdings WHERE id = $1', [
        Math.trunc(holdingId),
      ]);
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthHoldingRecord) : null;
    });
  }

  async updateWealthHolding(
    holdingId: number,
    input: UpdateWealthHoldingInput,
  ): Promise<WealthHoldingRecord | null> {
    return this.executor.withTransaction(async (client) => {
      const existingRes = await client.query('SELECT * FROM wealth_holdings WHERE id = $1', [
        Math.trunc(holdingId),
      ]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const nextSymbol =
        input.symbol !== undefined && input.symbol !== null
          ? stripNul(input.symbol.trim())
          : existing.symbol;
      const nextSecurityName =
        input.security_name !== undefined && input.security_name !== null
          ? stripNul(input.security_name.trim())
          : existing.security_name;
      const nextAssetType =
        input.asset_type !== undefined && input.asset_type !== null
          ? stripNul(input.asset_type.trim())
          : existing.asset_type;
      const nextCurrency =
        input.currency !== undefined && input.currency !== null
          ? stripNul(input.currency.trim().toUpperCase())
          : existing.currency;
      const nextShares =
        input.shares !== undefined && input.shares !== null
          ? String(input.shares)
          : existing.shares;
      const nextMarketPrice =
        'market_price_cents' in input
          ? input.market_price_cents !== null && input.market_price_cents !== undefined
            ? Math.trunc(input.market_price_cents)
            : null
          : existing.market_price_cents;
      const nextMarketValue =
        input.market_value_cents !== undefined && input.market_value_cents !== null
          ? Math.trunc(input.market_value_cents)
          : existing.market_value_cents;
      const nextRawBasis =
        'raw_cost_basis_cents' in input
          ? input.raw_cost_basis_cents !== null && input.raw_cost_basis_cents !== undefined
            ? Math.trunc(input.raw_cost_basis_cents)
            : null
          : existing.raw_cost_basis_cents;
      const nextBasisTotal =
        'cost_basis_total_cents' in input
          ? input.cost_basis_total_cents !== null && input.cost_basis_total_cents !== undefined
            ? Math.trunc(input.cost_basis_total_cents)
            : null
          : existing.cost_basis_total_cents;
      const nextBasisPerShare =
        'cost_basis_per_share_cents' in input
          ? input.cost_basis_per_share_cents !== null &&
            input.cost_basis_per_share_cents !== undefined
            ? Math.trunc(input.cost_basis_per_share_cents)
            : null
          : existing.cost_basis_per_share_cents;
      const nextBasisMode =
        input.cost_basis_mode !== undefined && input.cost_basis_mode !== null
          ? input.cost_basis_mode
          : existing.cost_basis_mode;
      const nextNeedsReview =
        input.cost_basis_needs_review !== undefined && input.cost_basis_needs_review !== null
          ? Boolean(input.cost_basis_needs_review)
          : existing.cost_basis_needs_review;
      const nextAsOf = 'as_of' in input ? toTimestampParam(input.as_of) : existing.as_of;

      const res = await client.query(
        `
        UPDATE wealth_holdings
        SET symbol = $1,
            security_name = $2,
            asset_type = $3,
            currency = $4,
            shares = $5,
            market_price_cents = $6,
            market_value_cents = $7,
            raw_cost_basis_cents = $8,
            cost_basis_total_cents = $9,
            cost_basis_per_share_cents = $10,
            cost_basis_mode = $11,
            cost_basis_needs_review = $12,
            as_of = $13,
            updated_at = NOW()
        WHERE id = $14
        RETURNING *
        `,
        [
          nextSymbol,
          nextSecurityName,
          nextAssetType,
          nextCurrency,
          nextShares,
          nextMarketPrice ?? null,
          nextMarketValue,
          nextRawBasis ?? null,
          nextBasisTotal ?? null,
          nextBasisPerShare ?? null,
          nextBasisMode,
          nextNeedsReview,
          nextAsOf ?? null,
          Math.trunc(holdingId),
        ],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthHoldingRecord) : null;
    });
  }

  async deleteManualWealthHolding(holdingId: number): Promise<boolean> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        DELETE FROM wealth_holdings
        WHERE id = $1
          AND source = 'manual'
        `,
        [Math.trunc(holdingId)],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async upsertWealthHoldingSnapshot(
    input: UpsertWealthHoldingSnapshotInput,
  ): Promise<WealthHoldingSnapshotRecord> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO wealth_holding_snapshots (
            account_id, snapshot_date, holding_key, symbol, shares,
            market_value_cents, cost_basis_total_cents
        )
        VALUES ($1, $2::date, $3, $4, $5, $6, $7)
        ON CONFLICT (account_id, snapshot_date, holding_key) DO UPDATE SET
            symbol = EXCLUDED.symbol,
            shares = EXCLUDED.shares,
            market_value_cents = EXCLUDED.market_value_cents,
            cost_basis_total_cents = EXCLUDED.cost_basis_total_cents
        RETURNING *
        `,
        [
          Math.trunc(input.account_id),
          toDateParam(input.snapshot_date),
          stripNul(input.holding_key.trim()),
          stripNul((input.symbol ?? '').trim()),
          String(input.shares),
          Math.trunc(input.market_value_cents),
          input.cost_basis_total_cents !== undefined && input.cost_basis_total_cents !== null
            ? Math.trunc(input.cost_basis_total_cents)
            : null,
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert wealth holding snapshot');
      }
      return normalizeRow(row) as unknown as WealthHoldingSnapshotRecord;
    });
  }

  async listWealthHoldingSnapshots(
    opts?: ListWealthHoldingSnapshotsOptions,
  ): Promise<WealthHoldingSnapshotRecord[]> {
    if (opts?.accountIds !== undefined && opts.accountIds.length === 0) {
      return [];
    }
    if (opts?.holdingKeys !== undefined && opts.holdingKeys.length === 0) {
      return [];
    }
    const accountIds =
      opts?.accountIds !== undefined ? opts.accountIds.map((id) => Math.trunc(id)) : null;
    const holdingKeys =
      opts?.holdingKeys !== undefined ? opts.holdingKeys.map((k) => stripNul(k.trim())) : null;
    const fromDate = toDateParam(opts?.fromDate);
    const toDate = toDateParam(opts?.toDate);

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM wealth_holding_snapshots
        WHERE ($1::bigint[] IS NULL OR account_id = ANY($1::bigint[]))
          AND ($2::date IS NULL OR snapshot_date >= $2::date)
          AND ($3::date IS NULL OR snapshot_date <= $3::date)
          AND ($4::text[] IS NULL OR holding_key = ANY($4::text[]))
        ORDER BY snapshot_date ASC, account_id ASC, holding_key ASC
        `,
        [accountIds, fromDate, toDate, holdingKeys],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as WealthHoldingSnapshotRecord);
    });
  }

  // --- Transactions ---

  async upsertWealthTransactions(
    inputs: UpsertWealthTransactionInput[],
  ): Promise<WealthTransactionRecord[]> {
    if (inputs.length === 0) {
      return [];
    }
    return this.executor.withTransaction(async (client) => {
      const results: WealthTransactionRecord[] = [];
      for (const input of inputs) {
        const res = await client.query(
          `
          INSERT INTO wealth_transactions (
              account_id, provider, external_tx_id, posted_date, transacted_at,
              amount_cents, currency, payee, description, tx_type,
              is_pending, is_transfer, user_edited, tag, raw_metadata_json
          )
          VALUES (
              $1, $2, $3, $4::date, $5::timestamptz,
              $6, $7, $8, $9, $10,
              $11, $12, FALSE, $13, $14::jsonb
          )
          ON CONFLICT (account_id, provider, external_tx_id) DO UPDATE SET
              posted_date = EXCLUDED.posted_date,
              transacted_at = EXCLUDED.transacted_at,
              amount_cents = EXCLUDED.amount_cents,
              currency = EXCLUDED.currency,
              payee = EXCLUDED.payee,
              description = EXCLUDED.description,
              tx_type = CASE
                  WHEN wealth_transactions.user_edited THEN wealth_transactions.tx_type
                  ELSE EXCLUDED.tx_type
              END,
              is_pending = EXCLUDED.is_pending,
              is_transfer = CASE
                  WHEN wealth_transactions.user_edited THEN wealth_transactions.is_transfer
                  ELSE EXCLUDED.is_transfer
              END,
              tag = CASE
                  WHEN wealth_transactions.user_edited THEN wealth_transactions.tag
                  WHEN EXCLUDED.tag <> '' THEN EXCLUDED.tag
                  ELSE wealth_transactions.tag
              END,
              raw_metadata_json = EXCLUDED.raw_metadata_json,
              updated_at = NOW()
          RETURNING *
          `,
          [
            Math.trunc(input.account_id),
            input.provider,
            stripNul(input.external_tx_id.trim()),
            toDateParam(input.posted_date),
            toTimestampParam(input.transacted_at),
            Math.trunc(input.amount_cents),
            stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD',
            stripNul((input.payee ?? '').trim()),
            stripNul((input.description ?? '').trim()),
            input.tx_type ?? 'other',
            Boolean(input.is_pending ?? false),
            Boolean(input.is_transfer ?? false),
            stripNul((input.tag ?? '').trim()),
            jsonParam(input.raw_metadata_json ?? {}),
          ],
        );
        if (res.rows[0]) {
          results.push(normalizeRow(res.rows[0]) as unknown as WealthTransactionRecord);
        }
      }
      return results;
    });
  }

  async listWealthTransactions(
    opts?: ListWealthTransactionsOptions,
  ): Promise<ListWealthTransactionsResult> {
    if (opts?.accountIds !== undefined && opts.accountIds.length === 0) {
      return { transactions: [], totalCount: 0 };
    }
    if (opts?.providers !== undefined && opts.providers.length === 0) {
      return { transactions: [], totalCount: 0 };
    }
    const accountIds =
      opts?.accountIds !== undefined ? opts.accountIds.map((id) => Math.trunc(id)) : null;
    const providers = opts?.providers !== undefined ? [...opts.providers] : null;
    const fromDate = toDateParam(opts?.fromDate);
    const toDate = toDateParam(opts?.toDate);
    const cleanQ = opts?.q ? stripNul(opts.q.trim()) : '';
    const likePattern = cleanQ ? `%${escapeLikePattern(cleanQ)}%` : null;
    const includeTransfers = opts?.includeTransfers ?? true;
    const includeTrades = opts?.includeTrades ?? true;
    const limit = Math.max(1, Math.min(Math.trunc(opts?.limit ?? 50), 500));
    const offset = Math.max(0, Math.trunc(opts?.offset ?? 0));

    const filterParams = [
      accountIds,
      providers,
      fromDate,
      toDate,
      likePattern,
      includeTransfers,
      includeTrades,
    ];
    const whereClause = `
      WHERE ($1::bigint[] IS NULL OR account_id = ANY($1::bigint[]))
        AND ($2::text[] IS NULL OR provider = ANY($2::text[]))
        AND ($3::date IS NULL OR posted_date >= $3::date)
        AND ($4::date IS NULL OR posted_date <= $4::date)
        AND (
          $5::text IS NULL
          OR payee ILIKE $5::text ESCAPE '\\'
          OR description ILIKE $5::text ESCAPE '\\'
          OR tag ILIKE $5::text ESCAPE '\\'
        )
        AND ($6::boolean = TRUE OR is_transfer = FALSE)
        AND ($7::boolean = TRUE OR tx_type <> 'trade')
    `;

    return this.executor.withClient(async (client) => {
      const countRes = await client.query(
        `
        SELECT COUNT(*)::integer AS total_count
        FROM wealth_transactions
        ${whereClause}
        `,
        filterParams,
      );
      const totalCount = Number(countRes.rows[0]?.total_count ?? 0);

      const listRes = await client.query(
        `
        SELECT *
        FROM wealth_transactions
        ${whereClause}
        ORDER BY posted_date DESC, id DESC
        LIMIT $8 OFFSET $9
        `,
        [...filterParams, limit, offset],
      );
      return {
        transactions: listRes.rows.map(
          (row) => normalizeRow(row) as unknown as WealthTransactionRecord,
        ),
        totalCount,
      };
    });
  }

  async getWealthTransaction(txId: number): Promise<WealthTransactionRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query('SELECT * FROM wealth_transactions WHERE id = $1', [
        Math.trunc(txId),
      ]);
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthTransactionRecord) : null;
    });
  }

  async applyAddonCardDuplicateLinks(
    primaryAccountId: number,
    clearIds: number[],
    pairs: [number, number][],
  ): Promise<void> {
    await this.executor.withTransaction(async (client) => {
      if (clearIds.length)
        await client.query(
          'UPDATE wealth_transactions SET duplicate_of_tx_id = NULL, updated_at = NOW() WHERE account_id = $1 AND id = ANY($2::bigint[])',
          [primaryAccountId, clearIds],
        );
      for (const [primaryTxId, addonTxId] of pairs)
        await client.query(
          'UPDATE wealth_transactions SET duplicate_of_tx_id = $1, updated_at = NOW() WHERE id = $2 AND account_id = $3 AND addon_dedup_overridden = FALSE',
          [addonTxId, primaryTxId, primaryAccountId],
        );
    });
  }

  async updateWealthTransaction(
    txId: number,
    input: UpdateWealthTransactionInput,
  ): Promise<WealthTransactionRecord | null> {
    return this.executor.withTransaction(async (client) => {
      const existingRes = await client.query('SELECT * FROM wealth_transactions WHERE id = $1', [
        Math.trunc(txId),
      ]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const nextIsTransfer =
        input.is_transfer !== undefined && input.is_transfer !== null
          ? Boolean(input.is_transfer)
          : existing.is_transfer;
      const nextTag =
        input.tag !== undefined && input.tag !== null ? stripNul(input.tag.trim()) : existing.tag;
      const nextTxType =
        input.tx_type !== undefined && input.tx_type !== null ? input.tx_type : existing.tx_type;
      const nextUserEdited =
        input.user_edited !== undefined && input.user_edited !== null
          ? Boolean(input.user_edited)
          : true;

      const res = await client.query(
        `
        UPDATE wealth_transactions
        SET is_transfer = $1,
            tag = $2,
            tx_type = $3,
            user_edited = $4,
            duplicate_of_tx_id = CASE WHEN $6::boolean IS NULL THEN duplicate_of_tx_id ELSE NULL END,
            addon_dedup_overridden = CASE WHEN $6::boolean IS NULL THEN addon_dedup_overridden ELSE NOT $6::boolean END,
            updated_at = NOW()
        WHERE id = $5
        RETURNING *
        `,
        [
          nextIsTransfer,
          nextTag,
          nextTxType,
          nextUserEdited,
          Math.trunc(txId),
          input.ignore_addon_duplicate ?? null,
        ],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthTransactionRecord) : null;
    });
  }

  // --- Sync Runs ---

  async createWealthSyncRun(input: CreateWealthSyncRunInput): Promise<WealthSyncRunRecord> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO wealth_sync_runs (connection_id, provider, trigger, status, stats_json)
        VALUES ($1, $2, $3, 'running', $4::jsonb)
        RETURNING *
        `,
        [
          input.connection_id !== undefined && input.connection_id !== null
            ? Math.trunc(input.connection_id)
            : null,
          input.provider,
          input.trigger,
          jsonParam(input.stats_json ?? {}),
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to create wealth sync run');
      }
      return normalizeRow(row) as unknown as WealthSyncRunRecord;
    });
  }

  async finishWealthSyncRun(
    runId: number,
    input: FinishWealthSyncRunInput,
  ): Promise<WealthSyncRunRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE wealth_sync_runs
        SET status = $1,
            stats_json = COALESCE($2::jsonb, stats_json),
            error_message = $3,
            finished_at = NOW()
        WHERE id = $4
        RETURNING *
        `,
        [
          input.status,
          input.stats_json !== undefined && input.stats_json !== null
            ? jsonParam(input.stats_json)
            : null,
          stripNulNullable(input.error_message),
          Math.trunc(runId),
        ],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthSyncRunRecord) : null;
    });
  }

  async listWealthSyncRuns(opts?: ListWealthSyncRunsOptions): Promise<WealthSyncRunRecord[]> {
    const connectionId =
      opts?.connectionId !== undefined && opts.connectionId !== null
        ? Math.trunc(opts.connectionId)
        : null;
    const provider = opts?.provider ?? null;
    const limit = Math.max(1, Math.min(Math.trunc(opts?.limit ?? 20), 200));

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM wealth_sync_runs
        WHERE ($1::bigint IS NULL OR connection_id = $1::bigint)
          AND ($2::text IS NULL OR provider = $2::text)
        ORDER BY id DESC
        LIMIT $3
        `,
        [connectionId, provider, limit],
      );
      return res.rows.map((row) => normalizeRow(row) as unknown as WealthSyncRunRecord);
    });
  }
}
