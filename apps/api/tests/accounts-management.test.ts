import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  AccountsListResponse,
  ArchiveAccountResponse,
  NextcloudClientPort,
  RemotePdfEntry,
  RestoreAccountResponse,
} from '@w2fu/shared';
import { loadConfig } from '../src/config.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import { SyncService } from '../src/sync-service.js';
import type { SimpleFinFetchResult } from '../src/wealth/simplefin-client.js';
import { WealthAnalyticsService } from '../src/wealth/wealth-analytics-service.js';
import { WealthSyncService, type SimpleFinClientLike } from '../src/wealth/wealth-sync-service.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { TestClient } from './helpers/test-server.js';

class DummyNc implements NextcloudClientPort {
  readonly username = 'u';

  readonly taxPath = '/Taxes';

  async testConnection() {
    return { reachable: true, status: 'ok', http_status: 207, tax_path: this.taxPath };
  }

  async listPdfs(): Promise<RemotePdfEntry[]> {
    return [];
  }

  async downloadPdf(): Promise<Buffer> {
    return Buffer.alloc(0);
  }

  async uploadPdf(): Promise<RemotePdfEntry> {
    throw new Error('not implemented');
  }

  async movePdf(): Promise<RemotePdfEntry> {
    throw new Error('not implemented');
  }
}

async function createApiHarness() {
  const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-acct-mgmt-'));
  const staticRoot = path.join(dir, 'static');
  const cacheDir = path.join(dir, 'cache');
  mkdirSync(staticRoot, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    path.join(staticRoot, 'index.html'),
    '<html><script nonce="{{CSP_NONCE}}"></script></html>',
  );

  const db = new FakeDatabase();
  const adminPassword = 'StrongPassword123!';
  await db.ensureAdminUser('admin', await hashPassword(adminPassword));

  const config = loadConfig({
    DATABASE_HOST: 'localhost',
    DATABASE_USER: 'app',
    DATABASE_NAME: 'tax_estimator',
    DATABASE_PASSWORD: 'test-db-password',
    NEXTCLOUD_URL: 'https://nc.example.com',
    NEXTCLOUD_USERNAME: 'u',
    NEXTCLOUD_APP_PASSWORD: 'p',
    ALLOW_INSECURE_TEST_COOKIES: '1',
    CACHE_DIR: cacheDir,
    APP_ORIGIN: 'http://127.0.0.1:8080',
    STOCK_PRICE_ENABLED: 'false',
    WEALTH_ENCRYPTION_KEY: TEST_KEY_HEX,
  });

  const cache = new SafePdfCache(cacheDir);
  const ncClient = new DummyNc();
  const syncService = new SyncService(db, ncClient, cache);
  const instance = createApp({
    config,
    db,
    nextcloudClient: ncClient,
    pdfCache: cache,
    syncService,
    staticDir: staticRoot,
    startBackgroundSync: false,
  });
  const client = await TestClient.create(instance.app);
  const login = async () => {
    const res = await client.post('/api/auth/login', {
      json: { username: 'admin', password: adminPassword },
    });
    assert.equal(res.status, 200);
    const body = await res.json<{ csrf_token: string }>();
    return body.csrf_token;
  };
  const cleanup = async () => {
    await client.close();
    await instance.shutdown();
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, client, login, cleanup };
}

const TEST_KEY_HEX = randomBytes(32).toString('hex');

class StubSimpleFinClient implements SimpleFinClientLike {
  claimResult = 'https://u:p@bridge.simplefin.org/simplefin';

  fetchResult: SimpleFinFetchResult = { errors: [], accounts: [] };

  async claimSetupToken(): Promise<string> {
    return this.claimResult;
  }

  async fetchAccounts(): Promise<SimpleFinFetchResult> {
    return this.fetchResult;
  }
}

describe('Accounts Management — Soft Remove, Restore & Sync Protection', () => {
  it('archives an account, ignores linked provider feeds, preserves history, and restores seamlessly', async () => {
    const db = new FakeDatabase();
    const conn = await db.createWealthConnection({
      provider: 'simplefin',
      label: 'Household Bridge',
      default_owner: 'joint',
      encrypted_credentials: 'v1:enc',
    });
    const acct = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Total Checking',
      account_last4: '3310',
      owner: 'joint',
      tax_wrapper: 'taxable',
      source_kind: 'simplefin',
      include_in_net_worth: true,
      balance_source_priority: 'simplefin_first',
      holdings_source_priority: 'simplefin_first',
      transactions_source_priority: 'simplefin_first',
    });
    const pa = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'sf-chk-1',
      institution_name: 'Chase',
      account_name: 'Total Checking',
      account_number_last4: '3310',
      canonical_account_id: acct.id,
      sync_status: 'linked',
      raw_balance_cents: 250_000,
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 250_000,
      source: 'simplefin',
    });

    const archived = await db.archiveAccount(acct.id);
    assert.ok(archived);
    assert.equal(archived.account.is_active, false);
    assert.equal(archived.account.include_in_net_worth, true);
    assert.equal(archived.account.assumptions_json.archived_reason, 'user');
    assert.ok(typeof archived.account.assumptions_json.archived_at === 'string');
    assert.deepEqual(archived.ignored_provider_account_ids, [pa.id]);

    // Provider feed is now ignored with archived_from_account_id marker
    const paAfterArchive = await db.getWealthProviderAccount(pa.id);
    assert.equal(paAfterArchive?.sync_status, 'ignored');
    assert.equal(paAfterArchive?.canonical_account_id, null);
    assert.equal(paAfterArchive?.metadata_json.archived_from_account_id, acct.id);

    // Default active list hides archived; includeArchived includes it
    const activeOnly = await db.listAccounts({ activeOnly: true });
    assert.equal(activeOnly.length, 0);
    const withArchived = await db.listAccounts({ activeOnly: true, includeArchived: true });
    assert.equal(withArchived.length, 1);
    assert.equal(withArchived[0]!.id, acct.id);

    // Snapshots are preserved
    const snaps = await db.listWealthBalanceSnapshots({ accountIds: [acct.id] });
    assert.equal(snaps.length, 1);

    // Restore brings back account AND re-links the ignored feed
    const restored = await db.restoreAccount(acct.id);
    assert.ok(restored);
    assert.equal(restored.account.is_active, true);
    assert.equal(restored.account.assumptions_json.archived_reason, undefined);
    assert.equal(restored.account.assumptions_json.archived_at, undefined);
    assert.deepEqual(restored.relinked_provider_account_ids, [pa.id]);

    const paAfterRestore = await db.getWealthProviderAccount(pa.id);
    assert.equal(paAfterRestore?.sync_status, 'linked');
    assert.equal(paAfterRestore?.canonical_account_id, acct.id);
    assert.equal(paAfterRestore?.metadata_json.archived_from_account_id, undefined);
  });

  it('excludes merged duplicate stubs from includeArchived and rejects restoring them', async () => {
    const db = new FakeDatabase();
    const keep = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Brokerage Keep',
      account_last4: '4821',
      owner: 'joint',
      tax_wrapper: 'taxable',
    });
    const dup = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Brokerage Dup',
      account_last4: '4821',
      owner: 'joint',
      tax_wrapper: 'taxable',
      disambiguator: 'simplefin:dup-1',
    });

    await db.mergeCanonicalAccounts(dup.id, keep.id);

    const refreshedDup = await db.getAccount(dup.id);
    assert.equal(refreshedDup?.is_active, false);
    assert.equal(refreshedDup?.assumptions_json.merged_into_account_id, keep.id);

    const withArchived = await db.listAccounts({ activeOnly: true, includeArchived: true });
    assert.deepEqual(
      withArchived.map((a) => a.id),
      [keep.id],
    );

    await assert.rejects(() => db.restoreAccount(dup.id), /merged|cannot be restored/i);
  });

  it('auto-ignores a reconnected provider feed matching a soft-removed account instead of creating a zombie duplicate', async () => {
    const db = new FakeDatabase();
    const sfClient = new StubSimpleFinClient();
    const syncSvc = new WealthSyncService({
      db,
      encryptionKey: TEST_KEY_HEX,
      simpleFinClient: sfClient,
    });

    sfClient.fetchResult = {
      errors: [],
      accounts: [
        {
          id: 'sf-acct-1',
          name: 'Chase Checking',
          currency: 'USD',
          balanceCents: 150_000,
          availableBalanceCents: 150_000,
          balanceDateUnix: 1766900000,
          accountNumberLast4: '3310',
          accountTypeRaw: 'checking',
          org: {
            id: 'chase',
            name: 'Chase',
            domain: 'chase.com',
            url: 'https://chase.com',
            sfinUrl: 'https://bridge.simplefin.org/simplefin',
          },
          holdings: [],
          transactions: [],
          extra: {},
        },
      ],
    };

    const claimed = await syncSvc.claimSimplefinToken({
      label: 'Bridge 1',
      defaultOwner: 'joint',
      setupToken: 'aHR0cHM6Ly9icmlkZ2Uuc2ltcGxlZmluLm9yZy9jbGFpbS8x',
    });

    const accountsBefore = await db.listAccounts({ activeOnly: true });
    assert.equal(accountsBefore.length, 1);
    const archivedId = accountsBefore[0]!.id;

    // Soft-remove the account
    await db.archiveAccount(archivedId);

    // A subsequent sync while still connected must preserve archived_from_account_id
    await syncSvc.syncConnection(claimed.connection.id, 'scheduled');
    const feedAfterSync = (await db.listWealthProviderAccounts())[0];
    assert.equal(feedAfterSync?.sync_status, 'ignored');
    assert.equal(feedAfterSync?.metadata_json.archived_from_account_id, archivedId);

    // Disconnect connection (cascades wealth_provider_accounts) and reconnect
    await syncSvc.deleteConnection(claimed.connection.id);
    const reconnected = await syncSvc.claimSimplefinToken({
      label: 'Bridge 2',
      defaultOwner: 'joint',
      setupToken: 'aHR0cHM6Ly9icmlkZ2Uuc2ltcGxlZmluLm9yZy9jbGFpbS8y',
    });

    // Syncing again after reconnect must STILL preserve archived_from_account_id
    await syncSvc.syncConnection(reconnected.connection.id, 'scheduled');

    // No zombie active account should exist
    const accountsAfter = await db.listAccounts({ activeOnly: true });
    assert.equal(accountsAfter.length, 0);

    // Provider feed should be auto-ignored and linked via archived_from_account_id
    const allFeeds = await db.listWealthProviderAccounts();
    assert.equal(allFeeds.length, 1);
    assert.equal(allFeeds[0]!.sync_status, 'ignored');
    assert.equal(allFeeds[0]!.canonical_account_id, null);
    assert.equal(allFeeds[0]!.metadata_json.archived_from_account_id, archivedId);

    // Restoring the archived account re-links the newly reconnected feed
    const restored = await db.restoreAccount(archivedId);
    assert.deepEqual(restored?.relinked_provider_account_ids, [allFeeds[0]!.id]);
  });

  it('mints a unique disambiguator on create_new when default disambiguator belongs to an inactive stub', async () => {
    const db = new FakeDatabase();
    const syncSvc = new WealthSyncService({ db, encryptionKey: TEST_KEY_HEX });
    const conn = await db.createWealthConnection({
      provider: 'simplefin',
      label: 'Bridge',
      default_owner: 'joint',
      encrypted_credentials: 'v1:enc',
    });
    const mergedStub = await db.upsertAccount({
      institution: 'Ally Bank',
      account_label: 'Old Stub',
      account_last4: '5555',
      owner: 'joint',
      tax_wrapper: 'taxable',
      disambiguator: 'simplefin:ext-5555',
      is_active: false,
      assumptions_json: { merged_into_account_id: 999 },
    });
    const pa = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'ext-5555',
      institution_name: 'Ally Bank',
      account_name: 'Online Savings',
      account_number_last4: '5555',
      canonical_account_id: null,
      sync_status: 'ignored',
      raw_balance_cents: 500_000,
    });

    const res = await syncSvc.linkProviderAccount(pa.id, { action: 'create_new' });
    assert.ok(res.canonicalAccount);
    assert.notEqual(res.canonicalAccount.id, mergedStub.id);
    assert.equal(res.canonicalAccount.is_active, true);
    assert.equal(res.providerAccount.canonical_account_id, res.canonicalAccount.id);
  });

  it('promotes manual_only without wealth data to the linked provider on link_existing', async () => {
    const db = new FakeDatabase();
    const syncSvc = new WealthSyncService({ db, encryptionKey: TEST_KEY_HEX });
    const conn = await db.createWealthConnection({
      provider: 'simplefin',
      label: 'Bridge',
      default_owner: 'joint',
      encrypted_credentials: 'v1:enc',
    });
    const emptyManual = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Pre-registered Savings',
      account_last4: '9988',
      owner: 'joint',
      tax_wrapper: 'taxable',
      source_kind: 'manual',
      balance_source_priority: 'manual_only',
      holdings_source_priority: 'manual_only',
      transactions_source_priority: 'manual_only',
    });
    const pa = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'sf-9988',
      institution_name: 'Chase',
      account_name: 'Savings',
      account_number_last4: '9988',
      canonical_account_id: null,
      sync_status: 'pending_review',
      raw_balance_cents: 120_000,
    });

    const res = await syncSvc.linkProviderAccount(pa.id, {
      action: 'link_existing',
      canonicalAccountId: emptyManual.id,
    });
    assert.equal(res.canonicalAccount?.balance_source_priority, 'simplefin_first');
    assert.equal(res.canonicalAccount?.holdings_source_priority, 'simplefin_first');
    assert.equal(res.canonicalAccount?.transactions_source_priority, 'simplefin_first');
  });

  it('populates single primary_source on WealthAnalyticsService.getOverview items and excludes disabled connections', async () => {
    const db = new FakeDatabase();
    const activeConn = await db.createWealthConnection({
      provider: 'simplefin',
      label: 'Active Bridge',
      default_owner: 'joint',
      status: 'active',
      encrypted_credentials: 'v1:enc',
    });
    const disabledConn = await db.createWealthConnection({
      provider: 'snaptrade',
      label: 'Disabled SnapTrade',
      default_owner: 'joint',
      status: 'disabled',
      encrypted_credentials: 'v1:enc',
    });
    const acct = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Brokerage',
      account_last4: '4821',
      owner: 'joint',
      tax_wrapper: 'taxable',
      source_kind: 'snaptrade',
      balance_source_priority: 'snaptrade_first',
      holdings_source_priority: 'snaptrade_first',
      transactions_source_priority: 'snaptrade_first',
    });
    await db.upsertWealthProviderAccount({
      connection_id: disabledConn.id,
      provider: 'snaptrade',
      external_account_id: 'st-1',
      canonical_account_id: acct.id,
      sync_status: 'linked',
      raw_balance_cents: 1_000_000,
    });
    await db.upsertWealthProviderAccount({
      connection_id: activeConn.id,
      provider: 'simplefin',
      external_account_id: 'sf-1',
      canonical_account_id: acct.id,
      sync_status: 'linked',
      raw_balance_cents: 1_000_000,
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 1_000_000,
      source: 'simplefin',
    });

    const analytics = new WealthAnalyticsService({ db });
    const overview = await analytics.getOverview({ asOfDate: '2026-12-28' });
    assert.equal(overview.accounts.length, 1);
    // Disabled SnapTrade connection must not win; active SimpleFIN wins
    assert.equal(overview.accounts[0]!.primary_source, 'simplefin');
  });
});

describe('Accounts Management HTTP API', () => {
  it('supports unified create, collision 409s, merged-stub bypass, update with lockstep source switch, archive, and restore', async () => {
    const h = await createApiHarness();
    try {
      // Unauthenticated archive rejected
      assert.equal((await h.client.post('/api/accounts/1/archive', { json: {} })).status, 401);
      // Unsupported DELETE rejected with 405
      const csrf = await h.login();
      assert.equal((await h.client.request('DELETE', '/api/accounts/1')).status, 405);
      // Missing CSRF rejected with 403
      assert.equal((await h.client.post('/api/accounts/1/archive', { json: {} })).status, 403);

      // Unified create WITH starting balance -> liability normalized negative + manual_only
      const mortRes = await h.client.post('/api/accounts', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Chase Mortgage',
          account_label: 'Home Mortgage',
          account_last4: '6104',
          owner: 'joint',
          tax_wrapper: 'loan_mortgage',
          account_kind: 'liability',
          account_subtype: 'mortgage',
          include_in_net_worth: true,
          initial_balance_cents: 50_000_000,
          balance_date: '2026-12-28',
        },
      });
      assert.equal(mortRes.status, 200);
      const mortBody = await mortRes.json<{
        account: { id: number; balance_source_priority: string; source_kind: string };
        snapshot: { balance_cents: number } | null;
      }>();
      assert.equal(mortBody.account.source_kind, 'manual');
      assert.equal(mortBody.account.balance_source_priority, 'manual_only');
      assert.equal(mortBody.snapshot?.balance_cents, -50_000_000);

      // Duplicate active account with same institution + last4 + owner -> 409
      const dupActiveRes = await h.client.post('/api/accounts', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Chase Mortgage',
          account_label: 'Duplicate Mortgage',
          account_last4: '6104',
          owner: 'joint',
          tax_wrapper: 'loan_mortgage',
          account_kind: 'liability',
        },
      });
      assert.equal(dupActiveRes.status, 409);

      // Unified create WITHOUT starting balance -> defaults to snaptrade_first (shows Manual until linked)
      const preRegRes = await h.client.post('/api/accounts', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Fidelity',
          account_label: 'Health Savings',
          account_last4: '9012',
          owner: 'user',
          tax_wrapper: 'hsa',
          account_kind: 'asset',
          account_subtype: 'hsa',
          include_in_net_worth: true,
        },
      });
      assert.equal(preRegRes.status, 200);
      const preRegBody = await preRegRes.json<{
        account: { id: number; balance_source_priority: string };
      }>();
      assert.equal(preRegBody.account.balance_source_priority, 'snaptrade_first');

      // Attach both SnapTrade and SimpleFIN feeds to preReg account and verify unified update + lockstep switch
      const sfConn = await h.db.createWealthConnection({
        provider: 'simplefin',
        label: 'SF',
        default_owner: 'joint',
        encrypted_credentials: 'v1:enc',
      });
      const stConn = await h.db.createWealthConnection({
        provider: 'snaptrade',
        label: 'ST',
        default_owner: 'joint',
        encrypted_credentials: 'v1:enc',
      });
      await h.db.upsertWealthProviderAccount({
        connection_id: stConn.id,
        provider: 'snaptrade',
        external_account_id: 'st-hsa',
        institution_name: 'Fidelity',
        account_name: 'Fidelity HSA',
        account_number_last4: '9012',
        canonical_account_id: preRegBody.account.id,
        sync_status: 'linked',
        raw_balance_cents: 3_800_000,
        balance_as_of: '2026-12-28T12:00:00Z',
      });
      const sfFeed = await h.db.upsertWealthProviderAccount({
        connection_id: sfConn.id,
        provider: 'simplefin',
        external_account_id: 'sf-hsa',
        institution_name: 'Fidelity',
        account_name: 'Fidelity HSA SF',
        account_number_last4: '9012',
        canonical_account_id: preRegBody.account.id,
        sync_status: 'linked',
        raw_balance_cents: 3_850_000,
        balance_as_of: '2026-12-28T12:00:00Z',
      });

      const updRes = await h.client.post(`/api/accounts/${preRegBody.account.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          account_label: 'Fidelity HSA Updated',
          owner: 'spouse',
          tax_wrapper: 'hsa',
          plan_number: 'HSA-01',
          account_kind: 'asset',
          account_subtype: 'hsa',
          include_in_net_worth: false,
          primary_source_priority: 'simplefin_first',
          assumptions_json: { notes: 'CA taxable dividends' },
        },
      });
      assert.equal(updRes.status, 200);
      const updBody = await updRes.json<{
        account: {
          account_label: string;
          owner: string;
          plan_number: string;
          include_in_net_worth: boolean;
          balance_source_priority: string;
          holdings_source_priority: string;
          transactions_source_priority: string;
        };
      }>();
      assert.equal(updBody.account.account_label, 'Fidelity HSA Updated');
      assert.equal(updBody.account.owner, 'spouse');
      assert.equal(updBody.account.plan_number, 'HSA-01');
      assert.equal(updBody.account.include_in_net_worth, false);
      assert.equal(updBody.account.balance_source_priority, 'simplefin_first');
      assert.equal(updBody.account.holdings_source_priority, 'simplefin_first');
      assert.equal(updBody.account.transactions_source_priority, 'simplefin_first');

      // owner_user_edited preserved on linked feed + snapshot refreshed from simplefin immediately
      const sfFeedAfter = await h.db.getWealthProviderAccount(sfFeed.id);
      assert.equal(sfFeedAfter?.metadata_json.owner_user_edited, true);
      const snaps = await h.db.listWealthBalanceSnapshots({ accountIds: [preRegBody.account.id] });
      assert.equal(snaps.at(-1)?.balance_cents, 3_850_000);
      assert.equal(snaps.at(-1)?.source, 'simplefin');

      // GET /api/accounts?with_summaries=1 includes primary_source and latest balance
      const listRes = await h.client.get('/api/accounts?with_summaries=1');
      assert.equal(listRes.status, 200);
      const listBody = await listRes.json<AccountsListResponse>();
      assert.equal(listBody.accounts.length, 2);
      assert.equal(listBody.summaries_by_id?.[preRegBody.account.id]?.primary_source, 'simplefin');
      assert.equal(
        listBody.summaries_by_id?.[preRegBody.account.id]?.latest_balance_cents,
        3_850_000,
      );
      assert.equal(listBody.summaries_by_id?.[mortBody.account.id]?.primary_source, 'manual');

      // Mismatched legacy priorities on /wealth-settings rejected with 400
      const mismatchRes = await h.client.post(
        `/api/wealth/accounts/${preRegBody.account.id}/wealth-settings`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: {
            balance_source_priority: 'snaptrade_first',
            holdings_source_priority: 'simplefin_first',
          },
        },
      );
      assert.equal(mismatchRes.status, 400);

      // Archive mortgage account -> hidden from default GET /api/accounts, shown with include_archived=1
      const archRes = await h.client.post(`/api/accounts/${mortBody.account.id}/archive`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(archRes.status, 200);
      const archBody = await archRes.json<ArchiveAccountResponse>();
      assert.equal(archBody.account.is_active, false);

      const defaultList = await (await h.client.get('/api/accounts')).json<AccountsListResponse>();
      assert.deepEqual(
        defaultList.accounts.map((a) => a.id),
        [preRegBody.account.id],
      );
      const archivedList = await (
        await h.client.get('/api/accounts?include_archived=1')
      ).json<AccountsListResponse>();
      assert.equal(archivedList.accounts.length, 2);

      // Creating an account colliding with user-archived account -> 409
      const dupArchRes = await h.client.post('/api/accounts', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Chase Mortgage',
          account_label: 'Re-add Mortgage',
          account_last4: '6104',
          owner: 'joint',
          tax_wrapper: 'loan_mortgage',
          account_kind: 'liability',
        },
      });
      assert.equal(dupArchRes.status, 409);

      // Restore mortgage account -> back in default GET /api/accounts
      const restRes = await h.client.post(`/api/accounts/${mortBody.account.id}/restore`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(restRes.status, 200);
      const restBody = await restRes.json<RestoreAccountResponse>();
      assert.equal(restBody.account.is_active, true);

      // Merged stub cannot be restored (409), and does not block creating a new manual account with same last4
      const mergedStub = await h.db.upsertAccount({
        institution: 'Marcus',
        account_label: 'Old Stub',
        account_last4: '1122',
        owner: 'joint',
        tax_wrapper: 'taxable',
        is_active: false,
        assumptions_json: { merged_into_account_id: preRegBody.account.id },
      });
      const restStubRes = await h.client.post(`/api/accounts/${mergedStub.id}/restore`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(restStubRes.status, 409);

      // /update must also reject reactivating a merged stub (409) and strip forged reserved keys
      const forgeReactivateRes = await h.client.post(`/api/accounts/${mergedStub.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { is_active: true },
      });
      assert.equal(forgeReactivateRes.status, 409);

      const forgeKeysRes = await h.client.post(`/api/accounts/${preRegBody.account.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          assumptions_json: {
            notes: 'clean note',
            archived_reason: 'user',
            archived_at: '2026-01-01T00:00:00Z',
            merged_into_account_id: 999,
          },
        },
      });
      assert.equal(forgeKeysRes.status, 200);
      const forgeKeysBody = await forgeKeysRes.json<{
        account: { assumptions_json: Record<string, unknown> };
      }>();
      assert.equal(forgeKeysBody.account.assumptions_json.notes, 'clean note');
      assert.equal(forgeKeysBody.account.assumptions_json.archived_reason, undefined);
      assert.equal(forgeKeysBody.account.assumptions_json.archived_at, undefined);
      assert.equal(forgeKeysBody.account.assumptions_json.merged_into_account_id, undefined);

      // Summary latest_balance_cents respects manual_only priority when manual snapshot exists alongside newer provider snapshot
      await h.db.upsertWealthBalanceSnapshot({
        account_id: mortBody.account.id,
        snapshot_date: '2026-12-29',
        balance_cents: -49_000_000,
        source: 'simplefin',
      });
      const summaryManualRes = await h.client.get('/api/accounts?with_summaries=1');
      assert.equal(summaryManualRes.status, 200);
      const summaryManualBody = await summaryManualRes.json<AccountsListResponse>();
      assert.equal(
        summaryManualBody.summaries_by_id?.[mortBody.account.id]?.latest_balance_cents,
        -50_000_000,
      );

      const bypassStubRes = await h.client.post('/api/accounts', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Marcus',
          account_label: 'Marcus HYSA',
          account_last4: '1122',
          owner: 'joint',
          tax_wrapper: 'taxable',
          account_kind: 'asset',
          account_subtype: 'savings',
        },
      });
      assert.equal(bypassStubRes.status, 200);
      const bypassBody = await bypassStubRes.json<{
        account: { id: number; is_active: boolean };
      }>();
      assert.notEqual(bypassBody.account.id, mergedStub.id);
      assert.equal(bypassBody.account.is_active, true);

      // /settings/connections SPA route serves index.html with CSP nonce
      const spaRes = await h.client.get('/settings/connections');
      assert.equal(spaRes.status, 200);
      assert.ok(spaRes.headers.get('content-security-policy')?.includes('nonce-'));
    } finally {
      await h.cleanup();
    }
  });
});
