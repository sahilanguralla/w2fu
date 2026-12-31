import type {
  ActualBudgetConnectionRecord,
  ActualBudgetPayeeRecord,
  SpendCategorizationRuleRecord,
  SpendCategoryRecord,
  WealthTransactionRecord,
} from '@w2fu/shared';
import type {
  ActualBudgetConnectionWithCredentialsRecord,
  BatchUpdateWealthTransactionCategoryInput,
  CreateSpendCategorizationRuleInput,
  CreateSpendCategoryInput,
  ListSpendCategoriesOptions,
  ListSpendCategorizationRulesOptions,
  SyncActualBudgetSnapshotInput,
  SyncActualBudgetSnapshotResult,
  UpdateActualBudgetConnectionSyncStateInput,
  UpdateSpendCategorizationRuleInput,
  UpdateWealthTransactionCategoryInput,
  UpsertActualBudgetConnectionInput,
} from '../types/db.js';
import type { WealthDbExecutor, WealthQueryClientLike } from '../wealth/wealth-repository.js';

export const BUILTIN_SPEND_CATEGORIES: readonly {
  name: string;
  group_name: string;
  color: string;
  sort_order: number;
}[] = Object.freeze([
  { name: 'Groceries', group_name: 'Everyday', color: '#0f766e', sort_order: 10 },
  { name: 'Dining & Coffee', group_name: 'Everyday', color: '#d97706', sort_order: 20 },
  { name: 'Housing & Utilities', group_name: 'Fixed', color: '#2563eb', sort_order: 30 },
  { name: 'Transit & Gas', group_name: 'Transport', color: '#7c3aed', sort_order: 40 },
  { name: 'Travel', group_name: 'Lifestyle', color: '#0891b2', sort_order: 50 },
  { name: 'Shopping', group_name: 'Lifestyle', color: '#db2777', sort_order: 60 },
  { name: 'Subscriptions & Software', group_name: 'Fixed', color: '#4f46e5', sort_order: 70 },
  { name: 'Healthcare', group_name: 'Health', color: '#dc2626', sort_order: 80 },
  { name: 'Entertainment', group_name: 'Lifestyle', color: '#ea580c', sort_order: 90 },
  { name: 'Personal & Services', group_name: 'Everyday', color: '#059669', sort_order: 100 },
  { name: 'Education', group_name: 'Growth', color: '#0284c7', sort_order: 110 },
  { name: 'Other', group_name: 'General', color: '#64748b', sort_order: 120 },
]);

const ACTUAL_CATEGORY_PALETTE = [
  '#0f766e',
  '#2563eb',
  '#d97706',
  '#7c3aed',
  '#db2777',
  '#0891b2',
  '#4f46e5',
  '#dc2626',
  '#059669',
  '#ea580c',
  '#0284c7',
  '#9333ea',
  '#16a34a',
  '#ca8a04',
];

const ACTUAL_CONN_SAFE_COLUMNS = `
  id, label, server_url, budget_sync_id, has_encryption_password,
  status, last_synced_at, last_error,
  categories_synced_count, rules_synced_count, payees_synced_count,
  created_at, updated_at
`;

const ACTUAL_CONN_WITH_CREDENTIALS_COLUMNS = `
  id, label, server_url, budget_sync_id, has_encryption_password,
  encrypted_credentials, status, last_synced_at, last_error,
  categories_synced_count, rules_synced_count, payees_synced_count,
  created_at, updated_at
`;

function stripNul(text: string): string {
  return text.replaceAll('\x00', '');
}

function stripNulNullable(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return stripNul(String(value));
}

function stripNulJson<T>(value: T): T {
  if (typeof value === 'string') return stripNul(value) as T;
  if (Array.isArray(value)) return value.map((item) => stripNulJson(item)) as T;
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

function normalizeSafeActualConnection(row: Record<string, unknown>): ActualBudgetConnectionRecord {
  const out = normalizeRow(row);
  delete out.encrypted_credentials;
  return out as unknown as ActualBudgetConnectionRecord;
}

function toTimestampParam(val: string | Date | null | undefined): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date) return val.toISOString();
  return stripNul(String(val));
}

export function deterministicCategoryColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return ACTUAL_CATEGORY_PALETTE[hash % ACTUAL_CATEGORY_PALETTE.length]!;
}

/**
 * Promote stale Actual categories referenced by `spend_category_locked = true` transactions
 * to `source = 'custom', external_id = NULL, connection_id = NULL` instead of deleting them,
 * and delete unreferenced/unlocked stale categories cleanly.
 */
async function handleRemovedActualCategories(
  client: WealthQueryClientLike,
  staleCategoryIds: number[],
): Promise<number> {
  if (staleCategoryIds.length === 0) return 0;

  const lockedRefRes = await client.query(
    `
    SELECT DISTINCT spend_category_id
    FROM wealth_transactions
    WHERE spend_category_locked = TRUE
      AND spend_category_id = ANY($1::bigint[])
    `,
    [staleCategoryIds],
  );

  const lockedSet = new Set<number>(
    lockedRefRes.rows
      .map((r) => Number(r.spend_category_id))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  );

  let promotedCount = 0;
  const toDeleteIds: number[] = [];

  for (const catId of staleCategoryIds) {
    if (!lockedSet.has(catId)) {
      toDeleteIds.push(catId);
      continue;
    }

    const catRes = await client.query(
      'SELECT id, name, group_name FROM spend_categories WHERE id = $1',
      [catId],
    );
    const catRow = catRes.rows[0];
    if (!catRow) continue;

    const baseName = String(catRow.name ?? 'Preserved Category').trim() || 'Preserved Category';
    const groupName = String(catRow.group_name ?? 'General').trim() || 'General';

    // Check if a custom category with the exact same (group_name, name) already exists
    const collisionRes = await client.query(
      `
      SELECT id FROM spend_categories
      WHERE source = 'custom'
        AND external_id IS NULL
        AND lower(group_name) = lower($1)
        AND lower(name) = lower($2)
      LIMIT 1
      `,
      [groupName, baseName],
    );

    let nextName = baseName;
    if (collisionRes.rows.length > 0) {
      nextName = `${baseName} (Preserved #${catId})`;
    }

    await client.query(
      `
      UPDATE spend_categories
      SET source = 'custom',
          external_id = NULL,
          connection_id = NULL,
          name = $1,
          updated_at = NOW()
      WHERE id = $2
      `,
      [nextName, catId],
    );
    promotedCount += 1;
  }

  if (toDeleteIds.length > 0) {
    await client.query('DELETE FROM spend_categories WHERE id = ANY($1::bigint[])', [toDeleteIds]);
  }

  return promotedCount;
}

/**
 * Parameterized PostgreSQL repository for Spends categories, rules, and Actual Budget sync.
 */
export class SpendsRepository {
  private readonly executor: WealthDbExecutor;

  constructor(executor: WealthDbExecutor) {
    this.executor = executor;
  }

  // --- Actual Budget Connection ---

  async getActualBudgetConnection(): Promise<ActualBudgetConnectionRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT ${ACTUAL_CONN_SAFE_COLUMNS}
        FROM actual_budget_connections
        ORDER BY id DESC
        LIMIT 1
        `,
      );
      const row = res.rows[0];
      return row ? normalizeSafeActualConnection(row) : null;
    });
  }

  async getActualBudgetConnectionWithCredentials(
    connectionId?: number,
  ): Promise<ActualBudgetConnectionWithCredentialsRecord | null> {
    return this.executor.withClient(async (client) => {
      const res =
        connectionId !== undefined && Number.isSafeInteger(connectionId) && connectionId > 0
          ? await client.query(
              `
              SELECT ${ACTUAL_CONN_WITH_CREDENTIALS_COLUMNS}
              FROM actual_budget_connections
              WHERE id = $1
              `,
              [Math.trunc(connectionId)],
            )
          : await client.query(
              `
              SELECT ${ACTUAL_CONN_WITH_CREDENTIALS_COLUMNS}
              FROM actual_budget_connections
              ORDER BY id DESC
              LIMIT 1
              `,
            );
      const row = res.rows[0];
      return row
        ? (normalizeRow(row) as unknown as ActualBudgetConnectionWithCredentialsRecord)
        : null;
    });
  }

  async upsertActualBudgetConnection(
    input: UpsertActualBudgetConnectionInput,
  ): Promise<ActualBudgetConnectionRecord> {
    return this.executor.withTransaction(async (client) => {
      if (input.id !== undefined && input.id !== null && input.id > 0) {
        const res = await client.query(
          `
          UPDATE actual_budget_connections
          SET label = $1,
              server_url = $2,
              budget_sync_id = $3,
              has_encryption_password = $4,
              encrypted_credentials = $5,
              status = $6,
              last_error = NULL,
              updated_at = NOW()
          WHERE id = $7
          RETURNING ${ACTUAL_CONN_SAFE_COLUMNS}
          `,
          [
            stripNul(input.label.trim()) || 'Actual Budget',
            stripNul(input.server_url.trim()),
            stripNul(input.budget_sync_id.trim()),
            Boolean(input.has_encryption_password),
            stripNul(input.encrypted_credentials),
            input.status ?? 'active',
            Math.trunc(input.id),
          ],
        );
        const updated = res.rows[0];
        if (updated) {
          return normalizeSafeActualConnection(updated);
        }
      }

      const res = await client.query(
        `
        INSERT INTO actual_budget_connections (
            label, server_url, budget_sync_id, has_encryption_password,
            encrypted_credentials, status
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING ${ACTUAL_CONN_SAFE_COLUMNS}
        `,
        [
          stripNul(input.label.trim()) || 'Actual Budget',
          stripNul(input.server_url.trim()),
          stripNul(input.budget_sync_id.trim()),
          Boolean(input.has_encryption_password),
          stripNul(input.encrypted_credentials),
          input.status ?? 'active',
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to upsert Actual Budget connection');
      }
      return normalizeSafeActualConnection(row);
    });
  }

  async updateActualBudgetConnectionSyncState(
    connectionId: number,
    input: UpdateActualBudgetConnectionSyncStateInput,
  ): Promise<ActualBudgetConnectionRecord | null> {
    const setClauses: string[] = [];
    const params: unknown[] = [];
    const pushSet = (col: string, val: unknown): void => {
      params.push(val);
      setClauses.push(`${col} = $${params.length}`);
    };

    if (input.label !== undefined && input.label !== null) {
      pushSet('label', stripNul(input.label.trim()));
    }
    if (input.status !== undefined && input.status !== null) {
      pushSet('status', input.status);
    }
    if ('last_synced_at' in input && input.last_synced_at !== undefined) {
      pushSet('last_synced_at', toTimestampParam(input.last_synced_at));
    }
    if ('last_error' in input && input.last_error !== undefined) {
      pushSet('last_error', stripNulNullable(input.last_error));
    }
    if (input.categories_synced_count !== undefined && input.categories_synced_count !== null) {
      pushSet('categories_synced_count', Math.max(0, Math.trunc(input.categories_synced_count)));
    }
    if (input.rules_synced_count !== undefined && input.rules_synced_count !== null) {
      pushSet('rules_synced_count', Math.max(0, Math.trunc(input.rules_synced_count)));
    }
    if (input.payees_synced_count !== undefined && input.payees_synced_count !== null) {
      pushSet('payees_synced_count', Math.max(0, Math.trunc(input.payees_synced_count)));
    }

    if (setClauses.length === 0) {
      return this.getActualBudgetConnection();
    }

    setClauses.push('updated_at = NOW()');
    params.push(Math.trunc(connectionId));

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE actual_budget_connections
        SET ${setClauses.join(', ')}
        WHERE id = $${params.length}
        RETURNING ${ACTUAL_CONN_SAFE_COLUMNS}
        `,
        params,
      );
      const row = res.rows[0];
      return row ? normalizeSafeActualConnection(row) : null;
    });
  }

  async deleteActualBudgetConnection(
    connectionId: number,
  ): Promise<{ deleted: boolean; promotedLockedCategoriesCount: number }> {
    const connId = Math.trunc(connectionId);
    return this.executor.withTransaction(async (client) => {
      const existsRes = await client.query(
        'SELECT id FROM actual_budget_connections WHERE id = $1',
        [connId],
      );
      if (existsRes.rows.length === 0) {
        return { deleted: false, promotedLockedCategoriesCount: 0 };
      }

      const actualCatsRes = await client.query(
        `
        SELECT id FROM spend_categories
        WHERE connection_id = $1 AND source = 'actual'
        `,
        [connId],
      );
      const actualCatIds = actualCatsRes.rows.map((r) => Number(r.id));
      const promotedLockedCategoriesCount = await handleRemovedActualCategories(
        client,
        actualCatIds,
      );

      await client.query('DELETE FROM actual_budget_connections WHERE id = $1', [connId]);
      return { deleted: true, promotedLockedCategoriesCount };
    });
  }

  // --- Spend Categories ---

  async listSpendCategories(opts?: ListSpendCategoriesOptions): Promise<SpendCategoryRecord[]> {
    const includeHidden = opts?.includeHidden ?? false;
    const includeIncome = opts?.includeIncome ?? false;
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM spend_categories
        WHERE ($1::boolean = TRUE OR is_hidden = FALSE)
          AND ($2::boolean = TRUE OR is_income = FALSE)
        ORDER BY
          CASE source WHEN 'actual' THEN 0 WHEN 'custom' THEN 1 ELSE 2 END,
          sort_order ASC,
          lower(group_name) ASC,
          lower(name) ASC,
          id ASC
        `,
        [includeHidden, includeIncome],
      );
      return res.rows.map((r) => normalizeRow(r) as unknown as SpendCategoryRecord);
    });
  }

  async getSpendCategory(categoryId: number): Promise<SpendCategoryRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query('SELECT * FROM spend_categories WHERE id = $1', [
        Math.trunc(categoryId),
      ]);
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as SpendCategoryRecord) : null;
    });
  }

  async createSpendCategory(input: CreateSpendCategoryInput): Promise<SpendCategoryRecord> {
    const name = stripNul(input.name.trim());
    const groupName = stripNul((input.group_name ?? 'Custom').trim()) || 'Custom';
    const color =
      stripNul((input.color ?? '').trim()) || deterministicCategoryColor(`${groupName}:${name}`);
    const source = input.source ?? 'custom';
    const isIncome = Boolean(input.is_income ?? false);
    const sortOrder = Math.trunc(input.sort_order ?? 200);

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO spend_categories (name, group_name, color, source, is_income, is_hidden, sort_order)
        VALUES ($1, $2, $3, $4, $5, FALSE, $6)
        ON CONFLICT (source, lower(group_name), lower(name)) WHERE external_id IS NULL
        DO UPDATE SET
            color = CASE WHEN spend_categories.color = '' THEN EXCLUDED.color ELSE spend_categories.color END,
            updated_at = NOW()
        RETURNING *
        `,
        [name, groupName, color, source, isIncome, sortOrder],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to create spend category');
      }
      return normalizeRow(row) as unknown as SpendCategoryRecord;
    });
  }

  async syncActualBudgetSnapshot(
    connectionId: number,
    snapshot: SyncActualBudgetSnapshotInput,
  ): Promise<SyncActualBudgetSnapshotResult> {
    const connId = Math.trunc(connectionId);
    return this.executor.withTransaction(async (client) => {
      // 1. Upsert Actual categories
      const catIdByExtId = new Map<string, number>();
      const incomingCatExtIds: string[] = [];

      for (const cat of snapshot.categories) {
        const extId = stripNul(cat.external_id.trim());
        const name = stripNul(cat.name.trim());
        const groupName = stripNul(cat.group_name.trim()) || 'General';
        if (!extId || !name) continue;
        incomingCatExtIds.push(extId);
        const color = deterministicCategoryColor(`${groupName}:${name}`);

        const res = await client.query(
          `
          INSERT INTO spend_categories (
              connection_id, name, group_name, color, source, external_id,
              is_income, is_hidden, sort_order
          )
          VALUES ($1, $2, $3, $4, 'actual', $5, $6, $7, $8)
          ON CONFLICT (source, external_id) WHERE external_id IS NOT NULL
          DO UPDATE SET
              connection_id = EXCLUDED.connection_id,
              name = EXCLUDED.name,
              group_name = EXCLUDED.group_name,
              color = CASE WHEN spend_categories.color = '' THEN EXCLUDED.color ELSE spend_categories.color END,
              is_income = EXCLUDED.is_income,
              is_hidden = EXCLUDED.is_hidden,
              sort_order = EXCLUDED.sort_order,
              updated_at = NOW()
          RETURNING id
          `,
          [
            connId,
            name,
            groupName,
            color,
            extId,
            Boolean(cat.is_income),
            Boolean(cat.is_hidden),
            Math.trunc(cat.sort_order),
          ],
        );
        const rowId = Number(res.rows[0]?.id ?? 0);
        if (rowId > 0) {
          catIdByExtId.set(extId, rowId);
        }
      }

      // Promote or delete stale Actual categories for this connection
      const existingCatsRes = await client.query(
        `
        SELECT id, external_id
        FROM spend_categories
        WHERE connection_id = $1 AND source = 'actual'
        `,
        [connId],
      );
      const incomingCatSet = new Set(incomingCatExtIds);
      const staleCatIds: number[] = [];
      for (const row of existingCatsRes.rows) {
        const ext = typeof row.external_id === 'string' ? row.external_id : '';
        if (!incomingCatSet.has(ext)) {
          staleCatIds.push(Number(row.id));
        }
      }
      const promotedLockedCategoriesCount = await handleRemovedActualCategories(
        client,
        staleCatIds,
      );

      // 2. Upsert Actual payees & remove stale ones
      const incomingPayeeExtIds: string[] = [];
      for (const payee of snapshot.payees) {
        const extId = stripNul(payee.external_id.trim());
        const name = stripNul(payee.name.trim());
        if (!extId || !name || payee.transfer_acct) continue;
        incomingPayeeExtIds.push(extId);
        await client.query(
          `
          INSERT INTO actual_budget_payees (connection_id, external_id, name, transfer_acct, updated_at)
          VALUES ($1, $2, $3, NULL, NOW())
          ON CONFLICT (connection_id, external_id) DO UPDATE SET
              name = EXCLUDED.name,
              transfer_acct = NULL,
              updated_at = NOW()
          `,
          [connId, extId, name],
        );
      }

      if (incomingPayeeExtIds.length > 0) {
        await client.query(
          `
          DELETE FROM actual_budget_payees
          WHERE connection_id = $1 AND NOT (external_id = ANY($2::text[]))
          `,
          [connId, incomingPayeeExtIds],
        );
      } else {
        await client.query('DELETE FROM actual_budget_payees WHERE connection_id = $1', [connId]);
      }

      // 3. Upsert Actual categorization rules & remove stale ones
      const incomingRuleExtIds: string[] = [];
      for (const rule of snapshot.rules) {
        const extId = stripNul(rule.external_id.trim());
        if (!extId) continue;
        incomingRuleExtIds.push(extId);
        const targetCategoryId =
          rule.target_category_external_id !== null
            ? (catIdByExtId.get(rule.target_category_external_id) ?? null)
            : null;

        await client.query(
          `
          INSERT INTO spend_categorization_rules (
              connection_id, source, external_id, stage, conditions_op,
              conditions_json, actions_json, target_category_id, priority, enabled
          )
          VALUES ($1, 'actual', $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, TRUE)
          ON CONFLICT (connection_id, source, external_id) WHERE external_id IS NOT NULL
          DO UPDATE SET
              stage = EXCLUDED.stage,
              conditions_op = EXCLUDED.conditions_op,
              conditions_json = EXCLUDED.conditions_json,
              actions_json = EXCLUDED.actions_json,
              target_category_id = EXCLUDED.target_category_id,
              priority = EXCLUDED.priority,
              updated_at = NOW()
          `,
          [
            connId,
            extId,
            rule.stage,
            rule.conditions_op,
            jsonParam(rule.conditions_json),
            jsonParam(rule.actions_json),
            targetCategoryId,
            Math.trunc(rule.priority),
          ],
        );
      }

      if (incomingRuleExtIds.length > 0) {
        await client.query(
          `
          DELETE FROM spend_categorization_rules
          WHERE connection_id = $1
            AND source = 'actual'
            AND external_id IS NOT NULL
            AND NOT (external_id = ANY($2::text[]))
          `,
          [connId, incomingRuleExtIds],
        );
      } else {
        await client.query(
          `
          DELETE FROM spend_categorization_rules
          WHERE connection_id = $1 AND source = 'actual'
          `,
          [connId],
        );
      }

      return {
        categoriesSynced: incomingCatExtIds.length,
        payeesSynced: incomingPayeeExtIds.length,
        rulesSynced: incomingRuleExtIds.length,
        promotedLockedCategoriesCount,
      };
    });
  }

  // --- Payees ---

  async listActualBudgetPayees(connectionId?: number | null): Promise<ActualBudgetPayeeRecord[]> {
    const connId =
      connectionId !== undefined && connectionId !== null ? Math.trunc(connectionId) : null;
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT *
        FROM actual_budget_payees
        WHERE ($1::bigint IS NULL OR connection_id = $1::bigint)
        ORDER BY lower(name) ASC, id ASC
        `,
        [connId],
      );
      return res.rows.map((r) => normalizeRow(r) as unknown as ActualBudgetPayeeRecord);
    });
  }

  // --- Categorization Rules ---

  async listSpendCategorizationRules(
    opts?: ListSpendCategorizationRulesOptions,
  ): Promise<SpendCategorizationRuleRecord[]> {
    const source = opts?.source ?? null;
    const enabledOnly = opts?.enabledOnly ?? false;
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        SELECT r.*, c.name AS target_category_name
        FROM spend_categorization_rules r
        LEFT JOIN spend_categories c ON c.id = r.target_category_id
        WHERE ($1::text IS NULL OR r.source = $1::text)
          AND ($2::boolean = FALSE OR r.enabled = TRUE)
        ORDER BY
          CASE r.source WHEN 'custom' THEN 0 ELSE 1 END,
          CASE r.stage WHEN 'pre' THEN 0 WHEN 'main' THEN 1 ELSE 2 END,
          r.priority ASC,
          r.id ASC
        `,
        [source, enabledOnly],
      );
      return res.rows.map((r) => normalizeRow(r) as unknown as SpendCategorizationRuleRecord);
    });
  }

  async createSpendCategorizationRule(
    input: CreateSpendCategorizationRuleInput,
  ): Promise<SpendCategorizationRuleRecord> {
    const source = input.source ?? 'custom';
    const stage = input.stage ?? 'main';
    const conditionsOp = input.conditions_op ?? 'and';
    const priority = Math.trunc(input.priority ?? 100);
    const enabled = input.enabled ?? true;
    const targetCategoryId = Math.trunc(input.target_category_id);

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        INSERT INTO spend_categorization_rules (
            connection_id, source, external_id, stage, conditions_op,
            conditions_json, actions_json, target_category_id, priority, enabled
        )
        VALUES (NULL, $1, NULL, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)
        RETURNING *
        `,
        [
          source,
          stage,
          conditionsOp,
          jsonParam(input.conditions_json),
          jsonParam(
            input.actions_json ?? [
              { op: 'set', field: 'category', value: String(targetCategoryId) },
            ],
          ),
          targetCategoryId,
          priority,
          enabled,
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error('Failed to create spend categorization rule');
      }
      const catRes = await client.query('SELECT name FROM spend_categories WHERE id = $1', [
        targetCategoryId,
      ]);
      const normalized = normalizeRow(row) as unknown as SpendCategorizationRuleRecord;
      normalized.target_category_name =
        typeof catRes.rows[0]?.name === 'string' ? catRes.rows[0].name : null;
      return normalized;
    });
  }

  async updateSpendCategorizationRule(
    ruleId: number,
    input: UpdateSpendCategorizationRuleInput,
  ): Promise<SpendCategorizationRuleRecord | null> {
    const setClauses: string[] = [];
    const params: unknown[] = [];
    const pushSet = (col: string, val: unknown, cast = ''): void => {
      params.push(val);
      setClauses.push(`${col} = $${params.length}${cast}`);
    };

    if (input.target_category_id !== undefined && input.target_category_id !== null) {
      pushSet('target_category_id', Math.trunc(input.target_category_id));
    }
    if (input.conditions_op !== undefined && input.conditions_op !== null) {
      pushSet('conditions_op', input.conditions_op);
    }
    if (input.conditions_json !== undefined && input.conditions_json !== null) {
      pushSet('conditions_json', jsonParam(input.conditions_json), '::jsonb');
    }
    if (input.priority !== undefined && input.priority !== null) {
      pushSet('priority', Math.trunc(input.priority));
    }
    if (input.enabled !== undefined && input.enabled !== null) {
      pushSet('enabled', Boolean(input.enabled));
    }

    if (setClauses.length === 0) return null;

    setClauses.push('updated_at = NOW()');
    params.push(Math.trunc(ruleId));

    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE spend_categorization_rules
        SET ${setClauses.join(', ')}
        WHERE id = $${params.length}
        RETURNING *
        `,
        params,
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as SpendCategorizationRuleRecord) : null;
    });
  }

  async deleteSpendCategorizationRule(ruleId: number): Promise<boolean> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        DELETE FROM spend_categorization_rules
        WHERE id = $1 AND source = 'custom'
        `,
        [Math.trunc(ruleId)],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  // --- Wealth Transaction Category Updates ---

  async updateWealthTransactionCategory(
    txId: number,
    input: UpdateWealthTransactionCategoryInput,
  ): Promise<WealthTransactionRecord | null> {
    return this.executor.withClient(async (client) => {
      const res = await client.query(
        `
        UPDATE wealth_transactions
        SET spend_category_id = $1,
            spend_category_source = $2,
            spend_category_locked = $3,
            normalized_payee = COALESCE($4, normalized_payee),
            mcc_code = COALESCE($5, mcc_code),
            updated_at = NOW()
        WHERE id = $6
        RETURNING *
        `,
        [
          input.spend_category_id !== null ? Math.trunc(input.spend_category_id) : null,
          input.spend_category_source,
          Boolean(input.spend_category_locked),
          input.normalized_payee !== undefined ? stripNul(input.normalized_payee.trim()) : null,
          input.mcc_code !== undefined ? stripNul(input.mcc_code.trim()) : null,
          Math.trunc(txId),
        ],
      );
      const row = res.rows[0];
      return row ? (normalizeRow(row) as unknown as WealthTransactionRecord) : null;
    });
  }

  async batchUpdateWealthTransactionCategories(
    updates: BatchUpdateWealthTransactionCategoryInput[],
  ): Promise<number> {
    if (updates.length === 0) return 0;
    return this.executor.withTransaction(async (client) => {
      let updatedCount = 0;
      for (const u of updates) {
        const res = await client.query(
          `
          UPDATE wealth_transactions
          SET spend_category_id = $1,
              spend_category_source = $2,
              normalized_payee = $3,
              mcc_code = $4,
              updated_at = NOW()
          WHERE id = $5 AND spend_category_locked = FALSE
          `,
          [
            u.spend_category_id !== null ? Math.trunc(u.spend_category_id) : null,
            u.spend_category_source,
            stripNul(u.normalized_payee.trim()),
            stripNul(u.mcc_code.trim()),
            Math.trunc(u.tx_id),
          ],
        );
        updatedCount += res.rowCount ?? 0;
      }
      return updatedCount;
    });
  }
}
