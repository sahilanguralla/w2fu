import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  AccountRecord,
  NextcloudClientPort,
  RemotePdfEntry,
  WealthConnectionRecord,
  WealthConnectionsResponse,
  WealthHoldingRecord,
  WealthHoldingsResponse,
  WealthOverviewResponse,
  WealthProviderAccountRecord,
  WealthSyncResult,
  WealthSyncServicePort,
  WealthTransactionRecord,
  WealthTransactionsResponse,
} from '@w2fu/shared';
import { loadConfig } from '../src/config.js';
import { decryptSecret, parseEncryptionKey, SecretCryptoError } from '../src/crypto-secrets.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import { SyncService } from '../src/sync-service.js';
import { SimpleFinClient, SimpleFinUpstreamError } from '../src/wealth/simplefin-client.js';
import { SnapTradeClient } from '../src/wealth/snaptrade-client.js';
import { WealthSyncService } from '../src/wealth/wealth-sync-service.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { TestClient } from './helpers/test-server.js';

const TEST_ENCRYPTION_KEY_HEX = randomBytes(32).toString('hex');
const TEST_SNAPTRADE_CLIENT_ID = 'snaptrade-client-test';
const TEST_SNAPTRADE_CONSUMER_KEY = 'snaptrade-consumer-super-secret-xyz';
const TEST_SIMPLEFIN_USER = 'sfin-user-secret-111';
const TEST_SIMPLEFIN_PASS = 'sfin-pass-secret-222';
const TEST_SNAPTRADE_USER_SECRET = 'snaptrade-user-secret-333';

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

interface HarnessOptions {
  useDefaultWealthServices?: boolean;
  wealthSyncService?: WealthSyncServicePort;
  simpleFinFetch?: typeof fetch;
  snapTradeFetch?: typeof fetch;
  snapTradeConfigured?: boolean;
  startBackgroundSync?: boolean;
  nowIso?: string;
}

async function createWealthHarness(opts: HarnessOptions = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-wealth-api-'));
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
    WEALTH_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
    SIMPLEFIN_ALLOWED_HOSTS: 'bridge.simplefin.org',
    SNAPTRADE_CLIENT_ID: opts.snapTradeConfigured === false ? '' : TEST_SNAPTRADE_CLIENT_ID,
    SNAPTRADE_CONSUMER_KEY: opts.snapTradeConfigured === false ? '' : TEST_SNAPTRADE_CONSUMER_KEY,
    SNAPTRADE_BASE_URL: 'https://api.snaptrade.com',
  });

  const pdfCache = new SafePdfCache(cacheDir);
  const ncClient = new DummyNextcloudClient();
  const syncService = new SyncService(db, ncClient, pdfCache);
  const nowFn = () => new Date(opts.nowIso ?? '2026-12-28T16:00:00Z');

  let wealthSyncService: WealthSyncServicePort | undefined = opts.wealthSyncService;
  if (!opts.useDefaultWealthServices && !wealthSyncService) {
    const simpleFinClient = new SimpleFinClient({
      allowedHosts: config.simplefinAllowedHosts ?? ['bridge.simplefin.org'],
      fetchFn: opts.simpleFinFetch,
    });
    const snapTradeClient =
      opts.snapTradeConfigured === false
        ? null
        : new SnapTradeClient({
            clientId: TEST_SNAPTRADE_CLIENT_ID,
            consumerKey: TEST_SNAPTRADE_CONSUMER_KEY,
            baseUrl: config.snaptradeBaseUrl,
            fetchFn: opts.snapTradeFetch,
            pacingDelayMs: 0,
            sleepFn: async () => {},
          });
    wealthSyncService = new WealthSyncService({
      db,
      simpleFinClient,
      snapTradeClient,
      encryptionKey: config.wealthEncryptionKey ?? null,
      wealthSyncEnabled: config.wealthSyncEnabled ?? true,
      snaptradeConsumerKeyForRedaction: config.snaptradeConsumerKey ?? null,
      simplefinSyncIntervalSeconds: config.simplefinSyncIntervalSeconds,
      snaptradeSyncIntervalSeconds: config.snaptradeSyncIntervalSeconds,
      now: nowFn,
    });
  }

  const instance = createApp({
    config,
    db,
    syncService,
    pdfCache,
    nextcloudClient: ncClient,
    staticDir,
    startBackgroundSync: opts.startBackgroundSync ?? false,
    ...(wealthSyncService ? { wealthSyncService } : {}),
  });
  const client = await TestClient.create(instance.app);

  async function login(): Promise<string> {
    const loginResp = await client.post('/api/auth/login', {
      json: { username: 'admin', password: adminPassword },
    });
    assert.equal(loginResp.status, 200);
    const body = await loginResp.json<{ csrf_token: string }>();
    return body.csrf_token;
  }

  async function cleanup() {
    await client.close();
    await instance.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }

  return { db, config, instance, client, login, cleanup };
}

function makeSimpleFinMockFetch(opts?: { balanceDateUnix?: number }): typeof fetch {
  const accessUrl = `https://${TEST_SIMPLEFIN_USER}:${TEST_SIMPLEFIN_PASS}@bridge.simplefin.org/simplefin`;
  const balanceDate =
    opts?.balanceDateUnix ?? Math.floor(Date.parse('2026-12-28T12:00:00Z') / 1000);
  return async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (
      url.startsWith('https://bridge.simplefin.org/simplefin/claim/') &&
      init?.method === 'POST'
    ) {
      return new Response(accessUrl, { status: 200 });
    }
    if (url.startsWith('https://bridge.simplefin.org/simplefin/accounts')) {
      return new Response(
        JSON.stringify({
          errors: [],
          accounts: [
            {
              id: 'sfin-acc-1',
              name: 'Chase Checking',
              currency: 'USD',
              org: { id: 'chase', name: 'Chase Bank', domain: 'chase.com' },
              balance: '12500.50',
              'available-balance': '12000.00',
              'balance-date': balanceDate,
              extra: { 'account-number': '99991234', 'account-type': 'checking' },
              transactions: [
                {
                  id: 'sfin-tx-1',
                  posted: balanceDate,
                  amount: '-150.25',
                  payee: 'Whole Foods',
                  description: 'Groceries',
                },
              ],
              holdings: [
                {
                  id: 'sfin-hold-1',
                  symbol: 'VTI',
                  description: 'Vanguard Total Stock Market ETF',
                  currency: 'USD',
                  shares: '10',
                  market_value: '2500.00',
                  cost_basis: '2000.00',
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('unexpected url', { status: 404 });
  };
}

function makeSnapTradeMockFetch(opts?: { deleteStatus?: number }): {
  fetchFn: typeof fetch;
  deletedUserIds: string[];
} {
  const deletedUserIds: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);
    const p = parsed.pathname;

    if (p === '/api/v1/snapTrade/registerUser' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { userId: string };
      return new Response(
        JSON.stringify({ userId: body.userId, userSecret: TEST_SNAPTRADE_USER_SECRET }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (p === '/api/v1/snapTrade/login' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { connectionType?: string };
      assert.equal(body.connectionType, 'read');
      return new Response(
        JSON.stringify({ redirectURI: 'https://app.snaptrade.com/portal?session=readonly123' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (p === '/api/v1/snapTrade/deleteUser' && init?.method === 'DELETE') {
      const userId = parsed.searchParams.get('userId') ?? '';
      if (opts?.deleteStatus && opts.deleteStatus >= 400) {
        return new Response(JSON.stringify({ detail: `err ${TEST_SNAPTRADE_CONSUMER_KEY}` }), {
          status: opts.deleteStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      deletedUserIds.push(userId);
      return new Response(null, { status: 204 });
    }
    if (p === '/api/v1/accounts/all' && init?.method === 'GET') {
      return new Response(
        JSON.stringify({
          results: [
            {
              kind: 'investment',
              id: 'st-acc-1',
              connection_id: 'auth-1',
              display_name: 'Fidelity Individual',
              masked_account_number: '****5678',
              raw_type: 'BROKERAGE',
              net_value: { amount: 50000, currency: 'USD' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (p === '/api/v1/authorizations' && init?.method === 'GET') {
      return new Response(
        JSON.stringify([
          {
            id: 'auth-1',
            name: 'Fidelity Investments',
            brokerage: { name: 'Fidelity Investments', display_name: 'Fidelity Investments' },
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (p === '/api/v1/accounts/st-acc-1/balances/v2') {
      return new Response(
        JSON.stringify({
          account_id: 'st-acc-1',
          cash_or_margin: 'cash',
          net_value: { amount: '50000', currency: 'USD' },
          cash: [{ currency: 'USD', amount: '2000' }],
          buying_power: [{ currency: 'USD', amount: '2000', basis: 'settled' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (p === '/api/v1/accounts/st-acc-1/positions/all') {
      return new Response(
        JSON.stringify({
          results: [
            {
              instrument: {
                kind: 'stock',
                id: 'sym-aapl',
                symbol: 'AAPL',
                raw_symbol: 'AAPL',
                description: 'Apple Inc.',
                currency: 'USD',
              },
              units: '100',
              price: '200',
              cost_basis: '150',
              currency: 'USD',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (p === '/api/v1/accounts/st-acc-1/transactions') {
      return new Response(
        JSON.stringify({
          data: [
            {
              transaction_id: 'st-act-1',
              type: 'DIVIDEND',
              date: '2026-12-20T00:00:00Z',
              amount: '125.5',
              units: '0',
              price: null,
              fee: '0',
              priced_in: { kind: 'cash', code: 'USD' },
              instrument: { kind: 'stock', id: 'sym-aapl', symbol: 'AAPL', raw_symbol: 'AAPL' },
              description: 'Apple Dividend',
            },
          ],
          pagination: { offset: 0, limit: 1000, total: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(`unexpected ${init?.method} ${p}`, { status: 404 });
  };
  return { fetchFn, deletedUserIds };
}

describe('Wealth HTTP API routes, SPA routes & webapp wiring', () => {
  it('enforces authentication (401), CSRF & same-origin (403), and method allowlist (405)', async () => {
    const h = await createWealthHarness();
    try {
      const unauthOverview = await h.client.get('/api/wealth/overview');
      assert.equal(unauthOverview.status, 401);

      const unauthConns = await h.client.get('/api/wealth/connections');
      assert.equal(unauthConns.status, 401);

      const csrf = await h.login();

      const noCsrfSync = await h.client.post('/api/wealth/sync', { json: {} });
      assert.equal(noCsrfSync.status, 403);

      const crossOrigin = await h.client.post('/api/wealth/sync', {
        headers: { 'X-CSRF-Token': csrf, Origin: 'https://evil.example' },
        json: {},
      });
      assert.equal(crossOrigin.status, 403);

      const deleteConn = await h.client.request('DELETE', '/api/wealth/connections/1', {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(deleteConn.status, 405);
      assert.equal(deleteConn.headers.get('allow'), 'GET, POST');

      const getOnPostOnly = await h.client.get('/api/wealth/sync');
      assert.equal(getOnPostOnly.status, 405);

      const postOnGetOnly = await h.client.post('/api/wealth/overview', {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(postOnGetOnly.status, 405);

      const getManualHoldings = await h.client.get('/api/wealth/holdings/manual');
      assert.equal(getManualHoldings.status, 405);
    } finally {
      await h.cleanup();
    }
  });

  it('supports manual accounts, valuations, 256 KiB backfill history (<=1500 rows), and wealth-settings', async () => {
    const h = await createWealthHarness();
    try {
      const csrf = await h.login();
      const todayIso = new Date().toISOString().slice(0, 10);

      // Enum validation
      const badAccount = await h.client.post('/api/wealth/accounts/manual', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Test',
          account_label: 'Bad',
          tax_wrapper: 'not_a_wrapper',
        },
      });
      assert.equal(badAccount.status, 400);

      // Create manual asset (Primary Home)
      const homeResp = await h.client.post('/api/wealth/accounts/manual', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Manual',
          account_label: 'Primary Home',
          owner: 'joint',
          tax_wrapper: 'real_estate',
          account_kind: 'asset',
          account_subtype: 'real_estate',
          balance_cents: 100_000_000,
          balance_date: todayIso,
        },
      });
      assert.equal(homeResp.status, 200);
      const { account: homeAcct } = await homeResp.json<{ account: AccountRecord }>();
      assert.equal(homeAcct.source_kind, 'manual');
      assert.ok(homeAcct.disambiguator?.startsWith('manual:'));

      // Create manual liability with positive input (negated to <= 0)
      const mortResp = await h.client.post('/api/wealth/accounts/manual', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Bank',
          account_label: 'Primary Mortgage',
          owner: 'joint',
          tax_wrapper: 'loan_mortgage',
          account_kind: 'liability',
          account_subtype: 'mortgage',
          balance_cents: 40_000_000,
          balance_date: todayIso,
        },
      });
      assert.equal(mortResp.status, 200);
      const { account: mortAcct } = await mortResp.json<{ account: AccountRecord }>();

      const overview1 = await h.client.get('/api/wealth/overview?period=1M');
      assert.equal(overview1.status, 200);
      const ov1 = await overview1.json<WealthOverviewResponse>();
      assert.equal(ov1.assets_cents, 100_000_000);
      assert.equal(ov1.liabilities_cents, -40_000_000);
      assert.equal(ov1.net_worth_cents, 60_000_000);

      // Update balance valuation
      const balResp = await h.client.post(`/api/wealth/accounts/${homeAcct.id}/balance`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { date: todayIso, balance_cents: 105_000_000 },
      });
      assert.equal(balResp.status, 200);

      const ov2 = await (await h.client.get('/api/wealth/overview')).json<WealthOverviewResponse>();
      assert.equal(ov2.net_worth_cents, 65_000_000);

      // Switching balance_source_priority on a multi-provider account immediately applies the selected provider's raw balance
      const dualAcct = await h.db.upsertAccount({
        institution: 'Fidelity',
        account_label: 'Fidelity Dual (****7434)',
        account_last4: '7434',
        owner: 'user',
        tax_wrapper: 'taxable',
        source_kind: 'snaptrade',
      });
      const sfConn = await h.db.createWealthConnection({
        provider: 'simplefin',
        label: 'SF',
        default_owner: 'user',
        encrypted_credentials: 'enc',
      });
      const stConn = await h.db.createWealthConnection({
        provider: 'snaptrade',
        label: 'ST',
        default_owner: 'user',
        encrypted_credentials: 'enc',
      });
      await h.db.upsertWealthProviderAccount({
        connection_id: stConn.id,
        provider: 'snaptrade',
        external_account_id: 'st-dual',
        institution_name: 'Fidelity',
        account_name: 'Fidelity Dual',
        account_number_last4: '7434',
        canonical_account_id: dualAcct.id,
        sync_status: 'linked',
        raw_balance_cents: 10_000_000,
        balance_as_of: `${todayIso}T12:00:00Z`,
      });
      await h.db.upsertWealthProviderAccount({
        connection_id: sfConn.id,
        provider: 'simplefin',
        external_account_id: 'sf-dual',
        institution_name: 'Fidelity',
        account_name: 'Fidelity Dual (7434)',
        account_number_last4: '7434',
        canonical_account_id: dualAcct.id,
        sync_status: 'linked',
        raw_balance_cents: 10_500_000,
        balance_as_of: `${todayIso}T12:00:00Z`,
      });
      await h.db.upsertWealthBalanceSnapshot({
        account_id: dualAcct.id,
        snapshot_date: todayIso,
        balance_cents: 10_000_000,
        source: 'snaptrade',
      });

      const switchResp = await h.client.post(
        `/api/wealth/accounts/${dualAcct.id}/wealth-settings`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: {
            owner: 'spouse',
            balance_source_priority: 'simplefin_first',
            holdings_source_priority: 'simplefin_first',
            transactions_source_priority: 'simplefin_first',
          },
        },
      );
      assert.equal(switchResp.status, 200);
      const switchBody = await switchResp.json<{ account: { owner: string } }>();
      assert.equal(switchBody.account.owner, 'spouse');
      const dualLinks = await h.db.listWealthProviderAccounts({ canonicalAccountId: dualAcct.id });
      assert.ok(dualLinks.every((l) => l.metadata_json?.owner_user_edited === true));
      const dualSnaps = await h.db.listWealthBalanceSnapshots({ accountIds: [dualAcct.id] });
      assert.equal(dualSnaps.at(-1)?.source, 'simplefin');
      assert.equal(dualSnaps.at(-1)?.balance_cents, 10_500_000);
      // Deactivate dualAcct so remaining assertions on homeAcct stay clean
      await h.db.updateAccount(dualAcct.id, { is_active: false, include_in_net_worth: false });

      // Reject > 1,500 history rows with 400
      const tooManyPoints = Array.from({ length: 1501 }, (_, i) => {
        const dt = new Date(Date.UTC(2022, 0, 1 + i)).toISOString().slice(0, 10);
        return { date: dt, balance_cents: 90_000_000 + i };
      });
      const overRowResp = await h.client.post(`/api/wealth/accounts/${homeAcct.id}/history`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { points: tooManyPoints },
      });
      assert.equal(overRowResp.status, 400);

      // Accept 1,500 history rows (> 64 KiB JSON payload, <= 256 KiB)
      const validPoints = tooManyPoints.slice(0, 1500);
      const validPayloadBytes = Buffer.byteLength(JSON.stringify({ points: validPoints }), 'utf8');
      assert.ok(
        validPayloadBytes > 64 * 1024,
        `expected >64 KiB payload, got ${validPayloadBytes}`,
      );
      assert.ok(
        validPayloadBytes <= 256 * 1024,
        `expected <=256 KiB payload, got ${validPayloadBytes}`,
      );

      const histResp = await h.client.post(`/api/wealth/accounts/${homeAcct.id}/history`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { points: validPoints },
      });
      assert.equal(histResp.status, 200);
      const histBody = await histResp.json<{ imported_count: number }>();
      assert.equal(histBody.imported_count, 1500);

      // Confirm 64 KiB limit still applies to other endpoints
      const oversizedOther = await h.client.post('/api/wealth/accounts/manual', {
        headers: { 'X-CSRF-Token': csrf },
        json: { institution: 'X'.repeat(70 * 1024), account_label: 'Huge' },
      });
      assert.equal(oversizedOther.status, 413);

      // Confirm 256 KiB limit applies to /history
      const oversizedHistory = await h.client.post(`/api/wealth/accounts/${homeAcct.id}/history`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          points: Array.from({ length: 10 }, () => ({
            date: '2026-01-01',
            balance_cents: 1,
            pad: 'A'.repeat(30 * 1024),
          })),
        },
      });
      assert.equal(oversizedHistory.status, 413);

      // Wealth settings: exclude mortgage from net worth
      const settingsResp = await h.client.post(
        `/api/wealth/accounts/${mortAcct.id}/wealth-settings`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: {
            include_in_net_worth: false,
            balance_source_priority: 'manual_only',
            holdings_source_priority: 'manual_only',
            transactions_source_priority: 'manual_only',
          },
        },
      );
      assert.equal(settingsResp.status, 200);
      const ov3 = await (await h.client.get('/api/wealth/overview')).json<WealthOverviewResponse>();
      assert.equal(ov3.liabilities_cents, 0);
      assert.equal(ov3.net_worth_cents, 105_000_000);

      // Reject invalid overview query params
      assert.equal((await h.client.get('/api/wealth/overview?period=5Y')).status, 400);
      assert.equal((await h.client.get('/api/wealth/overview?owner=cat')).status, 400);
    } finally {
      await h.cleanup();
    }
  });

  it('rejects SimpleFIN SSRF/disallowed hosts with 400 via default webapp wiring', async () => {
    const h = await createWealthHarness({ useDefaultWealthServices: true });
    try {
      const csrf = await h.login();

      const metadataToken = Buffer.from(
        'http://169.254.169.254/latest/meta-data/iam/security-credentials',
      ).toString('base64');
      const r1 = await h.client.post('/api/wealth/connections/simplefin/claim', {
        headers: { 'X-CSRF-Token': csrf },
        json: { label: 'Bad Metadata', default_owner: 'user', setup_token: metadataToken },
      });
      assert.equal(r1.status, 400);

      const evilHostToken = Buffer.from('https://evil.example.com/simplefin/claim/abc').toString(
        'base64',
      );
      const r2 = await h.client.post('/api/wealth/connections/simplefin/claim', {
        headers: { 'X-CSRF-Token': csrf },
        json: { label: 'Bad Host', default_owner: 'user', setup_token: evilHostToken },
      });
      assert.equal(r2.status, 400);
      const r2Text = await r2.text();
      assert.ok(!r2Text.includes(TEST_ENCRYPTION_KEY_HEX));
      assert.ok(!r2Text.includes(TEST_SNAPTRADE_CONSUMER_KEY));
    } finally {
      await h.cleanup();
    }
  });

  it('claims SimpleFIN token, encrypts Access URL, syncs, enforces cooldown, and never leaks secrets', async () => {
    const h = await createWealthHarness({ simpleFinFetch: makeSimpleFinMockFetch() });
    try {
      const csrf = await h.login();
      const setupToken = Buffer.from(
        'https://bridge.simplefin.org/simplefin/claim/valid-token-123',
      ).toString('base64');

      const claimResp = await h.client.post('/api/wealth/connections/simplefin/claim', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          label: 'Household SimpleFIN',
          default_owner: 'joint',
          setup_token: `${setupToken}\n`,
        },
      });
      assert.equal(claimResp.status, 200);
      const claimRaw = claimResp.rawText;
      assert.ok(!claimRaw.includes('encrypted_credentials'));
      assert.ok(!claimRaw.includes(TEST_SIMPLEFIN_USER));
      assert.ok(!claimRaw.includes(TEST_SIMPLEFIN_PASS));
      assert.ok(!claimRaw.includes('bridge.simplefin.org/simplefin'));

      const claimBody = await claimResp.json<{
        connection: WealthConnectionRecord;
        sync_result: WealthSyncResult;
      }>();
      assert.equal(claimBody.connection.provider, 'simplefin');
      assert.equal(claimBody.sync_result.accounts_synced, 1);

      // Verify Access URL is AES-256-GCM encrypted in DB
      const stored = await h.db.getWealthConnectionWithCredentials(claimBody.connection.id);
      assert.ok(stored);
      assert.ok(stored.encrypted_credentials.startsWith('v1:'));
      assert.ok(!stored.encrypted_credentials.includes(TEST_SIMPLEFIN_PASS));
      const decrypted = decryptSecret(
        stored.encrypted_credentials,
        parseEncryptionKey(TEST_ENCRYPTION_KEY_HEX),
        `wealth_connection:simplefin:${stored.id}`,
      );
      assert.ok(decrypted.includes(TEST_SIMPLEFIN_PASS));

      // Verify GET /api/wealth/connections never leaks secrets
      const listResp = await h.client.get('/api/wealth/connections');
      assert.equal(listResp.status, 200);
      const listRaw = listResp.rawText;
      assert.ok(!listRaw.includes('encrypted_credentials'));
      assert.ok(!listRaw.includes(TEST_SIMPLEFIN_USER));
      assert.ok(!listRaw.includes(TEST_SIMPLEFIN_PASS));
      assert.ok(!listRaw.includes(TEST_ENCRYPTION_KEY_HEX));
      assert.ok(!listRaw.includes(TEST_SNAPTRADE_CONSUMER_KEY));
      assert.ok(!listRaw.includes('bridge.simplefin.org/simplefin'));

      const listBody = await listResp.json<WealthConnectionsResponse>();
      assert.equal(listBody.encryption_key_configured, true);
      assert.equal(listBody.snaptrade_configured, true);
      assert.equal(listBody.simplefin_daily_limit, 20);
      assert.equal(listBody.connections.length, 1);
      assert.equal(listBody.provider_accounts.length, 1);
      assert.ok(listBody.provider_accounts[0]?.canonical_account);

      // Manual sync cooldown returns 429
      const cooldownResp = await h.client.post('/api/wealth/sync', {
        headers: { 'X-CSRF-Token': csrf },
        json: { connection_id: claimBody.connection.id },
      });
      assert.equal(cooldownResp.status, 429);
    } finally {
      await h.cleanup();
    }
  });

  it('supports SnapTrade register, read-only portal, link/merge, and connection delete', async () => {
    const mock = makeSnapTradeMockFetch();
    const h = await createWealthHarness({ snapTradeFetch: mock.fetchFn });
    try {
      const csrf = await h.login();

      const regResp = await h.client.post('/api/wealth/connections/snaptrade/register', {
        headers: { 'X-CSRF-Token': csrf },
        json: { label: 'Primary Brokerage', default_owner: 'user' },
      });
      assert.equal(regResp.status, 200);
      assert.ok(!regResp.rawText.includes('encrypted_credentials'));
      assert.ok(!regResp.rawText.includes(TEST_SNAPTRADE_USER_SECRET));
      assert.ok(!regResp.rawText.includes(TEST_SNAPTRADE_CONSUMER_KEY));
      const { connection } = await regResp.json<{ connection: WealthConnectionRecord }>();
      assert.equal(connection.provider, 'snaptrade');

      // Reject non-HTTPS custom_redirect
      const badPortal = await h.client.post(
        `/api/wealth/connections/snaptrade/${connection.id}/portal`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: { custom_redirect: 'http://evil.example.com/callback' },
        },
      );
      assert.equal(badPortal.status, 400);

      // Valid read-only portal URL
      const portalResp = await h.client.post(
        `/api/wealth/connections/snaptrade/${connection.id}/portal`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: {},
        },
      );
      assert.equal(portalResp.status, 200);
      const portalBody = await portalResp.json<{ redirect_url: string }>();
      assert.equal(portalBody.redirect_url, 'https://app.snaptrade.com/portal?session=readonly123');

      // Sync SnapTrade connection
      const syncResp = await h.client.post('/api/wealth/sync', {
        headers: { 'X-CSRF-Token': csrf },
        json: { connection_id: connection.id },
      });
      assert.equal(syncResp.status, 200);
      const syncBody = await syncResp.json<WealthSyncResult>();
      assert.equal(syncBody.accounts_synced, 1);
      assert.equal(syncBody.holdings_synced, 1);
      assert.equal(syncBody.transactions_synced, 1);

      const conns = await (
        await h.client.get('/api/wealth/connections')
      ).json<WealthConnectionsResponse>();
      const providerAcct = conns.provider_accounts[0]!;
      const originalCanonicalId = providerAcct.canonical_account_id!;

      // Create another canonical account and test link + confirm_merge requirement
      const targetResp = await h.client.post('/api/wealth/accounts/manual', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Fidelity',
          account_label: 'Canonical Brokerage',
          owner: 'user',
          tax_wrapper: 'taxable',
          account_kind: 'asset',
          account_subtype: 'brokerage',
        },
      });
      const { account: targetAcct } = await targetResp.json<{ account: AccountRecord }>();

      const mergeDenied = await h.client.post(
        `/api/wealth/provider-accounts/${providerAcct.id}/link`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: { action: 'link_existing', canonical_account_id: targetAcct.id },
        },
      );
      assert.equal(mergeDenied.status, 400);

      const mergeOk = await h.client.post(`/api/wealth/provider-accounts/${providerAcct.id}/link`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          action: 'link_existing',
          canonical_account_id: targetAcct.id,
          confirm_merge: true,
        },
      });
      assert.equal(mergeOk.status, 200);
      const mergeBody = await mergeOk.json<{
        provider_account: WealthProviderAccountRecord;
        canonical_account: AccountRecord;
      }>();
      assert.equal(mergeBody.provider_account.canonical_account_id, targetAcct.id);
      assert.equal(mergeBody.canonical_account.id, targetAcct.id);
      const oldAcct = await h.db.getAccount(originalCanonicalId);
      assert.equal(oldAcct?.is_active, false);

      // Delete connection calls upstream deleteUser and preserves canonical accounts + snapshots
      const delResp = await h.client.post(`/api/wealth/connections/${connection.id}/delete`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(delResp.status, 200);
      const delBody = await delResp.json<{ deleted: boolean; upstream_deleted: boolean }>();
      assert.deepEqual(delBody, { deleted: true, upstream_deleted: true });
      assert.equal(mock.deletedUserIds.length, 1);
      assert.ok(await h.db.getAccount(targetAcct.id));
      const preservedSnaps = await h.db.listWealthBalanceSnapshots({
        accountIds: [targetAcct.id],
      });
      assert.ok(preservedSnaps.length >= 1);
    } finally {
      await h.cleanup();
    }
  });

  it('aborts SnapTrade delete on upstream error (502) unless force_local_delete=true', async () => {
    const failingMock = makeSnapTradeMockFetch({ deleteStatus: 500 });
    const h = await createWealthHarness({ snapTradeFetch: failingMock.fetchFn });
    try {
      const csrf = await h.login();
      const regResp = await h.client.post('/api/wealth/connections/snaptrade/register', {
        headers: { 'X-CSRF-Token': csrf },
        json: { label: 'FailDelete', default_owner: 'spouse' },
      });
      const { connection } = await regResp.json<{ connection: WealthConnectionRecord }>();

      const failDel = await h.client.post(`/api/wealth/connections/${connection.id}/delete`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(failDel.status, 502);
      assert.ok(!failDel.rawText.includes(TEST_SNAPTRADE_CONSUMER_KEY));
      assert.ok(await h.db.getWealthConnection(connection.id));

      const forceDel = await h.client.post(`/api/wealth/connections/${connection.id}/delete`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { force_local_delete: true },
      });
      assert.equal(forceDel.status, 200);
      const body = await forceDel.json<{ deleted: boolean; upstream_deleted: boolean }>();
      assert.deepEqual(body, { deleted: true, upstream_deleted: false });
      assert.equal(await h.db.getWealthConnection(connection.id), null);
    } finally {
      await h.cleanup();
    }
  });

  it('supports manual holdings CRUD, synced holding cost-basis override, 400 on synced delete, and transaction updates', async () => {
    const h = await createWealthHarness({ simpleFinFetch: makeSimpleFinMockFetch() });
    try {
      const csrf = await h.login();
      const setupToken = Buffer.from(
        'https://bridge.simplefin.org/simplefin/claim/hold-1',
      ).toString('base64');
      await h.client.post('/api/wealth/connections/simplefin/claim', {
        headers: { 'X-CSRF-Token': csrf },
        json: { label: 'SFIN', default_owner: 'joint', setup_token: setupToken },
      });

      const holdingsList = await (
        await h.client.get('/api/wealth/holdings?period=1M&sort=value')
      ).json<WealthHoldingsResponse>();
      assert.equal(holdingsList.holdings.length, 1);
      const syncedHolding = holdingsList.holdings[0]!;
      const accountId = syncedHolding.account_id;

      // Reject deleting synced holding with 400
      const delSynced = await h.client.post(`/api/wealth/holdings/${syncedHolding.id}/delete`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(delSynced.status, 400);

      // Reject tampering market fields on synced holding
      const tamperSynced = await h.client.post(`/api/wealth/holdings/${syncedHolding.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { market_value_cents: 99999999 },
      });
      assert.equal(tamperSynced.status, 400);

      // Override cost basis on synced holding
      const overrideSynced = await h.client.post(
        `/api/wealth/holdings/${syncedHolding.id}/update`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: { cost_basis_mode: 'manual', cost_basis_total_cents: 180_000 },
        },
      );
      assert.equal(overrideSynced.status, 200);
      const { holding: updatedSynced } = await overrideSynced.json<{
        holding: WealthHoldingRecord;
      }>();
      assert.equal(updatedSynced.cost_basis_mode, 'manual');
      assert.equal(updatedSynced.cost_basis_total_cents, 180_000);
      assert.equal(updatedSynced.cost_basis_per_share_cents, 18_000);
      assert.equal(updatedSynced.cost_basis_needs_review, false);

      // Create manual holding
      const createManual = await h.client.post('/api/wealth/holdings/manual', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          account_id: accountId,
          symbol: 'vxus',
          security_name: 'Vanguard Total Intl',
          asset_type: 'etf',
          shares: '20',
          market_value_cents: 120_000,
          cost_basis_total_cents: 100_000,
        },
      });
      assert.equal(createManual.status, 200);
      const { holding: manualHolding } = await createManual.json<{
        holding: WealthHoldingRecord;
      }>();
      assert.equal(manualHolding.source, 'manual');
      assert.equal(manualHolding.symbol, 'VXUS');
      assert.equal(manualHolding.cost_basis_mode, 'manual');

      // Update manual holding
      const updManual = await h.client.post(`/api/wealth/holdings/${manualHolding.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { shares: '25', market_value_cents: 150_000 },
      });
      assert.equal(updManual.status, 200);
      const { holding: manualAfter } = await updManual.json<{ holding: WealthHoldingRecord }>();
      assert.equal(manualAfter.market_value_cents, 150_000);
      assert.equal(manualAfter.shares, '25');

      // Delete manual holding
      const delManual = await h.client.post(`/api/wealth/holdings/${manualHolding.id}/delete`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(delManual.status, 200);

      // Query & update transaction
      const txResp = await h.client.get('/api/wealth/transactions?period=1M&q=Whole');
      assert.equal(txResp.status, 200);
      const txBody = await txResp.json<WealthTransactionsResponse>();
      assert.equal(txBody.transactions.length, 1);
      const tx = txBody.transactions[0]!;

      const updTx = await h.client.post(`/api/wealth/transactions/${tx.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { is_transfer: true, tag: 'household-groceries', tx_type: 'transfer' },
      });
      assert.equal(updTx.status, 200);
      const { transaction: txAfter } = await updTx.json<{ transaction: WealthTransactionRecord }>();
      assert.equal(txAfter.is_transfer, true);
      assert.equal(txAfter.tag, 'household-groceries');
      assert.equal(txAfter.tx_type, 'transfer');
      assert.equal(txAfter.user_edited, true);

      // Verify non-string enum inputs (arrays, numbers, objects) return 400
      for (const badEnumValue of [['user'], 123, {}]) {
        const badOwnerResp = await h.client.post('/api/wealth/accounts/manual', {
          headers: { 'X-CSRF-Token': csrf },
          json: {
            institution: 'Test',
            account_label: 'NonStringEnum',
            owner: badEnumValue,
          },
        });
        assert.equal(badOwnerResp.status, 400);
      }

      const badTxEnum = await h.client.post(`/api/wealth/transactions/${tx.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { tx_type: ['income'] },
      });
      assert.equal(badTxEnum.status, 400);

      const badCostBasisEnum = await h.client.post(
        `/api/wealth/holdings/${syncedHolding.id}/update`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: { cost_basis_mode: ['manual'], cost_basis_total_cents: 10_000 },
        },
      );
      assert.equal(badCostBasisEnum.status, 400);

      const badActionEnum = await h.client.post('/api/wealth/provider-accounts/1/link', {
        headers: { 'X-CSRF-Token': csrf },
        json: { action: ['ignore'] },
      });
      assert.equal(badActionEnum.status, 400);

      // Reject contradictory or provider-only cost basis updates on manual holdings
      const manualNoBasisCreate = await h.client.post('/api/wealth/holdings/manual', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          account_id: accountId,
          symbol: 'BND',
          security_name: 'Vanguard Total Bond',
          asset_type: 'etf',
          shares: '10',
          market_value_cents: 75_000,
        },
      });
      assert.equal(manualNoBasisCreate.status, 200);
      const { holding: manualNoBasis } = await manualNoBasisCreate.json<{
        holding: WealthHoldingRecord;
      }>();
      assert.equal(manualNoBasis.cost_basis_mode, 'unavailable');

      // Setting cost_basis_mode: 'manual' without basis cents when none exist -> 400
      const manualWithoutCents = await h.client.post(
        `/api/wealth/holdings/${manualNoBasis.id}/update`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: { cost_basis_mode: 'manual' },
        },
      );
      assert.equal(manualWithoutCents.status, 400);

      // Provider-only cost_basis_mode values rejected on manual holdings -> 400
      for (const providerMode of ['auto', 'per_share', 'total']) {
        const badMode = await h.client.post(`/api/wealth/holdings/${manualNoBasis.id}/update`, {
          headers: { 'X-CSRF-Token': csrf },
          json: { cost_basis_mode: providerMode },
        });
        assert.equal(badMode.status, 400);
      }

      // Contradictory unavailable + non-null basis cents rejected -> 400
      const contradictory = await h.client.post(`/api/wealth/holdings/${manualNoBasis.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { cost_basis_mode: 'unavailable', cost_basis_total_cents: 10_000 },
      });
      assert.equal(contradictory.status, 400);

      // Valid manual cost basis, then shares update recomputes cost_basis_per_share_cents
      const setManualBasis = await h.client.post(
        `/api/wealth/holdings/${manualNoBasis.id}/update`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: { cost_basis_mode: 'manual', cost_basis_total_cents: 100_000 },
        },
      );
      assert.equal(setManualBasis.status, 200);
      const { holding: withBasis } = await setManualBasis.json<{
        holding: WealthHoldingRecord;
      }>();
      assert.equal(withBasis.cost_basis_per_share_cents, 10_000);

      const updateSharesOnly = await h.client.post(
        `/api/wealth/holdings/${manualNoBasis.id}/update`,
        {
          headers: { 'X-CSRF-Token': csrf },
          json: { shares: '20' },
        },
      );
      assert.equal(updateSharesOnly.status, 200);
      const { holding: afterSharesUpdate } = await updateSharesOnly.json<{
        holding: WealthHoldingRecord;
      }>();
      assert.equal(afterSharesUpdate.cost_basis_total_cents, 100_000);
      assert.equal(afterSharesUpdate.cost_basis_per_share_cents, 5_000);
      assert.equal(afterSharesUpdate.market_price_cents, 3_750);

      // Invalid transaction query params
      assert.equal((await h.client.get('/api/wealth/transactions?limit=9999')).status, 400);
      assert.equal((await h.client.get('/api/wealth/transactions?offset=-1')).status, 400);
    } finally {
      await h.cleanup();
    }
  });

  it('serves wealth and settings/integrations SPA routes with CSP nonce header', async () => {
    const h = await createWealthHarness();
    try {
      for (const spaPath of ['/wealth', '/wealth/accounts/12', '/settings/integrations']) {
        const resp = await h.client.get(spaPath);
        assert.equal(resp.status, 200, `Expected 200 for ${spaPath}`);
        assert.match(resp.headers.get('content-type') ?? '', /^text\/html/i);
        const csp = resp.headers.get('content-security-policy') ?? '';
        const match = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
        assert.ok(match, `Missing CSP nonce header on ${spaPath}`);
        const html = await resp.text();
        assert.ok(html.includes(`content="${match[1]}"`));
        assert.ok(!html.includes('{{CSP_NONCE}}'));

        const postResp = await h.client.post(spaPath, { json: {} });
        assert.equal(postResp.status, 405);
      }
    } finally {
      await h.cleanup();
    }
  });

  it('starts and aborts wealth background sync loop cleanly and redacts thrown secrets', async () => {
    let loopStarted = false;
    let loopAborted = false;
    let resolveAborted!: () => void;
    const abortedPromise = new Promise<void>((resolve) => {
      resolveAborted = resolve;
    });

    const stubService: WealthSyncServicePort = {
      async claimSimplefinToken() {
        throw new SimpleFinUpstreamError(
          `upstream failed for https://u:${TEST_SIMPLEFIN_PASS}@bridge.simplefin.org/simplefin`,
        );
      },
      async registerSnaptradeUser() {
        throw new SecretCryptoError(`bad key ${TEST_ENCRYPTION_KEY_HEX}`);
      },
      async createSnaptradePortalUrl() {
        return { redirectUrl: 'https://app.snaptrade.com/portal' };
      },
      async deleteConnection() {
        return { deleted: true, upstreamDeleted: false };
      },
      async linkProviderAccount() {
        throw new Error('unused');
      },
      async syncAll() {
        return {
          runs: [],
          status: 'success',
          accounts_synced: 0,
          snapshots_written: 0,
          holdings_synced: 0,
          transactions_synced: 0,
          pending_review_count: 0,
          warnings: [],
          errors: [],
        };
      },
      async runBackgroundLoop(signal: AbortSignal) {
        loopStarted = true;
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            loopAborted = true;
            resolveAborted();
            resolve();
            return;
          }
          signal.addEventListener(
            'abort',
            () => {
              loopAborted = true;
              resolveAborted();
              resolve();
            },
            { once: true },
          );
        });
      },
    };

    const h = await createWealthHarness({
      wealthSyncService: stubService,
      startBackgroundSync: true,
    });
    try {
      assert.equal(loopStarted, true);
      const csrf = await h.login();

      const r1 = await h.client.post('/api/wealth/connections/simplefin/claim', {
        headers: { 'X-CSRF-Token': csrf },
        json: { label: 'SFIN', default_owner: 'user', setup_token: 'abc' },
      });
      assert.equal(r1.status, 502);
      assert.ok(!r1.rawText.includes(TEST_SIMPLEFIN_PASS));
      assert.ok(r1.rawText.includes('[REDACTED]'));

      const r2 = await h.client.post('/api/wealth/connections/snaptrade/register', {
        headers: { 'X-CSRF-Token': csrf },
        json: { label: 'ST', default_owner: 'user' },
      });
      assert.equal(r2.status, 503);
      assert.ok(!r2.rawText.includes(TEST_ENCRYPTION_KEY_HEX));
    } finally {
      await h.cleanup();
      if (loopStarted) {
        await abortedPromise;
      }
    }
    assert.equal(loopAborted, true);
  });

  it('supports async sync 202 + /api/wealth/sync/status, rsu_balance_mode, wealth_scope, and /api/wealth/projection', async () => {
    const h = await createWealthHarness();
    try {
      const csrf = await h.login();

      // 1. Create a manual Shareworks equity_plan account and update rsu_balance_mode via wealth-settings
      const createRes = await h.client.post('/api/wealth/accounts/manual', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Shareworks',
          account_label: 'Shareworks Plan',
          owner: 'user',
          tax_wrapper: 'taxable',
          account_subtype: 'equity_plan',
          initial_balance_cents: 10_000_000,
        },
      });
      assert.equal(createRes.status, 200);
      const { account: createdAcct } = await createRes.json<{ account: { id: number } }>();
      const acctId = createdAcct.id;

      const settingsRes = await h.client.post(`/api/wealth/accounts/${acctId}/wealth-settings`, {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          account_subtype: 'rsu_vesting',
          rsu_balance_mode: 'exclude_unvested',
        },
      });
      assert.equal(settingsRes.status, 200);
      const { account: updatedAcct } = await settingsRes.json<{
        account: {
          account_subtype: string;
          rsu_balance_mode: string;
          include_in_net_worth: boolean;
        };
      }>();
      assert.equal(updatedAcct.account_subtype, 'rsu_vesting');
      assert.equal(updatedAcct.rsu_balance_mode, 'exclude_unvested');
      assert.equal(updatedAcct.include_in_net_worth, false);

      // Invalid rsu_balance_mode -> 400
      const badModeRes = await h.client.post(`/api/wealth/accounts/${acctId}/wealth-settings`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { rsu_balance_mode: 'invalid_mode' },
      });
      assert.equal(badModeRes.status, 400);

      // 2. GET /api/wealth/overview?wealth_scope=accessible&deduct_cards_from_accessible=0
      const ovRes = await h.client.get(
        '/api/wealth/overview?wealth_scope=accessible&deduct_cards_from_accessible=0',
      );
      assert.equal(ovRes.status, 200);
      const ovJson = await ovRes.json<{
        wealth_scope: string;
        deduct_cards_from_accessible: boolean;
        wealth_buckets: { total: unknown; accessible: unknown; retirement_long_term: unknown };
      }>();
      assert.equal(ovJson.wealth_scope, 'accessible');
      assert.equal(ovJson.deduct_cards_from_accessible, false);
      assert.ok(ovJson.wealth_buckets.accessible);

      const badScopeRes = await h.client.get('/api/wealth/overview?wealth_scope=bogus');
      assert.equal(badScopeRes.status, 400);

      // 3. GET /api/wealth/projection & validation
      const projRes = await h.client.get(
        '/api/wealth/projection?horizon_years=4&expected_annual_return_pct=7&expense_mode=custom&monthly_expense_cents=500000',
      );
      assert.equal(projRes.status, 200);
      const projJson = await projRes.json<{
        horizon_years: number;
        points: unknown[];
        assumptions: { expense_mode: string; monthly_expense_cents: number };
      }>();
      assert.equal(projJson.horizon_years, 4);
      assert.equal(projJson.points.length, 5);
      assert.equal(projJson.assumptions.expense_mode, 'custom');
      assert.equal(projJson.assumptions.monthly_expense_cents, 500_000);

      const badProjRes = await h.client.get('/api/wealth/projection?horizon_years=99');
      assert.equal(badProjRes.status, 400);

      const methodProjRes = await h.client.post('/api/wealth/projection', {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(methodProjRes.status, 405);

      // 4. Async sync -> 202 + GET /api/wealth/sync/status
      const asyncSyncRes = await h.client.post('/api/wealth/sync', {
        headers: { 'X-CSRF-Token': csrf },
        json: { async: true },
      });
      assert.equal(asyncSyncRes.status, 202);
      const { job_id: jobId } = await asyncSyncRes.json<{ job_id: string }>();
      assert.ok(jobId);

      const statusRes = await h.client.get(
        `/api/wealth/sync/status?job_id=${encodeURIComponent(jobId)}`,
      );
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json<{ job: { job_id: string } | null }>();
      assert.equal(statusJson.job?.job_id, jobId);

      const badStatusRes = await h.client.get('/api/wealth/sync/status?job_id=not-a-uuid');
      assert.equal(badStatusRes.status, 400);

      // 5. SPA route /wealth/projection returns 200 HTML
      const spaRes = await h.client.get('/wealth/projection');
      assert.equal(spaRes.status, 200);
    } finally {
      await h.cleanup();
    }
  });
});
