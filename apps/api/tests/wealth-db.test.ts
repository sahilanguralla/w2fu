import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  PostgresDatabase,
  REQUIRED_SCHEMA_TABLES,
  type PoolClientLike,
  type PoolFactory,
} from '../src/db.js';
import { listMigrationFiles } from '../src/db-migrate.js';
import { FakeDatabase } from './helpers/fake-db.js';

const WEALTH_TABLES = [
  'wealth_connections',
  'wealth_provider_accounts',
  'wealth_balance_snapshots',
  'wealth_holdings',
  'wealth_holding_snapshots',
  'wealth_transactions',
  'wealth_sync_runs',
] as const;

describe('Wealth Monitoring Migration 006 & Schema Readiness', () => {
  it('discovers idempotent 006_wealth_monitoring.sql defining all 7 wealth tables, account columns, backfills, and 5-column identity index', () => {
    const files = listMigrationFiles();
    const m006 = files.find((f) => f.name === '006_wealth_monitoring.sql');
    assert.ok(m006, 'Expected 006_wealth_monitoring.sql to exist in migrations directory');

    const sql = readFileSync(m006.fullPath, 'utf8');

    for (const table of WEALTH_TABLES) {
      assert.match(
        sql,
        new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\b`, 'i'),
        `Missing CREATE TABLE IF NOT EXISTS ${table}`,
      );
    }

    assert.match(sql, /accounts_tax_wrapper_check/i);
    for (const wrapper of ['real_estate', 'loan_mortgage', 'other_asset', 'other_liability']) {
      assert.ok(sql.includes(`'${wrapper}'`), `Missing tax_wrapper value '${wrapper}'`);
    }

    for (const col of [
      'account_kind',
      'account_subtype',
      'disambiguator',
      'source_kind',
      'include_in_net_worth',
      'currency',
      'balance_source_priority',
      'holdings_source_priority',
      'transactions_source_priority',
    ]) {
      assert.match(
        sql,
        new RegExp(`ADD COLUMN IF NOT EXISTS\\s+${col}\\b`, 'i'),
        `Missing column ${col}`,
      );
    }

    // Backfills for liability and subtype defaults
    assert.match(sql, /SET\s+account_kind\s*=\s*'liability'/i);
    assert.match(sql, /SET\s+account_subtype\s*=\s*'credit_card'/i);
    assert.match(sql, /SET\s+account_subtype\s*=\s*'retirement'/i);

    // 5-column unique identity index replacing previous 4-column index
    assert.match(sql, /DROP INDEX IF EXISTS\s+idx_accounts_identity/i);
    assert.match(
      sql,
      /CREATE UNIQUE INDEX\s+idx_accounts_identity[\s\S]*lower\(institution\)\s*,\s*account_last4\s*,\s*owner\s*,\s*plan_number\s*,\s*disambiguator/i,
    );

    // Supporting indexes
    for (const idx of [
      'idx_wealth_provider_accounts_canonical',
      'idx_wealth_balance_snapshots_date',
      'idx_wealth_holdings_account',
      'idx_wealth_holding_snapshots_date',
      'idx_wealth_transactions_posted_date',
      'idx_wealth_transactions_account_date',
    ]) {
      assert.match(sql, new RegExp(`CREATE INDEX IF NOT EXISTS\\s+${idx}\\b`, 'i'));
    }
  });

  it('includes all 7 wealth_* tables in REQUIRED_SCHEMA_TABLES', () => {
    for (const table of WEALTH_TABLES) {
      assert.ok(REQUIRED_SCHEMA_TABLES.includes(table), `REQUIRED_SCHEMA_TABLES missing ${table}`);
    }
  });

  it('discovers idempotent 007_rsu_equity_plan.sql extending account_subtype and adding rsu_balance_mode', async () => {
    const files = listMigrationFiles();
    const m007 = files.find((f) => f.name === '007_rsu_equity_plan.sql');
    assert.ok(m007, 'Expected 007_rsu_equity_plan.sql to exist in migrations directory');

    const sql = readFileSync(m007.fullPath, 'utf8');
    assert.match(sql, /accounts_account_subtype_check/i);
    assert.ok(sql.includes("'equity_plan'"));
    assert.ok(sql.includes("'rsu_vesting'"));
    assert.match(sql, /ADD COLUMN IF NOT EXISTS\s+rsu_balance_mode\b/i);
    assert.match(sql, /accounts_rsu_balance_mode_check/i);
    assert.ok(sql.includes("'full_balance'"));
    assert.ok(sql.includes("'available_only'"));
    assert.ok(sql.includes("'exclude_unvested'"));

    const db = new FakeDatabase();
    const acc = await db.upsertAccount({
      institution: 'Shareworks',
      account_label: 'Shareworks Equity Awards',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'equity_plan',
      rsu_balance_mode: 'available_only',
      disambiguator: 'simplefin:sw-1',
    });
    assert.equal(acc.account_subtype, 'equity_plan');
    assert.equal(acc.rsu_balance_mode, 'available_only');

    const updated = await db.updateAccount(acc.id, {
      account_subtype: 'rsu_vesting',
      rsu_balance_mode: 'exclude_unvested',
      include_in_net_worth: false,
    });
    assert.equal(updated?.account_subtype, 'rsu_vesting');
    assert.equal(updated?.rsu_balance_mode, 'exclude_unvested');
    assert.equal(updated?.include_in_net_worth, false);
  });
});

describe('Account disambiguator and wealth settings', () => {
  it('deduplicates PDF accounts with default disambiguator while keeping distinct disambiguated accounts separate', async () => {
    const db = new FakeDatabase();

    const pdf1 = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fidelity Brokerage (****1234)',
      account_last4: '1234',
      owner: 'joint',
      tax_wrapper: 'taxable',
    });
    const pdf2 = await db.upsertAccount({
      institution: 'fidelity',
      account_label: 'Fidelity Duplicate',
      account_last4: '1234',
      owner: 'joint',
      tax_wrapper: 'taxable',
      disambiguator: '',
    });
    assert.equal(pdf1.id, pdf2.id);
    assert.equal(pdf1.disambiguator, '');
    assert.equal(pdf1.source_kind, 'document');
    assert.equal(pdf1.account_kind, 'asset');
    assert.equal(pdf1.include_in_net_worth, true);
    assert.equal(pdf1.currency, 'USD');

    // Two manual accounts at same institution with no last4 and distinct disambiguators
    const home1 = await db.upsertAccount({
      institution: 'Manual',
      account_label: 'Primary Home',
      account_last4: '',
      owner: 'joint',
      tax_wrapper: 'real_estate',
      account_kind: 'asset',
      account_subtype: 'real_estate',
      source_kind: 'manual',
      disambiguator: 'manual:home-1',
    });
    const home2 = await db.upsertAccount({
      institution: 'Manual',
      account_label: 'Vacation Condo',
      account_last4: '',
      owner: 'joint',
      tax_wrapper: 'real_estate',
      account_kind: 'asset',
      account_subtype: 'real_estate',
      source_kind: 'manual',
      disambiguator: 'manual:home-2',
    });
    assert.notEqual(home1.id, home2.id);

    const home1Dup = await db.upsertAccount({
      institution: 'manual',
      account_label: 'Primary Home Duplicate',
      account_last4: '',
      owner: 'joint',
      tax_wrapper: 'real_estate',
      disambiguator: 'manual:home-1',
    });
    assert.equal(home1Dup.id, home1.id);

    // Default liability inference for credit_card / loan_mortgage
    const card = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Sapphire',
      account_last4: '9999',
      owner: 'user',
      tax_wrapper: 'credit_card',
    });
    assert.equal(card.account_kind, 'liability');
    assert.equal(card.account_subtype, 'credit_card');

    // updateAccount updates new wealth fields
    const updated = await db.updateAccount(home1.id, {
      account_label: 'Primary Residence',
      account_kind: 'asset',
      account_subtype: 'real_estate',
      include_in_net_worth: false,
      currency: 'CAD',
      balance_source_priority: 'manual_only',
      holdings_source_priority: 'simplefin_first',
      transactions_source_priority: 'manual_only',
    });
    assert.ok(updated);
    assert.equal(updated.account_label, 'Primary Residence');
    assert.equal(updated.include_in_net_worth, false);
    assert.equal(updated.currency, 'CAD');
    assert.equal(updated.balance_source_priority, 'manual_only');
    assert.equal(updated.holdings_source_priority, 'simplefin_first');
    assert.equal(updated.transactions_source_priority, 'manual_only');
  });

  it('PostgresDatabase upsertAccount and updateAccount use parameterized queries including disambiguator', async () => {
    const queries: { sql: string; params: unknown[] | undefined }[] = [];
    const fakeAccount = {
      id: 7,
      institution: 'Vanguard',
      account_label: 'Brokerage',
      account_last4: '',
      owner: 'user',
      tax_wrapper: 'taxable',
      plan_number: '',
      disambiguator: 'simplefin:acc-1',
      source_kind: 'simplefin',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      include_in_net_worth: true,
      currency: 'USD',
      balance_source_priority: 'simplefin_first',
      holdings_source_priority: 'simplefin_first',
      transactions_source_priority: 'simplefin_first',
      assumptions_json: {},
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const client: PoolClientLike = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        if (
          sql.includes('SELECT *') &&
          sql.includes('FROM accounts') &&
          sql.includes('lower(institution)')
        ) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO accounts') || sql.includes('UPDATE accounts')) {
          return { rows: [fakeAccount], rowCount: 1 };
        }
        if (sql.includes('SELECT *') && sql.includes('FROM accounts WHERE id = $1')) {
          return { rows: [fakeAccount], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };

    const poolFactory: PoolFactory = () => ({
      async connect() {
        return client;
      },
      async query(sql: string, params?: unknown[]) {
        return client.query(sql, params);
      },
      async end() {},
    });

    const pgDb = new PostgresDatabase('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', {
      poolFactory,
    });

    await pgDb.upsertAccount({
      institution: 'Vanguard',
      account_label: 'Brokerage',
      owner: 'user',
      tax_wrapper: 'taxable',
      disambiguator: 'simplefin:acc-1',
      source_kind: 'simplefin',
      account_subtype: 'brokerage',
    });

    const lookupQuery = queries.find((q) => q.sql.includes('lower(institution)'));
    assert.ok(lookupQuery);
    assert.ok(lookupQuery.sql.includes('disambiguator = $5'));
    assert.equal(lookupQuery.params?.[4], 'simplefin:acc-1');

    const insertQuery = queries.find((q) => q.sql.includes('INSERT INTO accounts'));
    assert.ok(insertQuery);
    assert.ok(insertQuery.sql.includes('disambiguator'));
    assert.ok(insertQuery.sql.includes('balance_source_priority'));

    await pgDb.updateAccount(7, {
      include_in_net_worth: false,
      balance_source_priority: 'manual_only',
    });
    const updateQuery = queries.find((q) => q.sql.includes('UPDATE accounts'));
    assert.ok(updateQuery);
    assert.ok(updateQuery.sql.includes('include_in_net_worth ='));
    assert.ok(updateQuery.sql.includes('balance_source_priority ='));
    await pgDb.close();
  });
});

describe('Wealth Connections secret isolation & CRUD', () => {
  it('never returns encrypted_credentials from getWealthConnection or listWealthConnections, only from getWealthConnectionWithCredentials', async () => {
    const db = new FakeDatabase();
    const secretCipher = 'v1:aaaa:bbbb:cccc';
    const created = await db.createWealthConnection({
      provider: 'simplefin',
      label: 'Household SimpleFIN',
      default_owner: 'joint',
      encrypted_credentials: secretCipher,
    });
    assert.equal('encrypted_credentials' in created, false);

    const fetched = await db.getWealthConnection(created.id);
    assert.ok(fetched);
    assert.equal('encrypted_credentials' in fetched, false);

    const listed = await db.listWealthConnections();
    assert.equal(listed.length, 1);
    assert.equal('encrypted_credentials' in listed[0]!, false);

    const withCreds = await db.getWealthConnectionWithCredentials(created.id);
    assert.ok(withCreds);
    assert.equal(withCreds.encrypted_credentials, secretCipher);

    // Request count tracking resets when UTC date advances
    const inc1 = await db.incrementWealthConnectionRequestCount(created.id, '2026-12-28');
    assert.equal(inc1?.requests_today_count, 1);
    assert.equal(inc1?.requests_today_date, '2026-12-28');

    const inc2 = await db.incrementWealthConnectionRequestCount(created.id, '2026-12-28');
    assert.equal(inc2?.requests_today_count, 2);

    const inc3 = await db.incrementWealthConnectionRequestCount(created.id, '2026-12-29');
    assert.equal(inc3?.requests_today_count, 1);
    assert.equal(inc3?.requests_today_date, '2026-12-29');

    // Sync state update preserves absence of encrypted_credentials
    const updated = await db.updateWealthConnectionSyncState(created.id, {
      status: 'error',
      last_error: 'Temporary outage',
      last_synced_at: '2026-12-29T01:00:00.000Z',
    });
    assert.ok(updated);
    assert.equal(updated.status, 'error');
    assert.equal(updated.last_error, 'Temporary outage');
    assert.equal('encrypted_credentials' in updated, false);

    // Deleting connection removes its provider accounts while preserving canonical accounts & snapshots
    const acct = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Checking',
      account_last4: '1111',
      owner: 'joint',
      tax_wrapper: 'taxable',
      source_kind: 'simplefin',
    });
    await db.upsertWealthProviderAccount({
      connection_id: created.id,
      provider: 'simplefin',
      external_account_id: 'sf-chk-1',
      institution_name: 'Chase',
      account_name: 'Checking',
      account_number_last4: '1111',
      canonical_account_id: acct.id,
      sync_status: 'linked',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 500_000,
      source: 'simplefin',
    });

    assert.equal(await db.deleteWealthConnection(created.id), true);
    assert.equal(await db.getWealthConnection(created.id), null);
    assert.equal((await db.listWealthProviderAccounts({ connectionId: created.id })).length, 0);
    assert.ok(await db.getAccount(acct.id));
    assert.equal((await db.listWealthBalanceSnapshots({ accountIds: [acct.id] })).length, 1);
  });

  it('PostgresDatabase excludes encrypted_credentials from non-secret connection queries', async () => {
    const queries: { sql: string; params: unknown[] | undefined }[] = [];
    const safeRow = {
      id: 1,
      provider: 'snaptrade',
      label: 'Primary SnapTrade',
      default_owner: 'user',
      status: 'active',
      external_user_id: 'w2fu-user-1',
      last_synced_at: null,
      last_error: null,
      requests_today_count: 0,
      requests_today_date: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const client: PoolClientLike = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        if (sql.includes('encrypted_credentials') && sql.trimStart().startsWith('SELECT')) {
          return {
            rows: [{ ...safeRow, encrypted_credentials: 'v1:iv:tag:ct' }],
            rowCount: 1,
          };
        }
        return { rows: [safeRow], rowCount: 1 };
      },
      release() {},
    };

    const poolFactory: PoolFactory = () => ({
      async connect() {
        return client;
      },
      async query(sql: string, params?: unknown[]) {
        return client.query(sql, params);
      },
      async end() {},
    });

    const pgDb = new PostgresDatabase('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', {
      poolFactory,
    });

    const conn = await pgDb.getWealthConnection(1);
    assert.ok(conn);
    assert.equal('encrypted_credentials' in conn, false);

    const list = await pgDb.listWealthConnections({ provider: 'snaptrade' });
    assert.equal(list.length, 1);
    assert.equal('encrypted_credentials' in list[0]!, false);

    const secretConn = await pgDb.getWealthConnectionWithCredentials(1);
    assert.equal(secretConn?.encrypted_credentials, 'v1:iv:tag:ct');

    const safeQueries = queries.slice(0, 2);
    for (const q of safeQueries) {
      assert.ok(!q.sql.includes('encrypted_credentials'), `Safe query leaked column: ${q.sql}`);
      assert.ok(!q.sql.includes('SELECT *'), `Safe query must use explicit column list: ${q.sql}`);
    }
    assert.ok(queries[2]!.sql.includes('encrypted_credentials'));
    await pgDb.close();
  });

  it('updateWealthConnectionSyncState performs targeted atomic UPDATE without reading or rewriting omitted credentials or request counters', async () => {
    const queries: { sql: string; params: unknown[] | undefined }[] = [];
    const safeRow = {
      id: 42,
      provider: 'simplefin',
      label: 'SF',
      default_owner: 'joint',
      status: 'error',
      external_user_id: null,
      last_synced_at: '2026-12-29T04:00:00.000Z',
      last_error: 'timeout',
      requests_today_count: 7,
      requests_today_date: '2026-12-29',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const client: PoolClientLike = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        return { rows: [safeRow], rowCount: 1 };
      },
      release() {},
    };

    const poolFactory: PoolFactory = () => ({
      async connect() {
        return client;
      },
      async query(sql: string, params?: unknown[]) {
        return client.query(sql, params);
      },
      async end() {},
    });

    const pgDb = new PostgresDatabase('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', {
      poolFactory,
    });

    const updated = await pgDb.updateWealthConnectionSyncState(42, {
      status: 'error',
      last_error: 'timeout',
      last_synced_at: '2026-12-29T04:00:00.000Z',
    });
    assert.ok(updated);
    assert.equal('encrypted_credentials' in updated, false);

    assert.equal(queries.length, 1, 'Expected single atomic UPDATE with no prior SELECT');
    const updateQuery = queries[0]!;
    const setSection = updateQuery.sql.split(/RETURNING/i)[0] ?? updateQuery.sql;
    assert.match(setSection, /UPDATE wealth_connections/i);
    assert.ok(
      !updateQuery.sql.includes('encrypted_credentials'),
      `UPDATE must not touch or return encrypted_credentials: ${updateQuery.sql}`,
    );
    assert.ok(
      !setSection.includes('requests_today_count'),
      `UPDATE SET must not touch requests_today_count: ${setSection}`,
    );
    assert.ok(
      !setSection.includes('requests_today_date'),
      `UPDATE SET must not touch requests_today_date: ${setSection}`,
    );
    assert.deepEqual(updateQuery.params, ['error', '2026-12-29T04:00:00.000Z', 'timeout', 42]);

    // Clearing last_error updates only last_error and updated_at
    queries.length = 0;
    await pgDb.updateWealthConnectionSyncState(42, { last_error: null });
    assert.equal(queries.length, 1);
    assert.match(queries[0]!.sql, /SET\s+last_error = \$1,\s*updated_at = NOW\(\)/i);
    assert.deepEqual(queries[0]!.params, [null, 42]);

    // Empty patch issues safe SELECT without encrypted_credentials or UPDATE
    queries.length = 0;
    await pgDb.updateWealthConnectionSyncState(42, {});
    assert.equal(queries.length, 1);
    assert.match(queries[0]!.sql, /SELECT[\s\S]*FROM wealth_connections/i);
    assert.ok(!queries[0]!.sql.includes('encrypted_credentials'));
    await pgDb.close();
  });
});

describe('Wealth Provider Account upsert sync_status preservation', () => {
  it('FakeDatabase preserves existing sync_status when omitted and updates it when explicitly supplied', async () => {
    const db = new FakeDatabase();
    const conn = await db.createWealthConnection({
      provider: 'simplefin',
      label: 'SF',
      default_owner: 'joint',
      encrypted_credentials: 'v1:a:b:c',
    });
    const acct = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Checking',
      account_last4: '1111',
      owner: 'joint',
      tax_wrapper: 'taxable',
      source_kind: 'simplefin',
    });

    const initial = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'sf-1',
      institution_name: 'Chase',
      account_name: 'Checking',
      sync_status: 'ignored',
    });
    assert.equal(initial.sync_status, 'ignored');

    // Re-upsert with canonical_account_id and omitted sync_status must preserve 'ignored'
    const preserved = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'sf-1',
      institution_name: 'Chase',
      account_name: 'Checking Updated',
      canonical_account_id: acct.id,
    });
    assert.equal(preserved.sync_status, 'ignored');
    assert.equal(preserved.canonical_account_id, acct.id);

    // Explicit sync_status with omitted canonical_account_id still updates sync_status
    const explicit = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'sf-1',
      institution_name: 'Chase',
      account_name: 'Checking Updated',
      sync_status: 'pending_review',
    });
    assert.equal(explicit.sync_status, 'pending_review');
    assert.equal(explicit.canonical_account_id, acct.id);
  });

  it('PostgresDatabase binds null for omitted sync_status and preserves existing sync_status on conflict', async () => {
    const queries: { sql: string; params: unknown[] | undefined }[] = [];
    const fakePa = {
      id: 9,
      connection_id: 1,
      provider: 'simplefin',
      external_account_id: 'sf-1',
      institution_name: 'Chase',
      account_name: 'Checking',
      account_number_last4: '1111',
      account_type_raw: 'checking',
      currency: 'USD',
      canonical_account_id: 5,
      sync_status: 'ignored',
      raw_balance_cents: 1000,
      available_balance_cents: 1000,
      balance_as_of: null,
      last_synced_at: null,
      metadata_json: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const client: PoolClientLike = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        return { rows: [fakePa], rowCount: 1 };
      },
      release() {},
    };

    const poolFactory: PoolFactory = () => ({
      async connect() {
        return client;
      },
      async query(sql: string, params?: unknown[]) {
        return client.query(sql, params);
      },
      async end() {},
    });

    const pgDb = new PostgresDatabase('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', {
      poolFactory,
    });

    await pgDb.upsertWealthProviderAccount({
      connection_id: 1,
      provider: 'simplefin',
      external_account_id: 'sf-1',
      institution_name: 'Chase',
      account_name: 'Checking',
      canonical_account_id: 5,
    });

    assert.equal(queries.length, 1);
    const q1 = queries[0]!;
    assert.equal(q1.params?.[9], null, 'Omitted sync_status must be bound as null');
    assert.match(q1.sql, /COALESCE\(\$10::text,\s*'linked'\)/i);
    assert.match(
      q1.sql,
      /sync_status\s*=\s*COALESCE\(\$10::text,\s*wealth_provider_accounts\.sync_status\)/i,
    );

    queries.length = 0;
    await pgDb.upsertWealthProviderAccount({
      connection_id: 1,
      provider: 'simplefin',
      external_account_id: 'sf-1',
      institution_name: 'Chase',
      account_name: 'Checking',
      sync_status: 'ignored',
    });
    assert.equal(queries[0]!.params?.[9], 'ignored');
    await pgDb.close();
  });
});

describe('Transactional mergeCanonicalAccounts(B, A)', () => {
  it('repoints provider accounts, merges non-overlapping balance snapshots keeping A on collisions, resolves holding/tx conflicts in favor of A, repoints documents/line_items, and deactivates B', async () => {
    const db = new FakeDatabase();

    const acctA = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fidelity Individual',
      account_last4: '4321',
      owner: 'user',
      tax_wrapper: 'taxable',
      source_kind: 'snaptrade',
    });
    const acctB = await db.upsertAccount({
      institution: 'Fidelity Investments',
      account_label: 'Fidelity Synced Dup',
      account_last4: '',
      owner: 'user',
      tax_wrapper: 'taxable',
      source_kind: 'simplefin',
      disambiguator: 'simplefin:dup-b',
    });

    const conn = await db.createWealthConnection({
      provider: 'simplefin',
      label: 'SF',
      default_owner: 'user',
      encrypted_credentials: 'v1:x:y:z',
    });
    const paB = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'sf-b',
      canonical_account_id: acctB.id,
      sync_status: 'linked',
    });

    // Balance snapshots: Dec 26 only on B, Dec 27 on both (A must win), Dec 28 only on A
    await db.upsertWealthBalanceSnapshot({
      account_id: acctB.id,
      snapshot_date: '2026-12-26',
      balance_cents: 100_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acctB.id,
      snapshot_date: '2026-12-27',
      balance_cents: 99_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acctA.id,
      snapshot_date: '2026-12-27',
      balance_cents: 105_000,
      source: 'snaptrade',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acctA.id,
      snapshot_date: '2026-12-28',
      balance_cents: 106_000,
      source: 'snaptrade',
    });

    // Holdings: same (source, key) conflict favors A, unique key on B repoints to A
    await db.upsertWealthHolding({
      account_id: acctA.id,
      source: 'simplefin',
      external_holding_key: 'VTI',
      symbol: 'VTI',
      shares: '10',
      market_value_cents: 250_000,
    });
    await db.upsertWealthHolding({
      account_id: acctB.id,
      source: 'simplefin',
      external_holding_key: 'VTI',
      symbol: 'VTI',
      shares: '9',
      market_value_cents: 225_000,
    });
    await db.upsertWealthHolding({
      account_id: acctB.id,
      source: 'simplefin',
      external_holding_key: 'VXUS',
      symbol: 'VXUS',
      shares: '20',
      market_value_cents: 120_000,
    });

    // Holding snapshots: overlapping date+key keeps A, non-overlapping moves from B
    await db.upsertWealthHoldingSnapshot({
      account_id: acctA.id,
      snapshot_date: '2026-12-27',
      holding_key: 'VTI',
      symbol: 'VTI',
      shares: '10',
      market_value_cents: 250_000,
    });
    await db.upsertWealthHoldingSnapshot({
      account_id: acctB.id,
      snapshot_date: '2026-12-27',
      holding_key: 'VTI',
      symbol: 'VTI',
      shares: '9',
      market_value_cents: 225_000,
    });
    await db.upsertWealthHoldingSnapshot({
      account_id: acctB.id,
      snapshot_date: '2026-12-26',
      holding_key: 'VXUS',
      symbol: 'VXUS',
      shares: '20',
      market_value_cents: 120_000,
    });

    // Transactions: overlapping (provider, external_tx_id) keeps A, unique tx moves from B
    await db.upsertWealthTransactions([
      {
        account_id: acctA.id,
        provider: 'simplefin',
        external_tx_id: 'tx-1',
        posted_date: '2026-12-27',
        amount_cents: 1000,
        payee: 'A-payee',
      },
      {
        account_id: acctB.id,
        provider: 'simplefin',
        external_tx_id: 'tx-1',
        posted_date: '2026-12-27',
        amount_cents: 900,
        payee: 'B-payee',
      },
      {
        account_id: acctB.id,
        provider: 'simplefin',
        external_tx_id: 'tx-2',
        posted_date: '2026-12-26',
        amount_cents: 2500,
        payee: 'Dividend',
        tx_type: 'dividend',
      },
    ]);

    // Tax document & line item linked to B
    const doc = await db.upsertDocument({
      sha256: 'e'.repeat(64),
      original_filename: 'fid_1099.pdf',
      cache_filename: `${'e'.repeat(32)}.pdf`,
      size_bytes: 100,
      tax_year: 2026,
      source: 'ui_upload',
      account_id: acctB.id,
    });
    await db.replaceDocumentLineItems(doc.id, [
      {
        account_id: acctB.id,
        tax_year: 2026,
        category: 'ordinary_dividend',
        label: 'Div',
        amount_cents: 2500,
      },
    ]);

    await db.mergeCanonicalAccounts(acctB.id, acctA.id);

    // 1. Provider account repointed
    const movedPa = await db.getWealthProviderAccount(paB.id);
    assert.equal(movedPa?.canonical_account_id, acctA.id);

    // 2. Balance snapshots merged with A winning on Dec 27
    const snapsA = await db.listWealthBalanceSnapshots({ accountIds: [acctA.id] });
    assert.deepEqual(
      snapsA.map((s) => [s.snapshot_date, s.balance_cents]),
      [
        ['2026-12-26', 100_000],
        ['2026-12-27', 105_000],
        ['2026-12-28', 106_000],
      ],
    );

    // 3. Holdings, holding snapshots, and transactions repointed with A winning conflicts
    const holdingsA = await db.listWealthHoldings({ accountIds: [acctA.id] });
    assert.equal(holdingsA.length, 2);
    const vti = holdingsA.find((h) => h.external_holding_key === 'VTI');
    assert.equal(vti?.market_value_cents, 250_000);
    assert.ok(holdingsA.some((h) => h.external_holding_key === 'VXUS'));

    const hSnapsA = await db.listWealthHoldingSnapshots({ accountIds: [acctA.id] });
    assert.equal(hSnapsA.length, 2);
    assert.equal(hSnapsA.find((s) => s.holding_key === 'VTI')?.market_value_cents, 250_000);

    const txA = await db.listWealthTransactions({
      accountIds: [acctA.id],
      includeTransfers: true,
      includeTrades: true,
    });
    assert.equal(txA.totalCount, 2);
    assert.equal(txA.transactions.find((t) => t.external_tx_id === 'tx-1')?.payee, 'A-payee');
    assert.ok(txA.transactions.some((t) => t.external_tx_id === 'tx-2'));

    // 4. Documents and line items repointed
    const movedDoc = await db.getDocument(doc.id);
    assert.equal(movedDoc?.account_id, acctA.id);
    const movedItems = await db.listLineItems({ documentId: doc.id });
    assert.equal(movedItems[0]?.account_id, acctA.id);

    // 5. Source account B deactivated & excluded from net worth
    const deactivatedB = await db.getAccount(acctB.id);
    assert.equal(deactivatedB?.is_active, false);
    assert.equal(deactivatedB?.include_in_net_worth, false);

    // Guard against self-merge
    await assert.rejects(() => db.mergeCanonicalAccounts(acctA.id, acctA.id), /same/i);
  });

  it('PostgresDatabase executes mergeCanonicalAccounts inside a single transaction and rolls back on error', async () => {
    const queries: { sql: string; params: unknown[] | undefined }[] = [];
    let shouldFail = false;

    const client: PoolClientLike = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        if (shouldFail && sql.includes('UPDATE documents')) {
          throw new Error('forced failure');
        }
        if (sql.includes('SELECT id FROM accounts')) {
          return { rows: [{ id: 10 }, { id: 20 }], rowCount: 2 };
        }
        return { rows: [], rowCount: 1 };
      },
      release() {},
    };

    const poolFactory: PoolFactory = () => ({
      async connect() {
        return client;
      },
      async query(sql: string, params?: unknown[]) {
        return client.query(sql, params);
      },
      async end() {},
    });

    const pgDb = new PostgresDatabase('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', {
      poolFactory,
    });

    await pgDb.mergeCanonicalAccounts(20, 10);
    assert.equal(queries[0]!.sql, 'BEGIN');
    assert.equal(queries.at(-1)!.sql, 'COMMIT');
    assert.ok(queries.some((q) => q.sql.includes('UPDATE wealth_provider_accounts')));
    assert.ok(queries.some((q) => q.sql.includes('INSERT INTO wealth_balance_snapshots')));
    assert.ok(queries.some((q) => q.sql.includes('UPDATE wealth_holdings')));
    assert.ok(queries.some((q) => q.sql.includes('UPDATE wealth_holding_snapshots')));
    assert.ok(queries.some((q) => q.sql.includes('UPDATE wealth_transactions')));
    assert.ok(queries.some((q) => q.sql.includes('UPDATE documents')));
    assert.ok(queries.some((q) => q.sql.includes('UPDATE line_items')));
    assert.ok(
      queries.some(
        (q) =>
          q.sql.includes('UPDATE accounts') &&
          q.sql.includes('is_active = FALSE') &&
          q.sql.includes('include_in_net_worth = FALSE'),
      ),
    );

    queries.length = 0;
    shouldFail = true;
    await assert.rejects(() => pgDb.mergeCanonicalAccounts(20, 10), /forced failure/);
    assert.equal(queries[0]!.sql, 'BEGIN');
    assert.equal(queries.at(-1)!.sql, 'ROLLBACK');
    await pgDb.close();
  });
});

describe('Snapshots, Holdings, Transactions & Sync Runs', () => {
  it('supports batch balance snapshots, holding sync pruning, manual-only delete, user-edited tx preservation, and sync runs', async () => {
    const db = new FakeDatabase();
    const acct = await db.upsertAccount({
      institution: 'Schwab',
      account_label: 'Brokerage',
      account_last4: '5555',
      owner: 'spouse',
      tax_wrapper: 'taxable',
      source_kind: 'snaptrade',
    });

    // Balance snapshots batch upsert + date filtering
    await db.batchUpsertWealthBalanceSnapshots([
      {
        account_id: acct.id,
        snapshot_date: '2026-12-01',
        balance_cents: 100_000,
        source: 'snaptrade',
      },
      {
        account_id: acct.id,
        snapshot_date: '2026-12-15',
        balance_cents: 110_000,
        source: 'snaptrade',
      },
      {
        account_id: acct.id,
        snapshot_date: '2026-12-28',
        balance_cents: 120_000,
        source: 'manual',
      },
    ]);
    const midSnaps = await db.listWealthBalanceSnapshots({
      accountIds: [acct.id],
      fromDate: '2026-12-10',
      toDate: '2026-12-20',
    });
    assert.equal(midSnaps.length, 1);
    assert.equal(midSnaps[0]!.balance_cents, 110_000);

    // Holdings upsert + cost_basis_mode preserved on re-sync + pruning + manual-only delete
    const synced1 = await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'snaptrade',
      external_holding_key: 'AAPL',
      symbol: 'AAPL',
      shares: '5',
      market_value_cents: 100_000,
      raw_cost_basis_cents: 80_000,
      cost_basis_total_cents: 80_000,
      cost_basis_mode: 'auto',
    });
    await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'snaptrade',
      external_holding_key: 'MSFT',
      symbol: 'MSFT',
      shares: '2',
      market_value_cents: 90_000,
    });
    const manual = await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'manual',
      external_holding_key: 'manual:art-1',
      symbol: '',
      security_name: 'Private Equity',
      asset_type: 'alternative',
      shares: '1',
      market_value_cents: 50_000,
    });

    await db.updateWealthHolding(synced1.id, {
      cost_basis_mode: 'manual',
      cost_basis_total_cents: 75_000,
      cost_basis_needs_review: false,
    });
    const resynced = await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'snaptrade',
      external_holding_key: 'AAPL',
      symbol: 'AAPL',
      shares: '6',
      market_value_cents: 120_000,
      raw_cost_basis_cents: 96_000,
      cost_basis_total_cents: 96_000,
      cost_basis_mode: 'auto',
    });
    assert.equal(resynced.cost_basis_mode, 'manual');
    assert.equal(resynced.cost_basis_total_cents, 75_000);
    assert.equal(resynced.market_value_cents, 120_000);

    // Explicit 'total' and 'per_share' modes preserve mode while accepting recalculated basis on re-sync
    const totalHolding = await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'simplefin',
      external_holding_key: 'VTI',
      symbol: 'VTI',
      shares: '10',
      market_value_cents: 250_000,
      raw_cost_basis_cents: 200_000,
      cost_basis_total_cents: 200_000,
      cost_basis_per_share_cents: 20_000,
      cost_basis_mode: 'total',
      cost_basis_needs_review: false,
    });
    const totalResynced = await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'simplefin',
      external_holding_key: 'VTI',
      symbol: 'VTI',
      shares: '12',
      market_value_cents: 300_000,
      raw_cost_basis_cents: 240_000,
      cost_basis_total_cents: 240_000,
      cost_basis_per_share_cents: 20_000,
      cost_basis_mode: 'auto',
      cost_basis_needs_review: false,
    });
    assert.equal(totalResynced.id, totalHolding.id);
    assert.equal(totalResynced.cost_basis_mode, 'total');
    assert.equal(totalResynced.cost_basis_total_cents, 240_000);
    assert.equal(totalResynced.cost_basis_per_share_cents, 20_000);

    const perShareHolding = await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'simplefin',
      external_holding_key: 'VXUS',
      symbol: 'VXUS',
      shares: '10',
      market_value_cents: 60_000,
      raw_cost_basis_cents: 5_000,
      cost_basis_total_cents: 50_000,
      cost_basis_per_share_cents: 5_000,
      cost_basis_mode: 'per_share',
      cost_basis_needs_review: false,
    });
    const perShareResynced = await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'simplefin',
      external_holding_key: 'VXUS',
      symbol: 'VXUS',
      shares: '10',
      market_value_cents: 65_000,
      raw_cost_basis_cents: 5_500,
      cost_basis_total_cents: 55_000,
      cost_basis_per_share_cents: 5_500,
      cost_basis_mode: 'auto',
      cost_basis_needs_review: false,
    });
    assert.equal(perShareResynced.id, perShareHolding.id);
    assert.equal(perShareResynced.cost_basis_mode, 'per_share');
    assert.equal(perShareResynced.cost_basis_total_cents, 55_000);
    assert.equal(perShareResynced.cost_basis_per_share_cents, 5_500);

    // Confirm Postgres SQL in WealthRepository freezes only cost_basis_mode = 'manual'
    const capturedSql: string[] = [];
    const mockClient: PoolClientLike = {
      async query(sql: string) {
        capturedSql.push(sql);
        return { rows: [{ id: 1, account_id: acct.id, source: 'simplefin' }], rowCount: 1 };
      },
      release() {},
    };
    const poolFactory: PoolFactory = () => ({
      query: (sql: string) => mockClient.query(sql),
      connect: async () => mockClient,
      end: async () => {},
    });
    const pgDb = new PostgresDatabase('postgres://unused', { poolFactory });
    await pgDb.open({ wait: false });
    try {
      await pgDb.upsertWealthHolding({
        account_id: acct.id,
        source: 'simplefin',
        external_holding_key: 'VTI',
        shares: '10',
        market_value_cents: 250_000,
        cost_basis_total_cents: 200_000,
        cost_basis_per_share_cents: 20_000,
        cost_basis_mode: 'total',
      });
    } finally {
      await pgDb.close();
    }
    const upsertSql = capturedSql.find((sql) => sql.includes('INSERT INTO wealth_holdings')) ?? '';
    assert.ok(upsertSql.length > 0, 'Expected INSERT INTO wealth_holdings SQL query');
    assert.match(
      upsertSql,
      /WHEN\s+wealth_holdings\.cost_basis_mode\s*=\s*'manual'\s+THEN\s+wealth_holdings\.cost_basis_total_cents/i,
    );
    assert.match(
      upsertSql,
      /WHEN\s+wealth_holdings\.cost_basis_mode\s*=\s*'manual'\s+THEN\s+wealth_holdings\.cost_basis_per_share_cents/i,
    );
    assert.match(
      upsertSql,
      /WHEN\s+wealth_holdings\.cost_basis_mode\s*=\s*'manual'\s+THEN\s+wealth_holdings\.cost_basis_needs_review/i,
    );
    assert.doesNotMatch(upsertSql, /wealth_holdings\.cost_basis_mode\s*<>\s*'auto'/i);

    const pruned = await db.deleteMissingProviderHoldings(acct.id, 'snaptrade', ['AAPL']);
    assert.equal(pruned, 1);

    // Manual delete rejects synced holdings
    assert.equal(await db.deleteManualWealthHolding(synced1.id), false);
    assert.ok(await db.getWealthHolding(synced1.id));
    assert.equal(await db.deleteManualWealthHolding(manual.id), true);
    assert.equal(await db.getWealthHolding(manual.id), null);

    // Transactions: user edits preserved across re-sync; filters for search/transfers/trades/pagination
    const [tx1] = await db.upsertWealthTransactions([
      {
        account_id: acct.id,
        provider: 'snaptrade',
        external_tx_id: 't1',
        posted_date: '2026-12-20',
        amount_cents: -50_000,
        payee: 'Whole Foods',
        description: 'Groceries',
        tx_type: 'expense',
      },
      {
        account_id: acct.id,
        provider: 'snaptrade',
        external_tx_id: 't2',
        posted_date: '2026-12-21',
        amount_cents: -100_000,
        payee: 'Buy VTI',
        tx_type: 'trade',
      },
      {
        account_id: acct.id,
        provider: 'snaptrade',
        external_tx_id: 't3',
        posted_date: '2026-12-22',
        amount_cents: 100_000,
        payee: 'Bank Transfer',
        tx_type: 'transfer',
        is_transfer: true,
      },
    ]);
    await db.updateWealthTransaction(tx1!.id, {
      is_transfer: true,
      tag: 'Reimbursed',
      tx_type: 'transfer',
    });
    const [tx1AfterResync] = await db.upsertWealthTransactions([
      {
        account_id: acct.id,
        provider: 'snaptrade',
        external_tx_id: 't1',
        posted_date: '2026-12-20',
        amount_cents: -50_000,
        payee: 'Whole Foods Market',
        description: 'Groceries',
        tx_type: 'expense',
        is_transfer: false,
      },
    ]);
    assert.equal(tx1AfterResync?.user_edited, true);
    assert.equal(tx1AfterResync?.is_transfer, true);
    assert.equal(tx1AfterResync?.tag, 'Reimbursed');
    assert.equal(tx1AfterResync?.tx_type, 'transfer');
    assert.equal(tx1AfterResync?.payee, 'Whole Foods Market');

    const excludedRes = await db.listWealthTransactions({
      accountIds: [acct.id],
      includeTransfers: false,
      includeTrades: false,
    });
    assert.equal(excludedRes.totalCount, 0);

    const searchRes = await db.listWealthTransactions({
      accountIds: [acct.id],
      q: 'whole foods',
      includeTransfers: true,
      includeTrades: true,
      limit: 1,
      offset: 0,
    });
    assert.equal(searchRes.totalCount, 1);
    assert.equal(searchRes.transactions.length, 1);

    // Sync runs lifecycle
    const run = await db.createWealthSyncRun({
      connection_id: null,
      provider: 'all',
      trigger: 'manual',
    });
    assert.equal(run.status, 'running');
    const finished = await db.finishWealthSyncRun(run.id, {
      status: 'partial',
      stats_json: { accounts: 2 },
      error_message: 'One warning',
    });
    assert.equal(finished?.status, 'partial');
    assert.ok(finished?.finished_at);
    const runs = await db.listWealthSyncRuns({ limit: 5 });
    assert.equal(runs.length, 1);
  });
});
