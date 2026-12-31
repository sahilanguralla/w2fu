import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  ActualBudgetConfigResponse,
  ActualBudgetDeleteResponse,
  ActualBudgetSyncResponse,
  NextcloudClientPort,
  RemotePdfEntry,
  SpendCategoriesResponse,
  SpendCategoryUpdateResponse,
  SpendOverviewResponse,
  SpendRecategorizeResponse,
  SpendRulesResponse,
  SpendTransactionsResponse,
} from '@w2fu/shared';
import { loadConfig } from '../src/config.js';
import { decryptSecret, parseEncryptionKey } from '../src/crypto-secrets.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import {
  validateActualServerUrl,
  type ActualBudgetClientLike,
  type ActualBudgetRulesSnapshot,
} from '../src/spends/actual-budget-client.js';
import { SpendsService } from '../src/spends/spends-service.js';
import { SyncService } from '../src/sync-service.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { TestClient } from './helpers/test-server.js';

const TEST_KEY_HEX = randomBytes(32).toString('hex');
const ACTUAL_SECRET_PW = 'ActualBudgetSuperSecret!987';
const ACTUAL_ENC_PW = 'ActualE2EEncryptionPass!654';

class DummyNextcloudClient implements NextcloudClientPort {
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

async function createSpendsHarness(snapshotRef: { current: ActualBudgetRulesSnapshot }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-spends-api-'));
  const cacheDir = path.join(dir, 'cache');
  const staticDir = path.join(dir, 'static');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(
    path.join(staticDir, 'index.html'),
    '<!doctype html><html><head><meta name="csp-nonce" content="{{CSP_NONCE}}"></head><body>w2fu app</body></html>',
    'utf8',
  );

  const db = new FakeDatabase();
  const adminPassword = 'StrongAdminPassword!123';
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
    WEALTH_SYNC_ENABLED: 'true',
    WEALTH_ENCRYPTION_KEY: TEST_KEY_HEX,
    ACTUAL_ALLOW_HTTP: 'false',
  });

  const mockActualClient: ActualBudgetClientLike = {
    validateServerUrl: (rawUrl) =>
      validateActualServerUrl(rawUrl, {
        allowHttp: config.actualAllowHttp,
        allowedHosts: config.actualAllowedHosts,
      }),
    fetchRulesSnapshot: async () => snapshotRef.current,
  };

  const spendsService = new SpendsService({
    db,
    cacheDir,
    encryptionKey: config.wealthEncryptionKey ?? null,
    actualAllowHttp: config.actualAllowHttp,
    actualAllowedHosts: config.actualAllowedHosts,
    actualBudgetClient: mockActualClient,
    now: () => new Date('2026-12-28T16:00:00Z'),
  });

  const pdfCache = new SafePdfCache(cacheDir);
  const ncClient = new DummyNextcloudClient();
  const syncService = new SyncService(db, ncClient, pdfCache);

  const instance = createApp({
    config,
    db,
    syncService,
    pdfCache,
    nextcloudClient: ncClient,
    staticDir,
    spendsService,
  });

  const client = await TestClient.create(instance.app);
  const postJson = (reqPath: string, payload: unknown, csrfToken?: string) =>
    client.post(reqPath, {
      json: payload,
      headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : undefined,
    });

  const loginRes = await postJson('/api/auth/login', {
    username: 'admin',
    password: adminPassword,
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json<{ csrf_token: string }>();
  const csrf = loginBody.csrf_token;

  return {
    db,
    client,
    postJson,
    csrf,
    spendsService,
    async cleanup() {
      await client.close();
      await instance.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Spends & Actual Budget HTTP API', () => {
  it('enforces auth, CSRF, and 405 on unsupported methods for /api/spends/* endpoints', async () => {
    const snapshotRef = {
      current: { categoryGroups: [], categories: [], payees: [], rules: [] },
    };
    const h = await createSpendsHarness(snapshotRef);
    try {
      // Method mismatch returns 405
      const badPostOverview = await h.postJson('/api/spends/overview', {}, h.csrf);
      assert.equal(badPostOverview.status, 405);

      const badGetRecat = await h.client.get('/api/spends/recategorize');
      assert.equal(badGetRecat.status, 405);

      // Missing CSRF on POST returns 403
      const noCsrf = await h.postJson('/api/spends/recategorize', {});
      assert.equal(noCsrf.status, 403);

      // Unauthenticated request returns 401
      await h.postJson('/api/auth/logout', {}, h.csrf);
      const unauthed = await h.client.get('/api/spends/overview');
      assert.equal(unauthed.status, 401);
    } finally {
      await h.cleanup();
    }
  });

  it('supports overview, ledger, manual categorization with quick rule creation, custom categories/rules, and encrypted Actual Budget config/sync/delete', async () => {
    const snapshotRef: { current: ActualBudgetRulesSnapshot } = {
      current: {
        categoryGroups: [{ id: 'g-food', name: 'Food', is_income: false, hidden: false }],
        categories: [
          {
            id: 'act-cat-dining',
            name: 'Dining Out',
            group_id: 'g-food',
            group_name: 'Food',
            is_income: false,
            hidden: false,
          },
          {
            id: 'act-cat-specialty',
            name: 'Specialty Treats',
            group_id: 'g-food',
            group_name: 'Food',
            is_income: false,
            hidden: false,
          },
        ],
        payees: [{ id: 'act-p-tartine', name: 'Tartine Bakery', transfer_acct: null }],
        rules: [
          {
            id: 'act-r-1',
            stage: 'pre',
            conditions_op: 'and',
            conditions: [{ field: 'imported_payee', op: 'contains', value: 'TST* TARTINE' }],
            actions: [{ op: 'set', field: 'payee', value: 'act-p-tartine' }],
          },
          {
            id: 'act-r-2',
            stage: 'main',
            conditions_op: 'and',
            conditions: [{ field: 'payee', op: 'is', value: 'act-p-tartine' }],
            actions: [{ op: 'set', field: 'category', value: 'act-cat-dining' }],
          },
        ],
      },
    };

    const h = await createSpendsHarness(snapshotRef);
    try {
      const card = await h.db.upsertAccount({
        institution: 'Chase',
        account_label: 'Chase Freedom',
        owner: 'joint',
        tax_wrapper: 'credit_card',
        account_subtype: 'credit_card',
        account_kind: 'liability',
        disambiguator: 'sf:cf-1',
      });

      const [tx1, tx2, tx3, tx4] = await h.db.upsertWealthTransactions([
        {
          account_id: card.id,
          provider: 'simplefin',
          external_tx_id: 'tx-tartine',
          posted_date: '2026-12-18',
          amount_cents: -2_400,
          payee: 'TST* TARTINE SF',
          description: 'Bakery',
          tx_type: 'expense',
        },
        {
          account_id: card.id,
          provider: 'simplefin',
          external_tx_id: 'tx-unknown-1',
          posted_date: '2026-12-19',
          amount_cents: -6_500,
          payee: 'ACME WIDGET SHOP #01',
          description: 'Widgets',
          tx_type: 'expense',
        },
        {
          account_id: card.id,
          provider: 'simplefin',
          external_tx_id: 'tx-unknown-2',
          posted_date: '2026-12-20',
          amount_cents: -3_500,
          payee: 'ACME WIDGET SHOP #02',
          description: 'More Widgets',
          tx_type: 'expense',
        },
        {
          account_id: card.id,
          provider: 'simplefin',
          external_tx_id: 'tx-mcc-grocery',
          posted_date: '2026-12-21',
          amount_cents: -11_000,
          payee: 'NEIGHBORHOOD COOP',
          description: 'Market',
          tx_type: 'expense',
          raw_metadata_json: { mcc: '5411' },
        },
        {
          account_id: card.id,
          provider: 'simplefin',
          external_tx_id: 'tx-refund',
          posted_date: '2026-12-22',
          amount_cents: 1_000,
          payee: 'Nordstrom Return',
          description: 'Return Credit',
          tx_type: 'other',
        },
      ]);

      // 1. Save Actual Budget config (HTTPS enforced; rejects plain HTTP)
      const badHttpRes = await h.postJson(
        '/api/spends/actual/config',
        {
          server_url: 'http://actual.local:5006',
          server_password: ACTUAL_SECRET_PW,
          budget_sync_id: 'sync-xyz',
        },
        h.csrf,
      );
      assert.equal(badHttpRes.status, 400);

      const saveRes = await h.postJson(
        '/api/spends/actual/config',
        {
          label: 'Home Actual',
          server_url: 'https://actual.example.com',
          server_password: ACTUAL_SECRET_PW,
          budget_sync_id: 'sync-xyz',
          encryption_password: ACTUAL_ENC_PW,
        },
        h.csrf,
      );
      assert.equal(saveRes.status, 200);
      assert.ok(!saveRes.rawText.includes(ACTUAL_SECRET_PW), 'Server password must never leak');
      assert.ok(!saveRes.rawText.includes(ACTUAL_ENC_PW), 'Encryption password must never leak');

      // Verify credentials encrypted at rest with AAD `actual:<id>`
      const storedConn = await h.db.getActualBudgetConnectionWithCredentials();
      assert.ok(storedConn);
      assert.ok(!storedConn.encrypted_credentials.includes(ACTUAL_SECRET_PW));
      const decrypted = JSON.parse(
        decryptSecret(
          storedConn.encrypted_credentials,
          parseEncryptionKey(TEST_KEY_HEX),
          `actual:${storedConn.id}`,
        ),
      ) as { serverPassword: string; encryptionPassword: string };
      assert.equal(decrypted.serverPassword, ACTUAL_SECRET_PW);
      assert.equal(decrypted.encryptionPassword, ACTUAL_ENC_PW);

      // GET config never exposes credentials
      const cfgGetRes = await h.client.get('/api/spends/actual/config');
      assert.equal(cfgGetRes.status, 200);
      const cfgJson = await cfgGetRes.json<ActualBudgetConfigResponse>();
      assert.equal(cfgJson.encryption_key_configured, true);
      assert.equal(cfgJson.connection?.has_encryption_password, true);
      assert.ok(!cfgGetRes.rawText.includes(ACTUAL_SECRET_PW));

      // 2. Sync Actual Budget rules (read-only) & auto-categorize
      const syncRes = await h.postJson('/api/spends/actual/sync', {}, h.csrf);
      assert.equal(syncRes.status, 200);
      const syncJson = await syncRes.json<ActualBudgetSyncResponse>();
      assert.equal(syncJson.categories_synced, 2);
      assert.equal(syncJson.rules_synced, 2);
      assert.equal(syncJson.payees_synced, 1);

      // Verify Tartine matched Actual rule + normalized_payee, and Neighborhood Coop matched MCC 5411
      const txListRes = await h.client.get('/api/spends/transactions?period=1M&as_of=2026-12-28');
      assert.equal(txListRes.status, 200);
      const txListJson = await txListRes.json<SpendTransactionsResponse>();
      assert.equal(txListJson.total_count, 4);
      const tartineItem = txListJson.transactions.find((t) => t.id === tx1!.id)!;
      assert.equal(tartineItem.spend_category_source, 'actual_rule');
      assert.equal(tartineItem.category_name, 'Dining Out');
      assert.equal(tartineItem.normalized_payee, 'Tartine Bakery');

      const coopItem = txListJson.transactions.find((t) => t.id === tx4!.id)!;
      assert.equal(coopItem.spend_category_source, 'mcc');
      assert.equal(coopItem.mcc_code, '5411');
      assert.equal(coopItem.category_name, 'Groceries');

      // 3. Overview KPIs reflect gross vs card refund netting accurately
      const overviewRes = await h.client.get('/api/spends/overview?period=1M&as_of=2026-12-28');
      assert.equal(overviewRes.status, 200);
      const overview = await overviewRes.json<SpendOverviewResponse>();
      assert.equal(overview.gross_spend_cents, 23_400);
      assert.equal(overview.refund_offset_cents, 1_000);
      assert.equal(overview.total_spend_cents, 22_400);
      assert.equal(overview.categorized_count, 2);
      assert.equal(overview.uncategorized_count, 2);
      const sumByCat = overview.by_category.reduce((s, c) => s + c.total_cents, 0);
      assert.equal(sumByCat, overview.gross_spend_cents);

      // 4. Filter by uncategorized
      const uncatRes = await h.client.get(
        '/api/spends/transactions?period=1M&as_of=2026-12-28&category_id=uncategorized',
      );
      assert.equal(uncatRes.status, 200);
      const uncatJson = await uncatRes.json<SpendTransactionsResponse>();
      assert.equal(uncatJson.total_count, 2);

      // 5. Create custom category & manually categorize tx2 with create_rule -> auto-categorizes tx3!
      const createCatRes = await h.postJson(
        '/api/spends/categories',
        { name: 'Hardware & Gadgets', group_name: 'Tech', color: '#2563eb' },
        h.csrf,
      );
      assert.equal(createCatRes.status, 201);
      const catsRes = await h.client.get('/api/spends/categories');
      const allCats = (await catsRes.json<SpendCategoriesResponse>()).categories;
      const gadgetsCat = allCats.find((c) => c.name === 'Hardware & Gadgets')!;
      const specialtyCat = allCats.find((c) => c.name === 'Specialty Treats')!;
      assert.ok(gadgetsCat);
      assert.ok(specialtyCat);

      const assignRes = await h.postJson(
        `/api/spends/transactions/${tx2!.id}/category`,
        {
          category_id: gadgetsCat.id,
          create_rule: { match_text: 'ACME WIDGET SHOP' },
        },
        h.csrf,
      );
      assert.equal(assignRes.status, 200);
      const assignJson = await assignRes.json<SpendCategoryUpdateResponse>();
      assert.equal(assignJson.transaction.spend_category_locked, true);
      assert.equal(assignJson.transaction.spend_category_source, 'manual');
      assert.ok(assignJson.rule_created);
      assert.equal(assignJson.rule_applied_count, 1);

      const tx3Updated = await h.db.getWealthTransaction(tx3!.id);
      assert.equal(tx3Updated?.spend_category_id, gadgetsCat.id);
      assert.equal(tx3Updated?.spend_category_source, 'custom_rule');

      // 6. Inspect rules & verify synced Actual rules cannot be deleted via custom delete endpoint
      const rulesRes = await h.client.get('/api/spends/rules');
      assert.equal(rulesRes.status, 200);
      const rulesJson = await rulesRes.json<SpendRulesResponse>();
      assert.equal(rulesJson.actual_rules.length, 2);
      assert.equal(rulesJson.custom_rules.length, 1);

      const delActualRuleRes = await h.postJson(
        `/api/spends/rules/${rulesJson.actual_rules[0]!.id}/delete`,
        {},
        h.csrf,
      );
      assert.equal(delActualRuleRes.status, 404);

      const delCustomRuleRes = await h.postJson(
        `/api/spends/rules/${rulesJson.custom_rules[0]!.id}/delete`,
        {},
        h.csrf,
      );
      assert.equal(delCustomRuleRes.status, 200);

      // 7. Manual recategorize preserves locked tx2
      const recatRes = await h.postJson('/api/spends/recategorize', {}, h.csrf);
      assert.equal(recatRes.status, 200);
      const recatJson = await recatRes.json<SpendRecategorizeResponse>();
      assert.equal(recatJson.locked_skipped_count, 1);

      // 8. Lock tx1 onto an Actual category (`Specialty Treats`) and disconnect Actual -> promoted to custom!
      const lockActualCatRes = await h.postJson(
        `/api/spends/transactions/${tx1!.id}/category`,
        { category_id: specialtyCat.id },
        h.csrf,
      );
      assert.equal(lockActualCatRes.status, 200);

      const deleteActualRes = await h.postJson('/api/spends/actual/delete', {}, h.csrf);
      assert.equal(deleteActualRes.status, 200);
      const deleteActualJson = await deleteActualRes.json<ActualBudgetDeleteResponse>();
      assert.equal(deleteActualJson.deleted, true);
      assert.equal(deleteActualJson.promoted_locked_categories_count, 1);

      const promoted = await h.db.getSpendCategory(specialtyCat.id);
      assert.equal(promoted?.source, 'custom');
      assert.equal(promoted?.external_id, null);
    } finally {
      await h.cleanup();
    }
  });
});
