import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { NextcloudWebDavClient } from '../src/nextcloud-client.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import { normalizeTicker, StockPriceService } from '../src/stock-price-service.js';
import { SyncService } from '../src/sync-service.js';
import { createApp, type WebAppInstance } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { TestClient } from './helpers/test-server.js';

function makeJsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  });
}

function makeYahooLivePayload(opts: {
  symbol: string;
  price: number;
  previousClose?: number;
  currency?: string;
  marketTime?: number;
}) {
  return {
    chart: {
      result: [
        {
          meta: {
            symbol: opts.symbol,
            currency: opts.currency ?? 'USD',
            regularMarketPrice: opts.price,
            chartPreviousClose: opts.previousClose ?? 180.0,
            regularMarketTime: opts.marketTime ?? 1768420800,
          },
          timestamp: [opts.marketTime ?? 1768420800],
          indicators: {
            quote: [{ close: [opts.price] }],
          },
        },
      ],
      error: null,
    },
  };
}

interface RouteHarness {
  dir: string;
  db: FakeDatabase;
  instance: WebAppInstance;
  client: TestClient;
  adminPassword: string;
  close(): Promise<void>;
}

async function createRouteHarness(opts?: {
  stockPriceEnabled?: boolean;
  fetchFn?: typeof fetch;
}): Promise<RouteHarness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-rsu-price-test-'));
  const cacheDir = path.join(dir, 'cache');
  const staticDir = path.join(dir, 'static');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(path.join(staticDir, 'index.html'), '<html><body>ok</body></html>', 'utf8');

  const adminPassword = 'StrongAdminPassword!123';
  const db = new FakeDatabase();
  await db.ensureAdminUser('admin', await hashPassword(adminPassword));

  const stockPriceEnabled = opts?.stockPriceEnabled ?? true;
  const config = loadConfig({
    DATABASE_HOST: 'localhost',
    DATABASE_USER: 'app',
    DATABASE_NAME: 'tax_estimator',
    DATABASE_PASSWORD: 'dbsecret',
    NEXTCLOUD_URL: 'https://nc.example.com',
    NEXTCLOUD_USERNAME: 'taxuser',
    NEXTCLOUD_APP_PASSWORD: 'nc-app-password',
    NEXTCLOUD_TAX_PATH: '/Taxes',
    ALLOW_INSECURE_TEST_COOKIES: '1',
    CACHE_DIR: cacheDir,
    LISTEN_HOST: '127.0.0.1',
    LISTEN_PORT: '8080',
    SECURE_COOKIES: '0',
    APP_ORIGIN: 'http://127.0.0.1:8080',
    STOCK_PRICE_ENABLED: stockPriceEnabled ? 'true' : 'false',
  });

  const pdfCache = new SafePdfCache(cacheDir);
  const ncClient = new NextcloudWebDavClient(
    config.nextcloudUrl,
    config.nextcloudUsername,
    config.nextcloudAppPassword,
    config.nextcloudTaxPath,
  );
  const syncService = new SyncService(db, ncClient, pdfCache);
  const stockPriceService = new StockPriceService(db, {
    enabled: config.stockPriceEnabled ?? true,
    fetchFn: opts?.fetchFn,
  });

  const instance = createApp({
    config,
    db,
    syncService,
    pdfCache,
    nextcloudClient: ncClient,
    stockPriceService,
    staticDir,
    startBackgroundSync: false,
    logError: () => {},
  });
  const client = await TestClient.create(instance.app);

  return {
    dir,
    db,
    instance,
    client,
    adminPassword,
    async close() {
      await client.close();
      await instance.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function loginAdmin(h: RouteHarness): Promise<string> {
  const resp = await h.client.post('/api/auth/login', {
    json: { username: 'admin', password: h.adminPassword },
  });
  assert.equal(resp.status, 200);
  const body = await resp.json<{ csrf_token: string }>();
  assert.ok(body.csrf_token);
  return body.csrf_token;
}

describe('normalizeTicker', () => {
  it('accepts valid stock ticker symbols and normalizes case/whitespace', () => {
    assert.equal(normalizeTicker('GOOG'), 'GOOG');
    assert.equal(normalizeTicker(' goog '), 'GOOG');
    assert.equal(normalizeTicker('BRK.B'), 'BRK.B');
    assert.equal(normalizeTicker('brk-b'), 'BRK-B');
    assert.equal(normalizeTicker('A'), 'A');
    assert.equal(normalizeTicker('ABCDE'), 'ABCDE');
    assert.equal(normalizeTicker('RDS.AB'), 'RDS.AB');
  });

  it('rejects SSRF payloads, path traversal, query params, URLs, control chars, and invalid symbols', () => {
    const invalidInputs: unknown[] = [
      '../etc',
      'GOOG?x=1',
      'GOOG#frag',
      'http://evil',
      'https://evil.com/AAPL',
      'GOOG/../../etc/passwd',
      'GO OG',
      '',
      '   ',
      'ABCDEF',
      'BRK.BCD',
      'GOOG\n',
      'GOOG\r\nX-Test: 1',
      'GOOG\x00',
      '1234',
      '.AAPL',
      'AAPL.',
      null,
      undefined,
      123,
      {},
    ];
    for (const raw of invalidInputs) {
      assert.throws(
        () => normalizeTicker(raw),
        Error,
        `Expected normalizeTicker(${JSON.stringify(raw)}) to throw`,
      );
    }
  });
});

describe('Config STOCK_PRICE_ENABLED', () => {
  const baseEnv = {
    DATABASE_HOST: 'postgres',
    DATABASE_NAME: 'w2fu',
    DATABASE_USER: 'w2fu_app',
    DATABASE_PASSWORD: 'strong-db-password',
    NEXTCLOUD_URL: 'https://nextcloud.example.com',
    NEXTCLOUD_USERNAME: 'alice',
    NEXTCLOUD_APP_PASSWORD: 'app-pw',
  };

  it('defaults stockPriceEnabled to true and parses boolean overrides', () => {
    assert.equal(loadConfig(baseEnv).stockPriceEnabled, true);
    assert.equal(loadConfig({ ...baseEnv, STOCK_PRICE_ENABLED: 'false' }).stockPriceEnabled, false);
    assert.equal(loadConfig({ ...baseEnv, STOCK_PRICE_ENABLED: '0' }).stockPriceEnabled, false);
    assert.equal(loadConfig({ ...baseEnv, STOCK_PRICE_ENABLED: '1' }).stockPriceEnabled, true);
    assert.throws(() => loadConfig({ ...baseEnv, STOCK_PRICE_ENABLED: 'maybe' }), Error);
  });
});

describe('StockPriceService', () => {
  it('fetches live quote, rounds cents, caches in-memory and app_settings, and respects forceRefresh', async () => {
    const db = new FakeDatabase();
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      return makeJsonResponse(
        makeYahooLivePayload({
          symbol: 'GOOG',
          price: 192.456,
          previousClose: 190.12,
          currency: 'USD',
          marketTime: 1768420800,
        }),
      );
    };

    const service = new StockPriceService(db, { fetchFn, cacheTtlMs: 60_000 });
    const quote1 = await service.fetchQuote('goog');

    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]?.url,
      'https://query1.finance.yahoo.com/v8/finance/chart/GOOG?interval=1d&range=5d',
    );
    assert.equal(calls[0]?.init?.redirect, 'manual');
    assert.equal(quote1.ticker, 'GOOG');
    assert.equal(quote1.price_cents, 19246);
    assert.equal(quote1.previous_close_cents, 19012);
    assert.equal(quote1.currency, 'USD');
    assert.equal(quote1.market_time, new Date(1768420800 * 1000).toISOString());
    assert.equal(quote1.source, 'yahoo_finance');
    assert.ok(Date.parse(quote1.fetched_at) > 0);

    // Cache hit within TTL — no extra network call
    const quote2 = await service.fetchQuote('GOOG');
    assert.equal(calls.length, 1);
    assert.equal(quote2.price_cents, 19246);

    // Persisted to app_settings under stock_price_cache
    const setting = await db.getAppSetting('stock_price_cache');
    assert.ok(setting && typeof setting === 'object');

    // Fresh service instance hydrates from app_settings
    let coldFetchCount = 0;
    const service2 = new StockPriceService(db, {
      fetchFn: async () => {
        coldFetchCount += 1;
        return makeJsonResponse(makeYahooLivePayload({ symbol: 'GOOG', price: 200.0 }));
      },
      cacheTtlMs: 60_000,
    });
    const cached = await service2.getCachedQuotes(['GOOG']);
    assert.equal(cached.GOOG?.price_cents, 19246);
    const hydratedQuote = await service2.fetchQuote('GOOG');
    assert.equal(hydratedQuote.price_cents, 19246);
    assert.equal(coldFetchCount, 0);

    // forceRefresh bypasses cache
    const forced = await service2.fetchQuote('GOOG', { forceRefresh: true });
    assert.equal(coldFetchCount, 1);
    assert.equal(forced.price_cents, 20000);
  });

  it('falls back from query1 to query2 on HTTP 503', async () => {
    const db = new FakeDatabase();
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith('https://query1.finance.yahoo.com/')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return makeJsonResponse(makeYahooLivePayload({ symbol: 'AAPL', price: 235.5 }));
    };

    const service = new StockPriceService(db, { fetchFn });
    const quote = await service.fetchQuote('AAPL');
    assert.equal(urls.length, 2);
    assert.ok(urls[0]?.startsWith('https://query1.finance.yahoo.com/'));
    assert.ok(urls[1]?.startsWith('https://query2.finance.yahoo.com/'));
    assert.equal(quote.price_cents, 23550);
  });

  it('fetches historical date quote selecting closest prior trading day <= date without overwriting live cache', async () => {
    const db = new FakeDatabase();
    const urls: string[] = [];
    const tsThu = Math.floor(Date.parse('2026-03-12T20:00:00Z') / 1000);
    const tsFri = Math.floor(Date.parse('2026-03-13T20:00:00Z') / 1000);
    const tsMon = Math.floor(Date.parse('2026-03-16T20:00:00Z') / 1000);

    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('period1=')) {
        return makeJsonResponse({
          chart: {
            result: [
              {
                meta: {
                  symbol: 'GOOG',
                  currency: 'USD',
                  chartPreviousClose: 170.0,
                },
                timestamp: [tsThu, tsFri, tsMon],
                indicators: {
                  quote: [{ close: [172.1, 175.42, 181.0] }],
                },
              },
            ],
            error: null,
          },
        });
      }
      return makeJsonResponse(makeYahooLivePayload({ symbol: 'GOOG', price: 199.0 }));
    };

    const service = new StockPriceService(db, { fetchFn });
    await service.fetchQuote('GOOG');

    // 2026-03-15 is Sunday -> should match Friday 2026-03-13 ($175.42)
    const hist = await service.fetchQuote('GOOG', { date: '2026-03-15' });
    assert.equal(hist.ticker, 'GOOG');
    assert.equal(hist.price_cents, 17542);
    assert.equal(hist.as_of_date, '2026-03-13');
    assert.equal(hist.previous_close_cents, 17210);
    assert.ok(urls[1]?.includes('period1='));
    assert.ok(urls[1]?.includes('period2='));

    // Live cache remains $199.00
    const cached = await service.getCachedQuotes(['GOOG']);
    assert.equal(cached.GOOG?.price_cents, 19900);
  });

  it('rejects redirects (302), non-positive prices, oversized responses, and disabled service', async () => {
    const db = new FakeDatabase();

    const redirectService = new StockPriceService(db, {
      fetchFn: async () =>
        new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }),
    });
    await assert.rejects(() => redirectService.fetchQuote('GOOG'), /redirect/i);

    const nonPositiveService = new StockPriceService(db, {
      fetchFn: async () => makeJsonResponse(makeYahooLivePayload({ symbol: 'GOOG', price: 0 })),
    });
    await assert.rejects(() => nonPositiveService.fetchQuote('GOOG'), /price/i);

    const negativeService = new StockPriceService(db, {
      fetchFn: async () => makeJsonResponse(makeYahooLivePayload({ symbol: 'GOOG', price: -12 })),
    });
    await assert.rejects(() => negativeService.fetchQuote('GOOG'), /price/i);

    const oversizedPayload = 'x'.repeat(600 * 1024);
    const oversizedService = new StockPriceService(db, {
      fetchFn: async () =>
        new Response(oversizedPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    await assert.rejects(() => oversizedService.fetchQuote('GOOG'), /size|limit/i);

    const disabledService = new StockPriceService(db, { enabled: false });
    await assert.rejects(
      () => disabledService.fetchQuote('GOOG'),
      /Stock price lookup is disabled by configuration/,
    );
    await assert.rejects(
      () => disabledService.refreshQuotes(['GOOG']),
      /Stock price lookup is disabled by configuration/,
    );
  });

  it('supports partial failures and deduplication in refreshQuotes', async () => {
    const db = new FakeDatabase();
    let fetchCount = 0;
    const fetchFn: typeof fetch = async (input) => {
      fetchCount += 1;
      const url = String(input);
      if (url.includes('/GOOG?')) {
        return makeJsonResponse(makeYahooLivePayload({ symbol: 'GOOG', price: 195.25 }));
      }
      if (url.includes('/MSFT?')) {
        return makeJsonResponse(makeYahooLivePayload({ symbol: 'MSFT', price: 420.5 }));
      }
      return new Response('Not Found', { status: 404 });
    };

    const service = new StockPriceService(db, { fetchFn });
    const result = await service.refreshQuotes(['goog', 'GOOG', 'NOPE', '../bad', 'MSFT'], {
      forceRefresh: true,
    });

    assert.equal(fetchCount, 3); // GOOG (deduped), NOPE, MSFT
    assert.equal(result.quotes.GOOG?.price_cents, 19525);
    assert.equal(result.quotes.MSFT?.price_cents, 42050);
    assert.equal(result.errors.length, 2);
    assert.ok(result.errors.some((e) => e.ticker === 'NOPE'));
    assert.ok(result.errors.some((e) => e.ticker === '../bad'));
  });
});

describe('RSU Stock Price API Routes', () => {
  it('supports GET /api/rsu/prices, POST /api/rsu/prices/refresh (updating grants), and POST /api/rsu/prices/quote', async () => {
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/GOOG?') && url.includes('period1=')) {
        const ts = Math.floor(Date.parse('2026-02-13T20:00:00Z') / 1000);
        return makeJsonResponse({
          chart: {
            result: [
              {
                meta: { symbol: 'GOOG', currency: 'USD' },
                timestamp: [ts],
                indicators: { quote: [{ close: [188.75] }] },
              },
            ],
            error: null,
          },
        });
      }
      if (url.includes('/GOOG?')) {
        return makeJsonResponse(makeYahooLivePayload({ symbol: 'GOOG', price: 196.4 }));
      }
      if (url.includes('/NVDA?')) {
        return makeJsonResponse(makeYahooLivePayload({ symbol: 'NVDA', price: 141.2 }));
      }
      return new Response('internal upstream traceback secret-host:9999', { status: 404 });
    };

    const h = await createRouteHarness({ fetchFn });
    try {
      // Seed grants
      const g1 = await h.db.upsertRsuGrant({
        grant_label: 'G-2026-1',
        ticker: 'GOOG',
        owner: 'user',
        employer: 'Alphabet',
        assumed_share_price_cents: 15000,
      });
      const g2 = await h.db.upsertRsuGrant({
        grant_label: 'G-2026-2',
        ticker: 'NVDA',
        owner: 'spouse',
        employer: 'Nvidia',
        assumed_share_price_cents: 10000,
      });

      const csrf = await loginAdmin(h);

      // Initially empty cache
      const initialPrices = await h.client.get('/api/rsu/prices');
      assert.equal(initialPrices.status, 200);
      const initialBody = await initialPrices.json<{
        stock_price_enabled: boolean;
        quotes: Record<string, unknown>;
      }>();
      assert.equal(initialBody.stock_price_enabled, true);
      assert.deepEqual(initialBody.quotes, {});

      // Refresh all grants (empty body allowed)
      const refreshResp = await h.client.post('/api/rsu/prices/refresh', {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(refreshResp.status, 200);
      const refreshBody = await refreshResp.json<{
        stock_price_enabled: boolean;
        quotes: Record<string, { price_cents: number }>;
        updated_grant_ids: number[];
        errors: { ticker: string; error: string }[];
      }>();
      assert.equal(refreshBody.stock_price_enabled, true);
      assert.equal(refreshBody.quotes.GOOG?.price_cents, 19640);
      assert.equal(refreshBody.quotes.NVDA?.price_cents, 14120);
      assert.deepEqual(refreshBody.updated_grant_ids.sort(), [g1.id, g2.id].sort());
      assert.deepEqual(refreshBody.errors, []);

      // Verify DB grants assumed_share_price_cents were updated
      const updatedG1 = await h.db.getRsuGrant(g1.id);
      const updatedG2 = await h.db.getRsuGrant(g2.id);
      assert.equal(updatedG1?.assumed_share_price_cents, 19640);
      assert.equal(updatedG2?.assumed_share_price_cents, 14120);

      // GET /api/rsu/prices now returns cached quotes
      const cachedResp = await h.client.get('/api/rsu/prices');
      assert.equal(cachedResp.status, 200);
      const cachedBody = await cachedResp.json<{
        quotes: Record<string, { price_cents: number }>;
      }>();
      assert.equal(cachedBody.quotes.GOOG?.price_cents, 19640);
      assert.equal(cachedBody.quotes.NVDA?.price_cents, 14120);

      // Single quote (live & historical)
      const singleResp = await h.client.post('/api/rsu/prices/quote', {
        headers: { 'X-CSRF-Token': csrf },
        json: { ticker: 'GOOG', date: '2026-02-15' },
      });
      assert.equal(singleResp.status, 200);
      const singleBody = await singleResp.json<{
        stock_price_enabled: boolean;
        quote: { price_cents: number; as_of_date: string };
      }>();
      assert.equal(singleBody.stock_price_enabled, true);
      assert.equal(singleBody.quote.price_cents, 18875);
      assert.equal(singleBody.quote.as_of_date, '2026-02-13');

      // Invalid ticker -> 400
      const badTickerResp = await h.client.post('/api/rsu/prices/quote', {
        headers: { 'X-CSRF-Token': csrf },
        json: { ticker: 'http://evil/x' },
      });
      assert.equal(badTickerResp.status, 400);

      // Invalid date -> 400
      const badDateResp = await h.client.post('/api/rsu/prices/quote', {
        headers: { 'X-CSRF-Token': csrf },
        json: { ticker: 'GOOG', date: '2026-02-30' },
      });
      assert.equal(badDateResp.status, 400);

      // Upstream error -> 502 and does not leak raw upstream body
      const upstreamErrResp = await h.client.post('/api/rsu/prices/quote', {
        headers: { 'X-CSRF-Token': csrf },
        json: { ticker: 'ZZZZ' },
      });
      assert.equal(upstreamErrResp.status, 502);
      const upstreamErrText = await upstreamErrResp.text();
      assert.equal(upstreamErrText.includes('secret-host'), false);
    } finally {
      await h.close();
    }
  });

  it('enforces auth (401), CSRF (403), HTTP methods (405), and disabled mode (503)', async () => {
    const h = await createRouteHarness({ stockPriceEnabled: false });
    try {
      // Unauthenticated requests -> 401
      assert.equal((await h.client.get('/api/rsu/prices')).status, 401);
      assert.equal((await h.client.post('/api/rsu/prices/refresh', { json: {} })).status, 401);
      assert.equal(
        (await h.client.post('/api/rsu/prices/quote', { json: { ticker: 'GOOG' } })).status,
        401,
      );

      const csrf = await loginAdmin(h);

      // Missing CSRF on POST -> 403
      assert.equal((await h.client.post('/api/rsu/prices/refresh', { json: {} })).status, 403);
      assert.equal(
        (await h.client.post('/api/rsu/prices/quote', { json: { ticker: 'GOOG' } })).status,
        403,
      );

      // Method enforcement -> 405
      assert.equal(
        (await h.client.post('/api/rsu/prices', { headers: { 'X-CSRF-Token': csrf }, json: {} }))
          .status,
        405,
      );
      assert.equal((await h.client.get('/api/rsu/prices/refresh')).status, 405);
      assert.equal((await h.client.get('/api/rsu/prices/quote')).status, 405);

      // Disabled mode behavior
      const getResp = await h.client.get('/api/rsu/prices');
      assert.equal(getResp.status, 200);
      const getBody = await getResp.json<{ stock_price_enabled: boolean }>();
      assert.equal(getBody.stock_price_enabled, false);

      const refreshDisabled = await h.client.post('/api/rsu/prices/refresh', {
        headers: { 'X-CSRF-Token': csrf },
        json: {},
      });
      assert.equal(refreshDisabled.status, 503);
      assert.match(await refreshDisabled.text(), /Stock price lookup is disabled by configuration/);

      const quoteDisabled = await h.client.post('/api/rsu/prices/quote', {
        headers: { 'X-CSRF-Token': csrf },
        json: { ticker: 'GOOG' },
      });
      assert.equal(quoteDisabled.status, 503);
      assert.match(await quoteDisabled.text(), /Stock price lookup is disabled by configuration/);
    } finally {
      await h.close();
    }
  });
});

function makeYahooSeriesPayload(opts: {
  symbol: string;
  points: { date: string; close: number | null }[];
  currency?: string;
  regularMarketPrice?: number;
  previousClose?: number;
  chartPreviousClose?: number;
  regularMarketTime?: number;
  useAdjCloseOnly?: boolean;
}) {
  const timestamps = opts.points.map((p) => Math.floor(Date.parse(`${p.date}T20:00:00Z`) / 1000));
  const closes = opts.points.map((p) => p.close);
  return {
    chart: {
      result: [
        {
          meta: {
            symbol: opts.symbol,
            currency: opts.currency ?? 'USD',
            ...(opts.regularMarketPrice !== undefined
              ? { regularMarketPrice: opts.regularMarketPrice }
              : {}),
            ...(opts.previousClose !== undefined ? { previousClose: opts.previousClose } : {}),
            ...(opts.chartPreviousClose !== undefined
              ? { chartPreviousClose: opts.chartPreviousClose }
              : {}),
            ...(opts.regularMarketTime !== undefined
              ? { regularMarketTime: opts.regularMarketTime }
              : {}),
          },
          timestamp: timestamps,
          indicators: opts.useAdjCloseOnly
            ? { quote: [{}], adjclose: [{ adjclose: closes }] }
            : { quote: [{ close: closes }] },
        },
      ],
      error: null,
    },
  };
}

describe('StockPriceService historical series & period returns', () => {
  it('fetches 1y daily closes, caches in app_settings (24h TTL), skips invalid tickers, and handles disabled mode', async () => {
    const db = new FakeDatabase();
    let nowMs = Date.parse('2026-12-28T18:00:00Z');
    const calls: string[] = [];

    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/AAPL?')) {
        return makeJsonResponse(
          makeYahooSeriesPayload({
            symbol: 'AAPL',
            currency: 'USD',
            chartPreviousClose: 100.0, // 1y ago close — must NOT be used as yesterday's close
            regularMarketPrice: 200.0,
            regularMarketTime: Math.floor(Date.parse('2026-12-28T18:00:00Z') / 1000),
            points: [
              { date: '2025-12-29', close: 100.0 },
              { date: '2026-11-27', close: 160.0 },
              { date: '2026-12-18', close: 180.0 },
              { date: '2026-12-23', close: null },
              { date: '2026-12-24', close: 196.0 },
              { date: '2026-12-28', close: 200.0 },
            ],
          }),
        );
      }
      if (url.includes('/VTI?')) {
        return makeJsonResponse(
          makeYahooSeriesPayload({
            symbol: 'VTI',
            useAdjCloseOnly: true,
            points: [
              { date: '2025-12-29', close: 250.0 },
              { date: '2026-12-28', close: 300.0 },
            ],
          }),
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const service = new StockPriceService(db, { fetchFn, now: () => nowMs });
    const series = await service.getHistoricalSeries(['aapl', 'AAPL', '../bad', 'VTI', 'NOPE']);

    assert.equal(calls.length, 3); // AAPL (deduped), VTI, NOPE
    assert.ok(calls[0]?.includes('range=1y&interval=1d'));
    assert.ok(series.AAPL);
    assert.equal(series.AAPL.ticker, 'AAPL');
    assert.equal(series.AAPL.currency, 'USD');
    assert.equal(series.AAPL.points.length, 5); // null gap skipped
    assert.equal(series.AAPL.points[0]?.close_cents, 10000);
    assert.equal(series.AAPL.points[4]?.close_cents, 20000);
    assert.equal(series.VTI?.points[1]?.close_cents, 30000);
    assert.equal(series.NOPE, undefined);

    // Cached in app_settings under stock_history_cache
    const persisted = await db.getAppSetting('stock_history_cache');
    assert.ok(persisted && typeof persisted === 'object');

    // Fresh service instance within 24h TTL uses persisted cache with 0 network calls
    let coldCalls = 0;
    const service2 = new StockPriceService(db, {
      fetchFn: async () => {
        coldCalls += 1;
        return makeJsonResponse(
          makeYahooSeriesPayload({
            symbol: 'AAPL',
            points: [{ date: '2026-12-28', close: 210.0 }],
          }),
        );
      },
      now: () => nowMs + 23 * 60 * 60 * 1000,
    });
    const hydrated = await service2.getHistoricalSeries(['AAPL']);
    assert.equal(coldCalls, 0);
    assert.equal(hydrated.AAPL?.points[4]?.close_cents, 20000);

    // After 24h TTL, historical series refreshes
    nowMs += 25 * 60 * 60 * 1000;
    const service3 = new StockPriceService(db, { fetchFn, now: () => nowMs });
    await service3.getHistoricalSeries(['AAPL']);
    assert.equal(calls.length, 4);

    // forceRefresh bypasses TTL
    await service3.getHistoricalSeries(['AAPL'], { forceRefresh: true });
    assert.equal(calls.length, 5);

    // Disabled service returns empty maps without throwing
    const disabled = new StockPriceService(db, { enabled: false });
    assert.deepEqual(await disabled.getHistoricalSeries(['AAPL']), {});
    assert.deepEqual(await disabled.getPeriodReturns(['AAPL']), {});
  });

  it('computes exact 1D/1W/1M/1Y returns, respects 15-min live TTL vs 24h history TTL, and marks failures unavailable', async () => {
    const db = new FakeDatabase();
    let nowMs = Date.parse('2026-12-28T18:00:00Z');
    const calls: string[] = [];

    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/AAPL?') && url.includes('range=1y')) {
        return makeJsonResponse(
          makeYahooSeriesPayload({
            symbol: 'AAPL',
            currency: 'USD',
            chartPreviousClose: 100.0,
            regularMarketPrice: 200.0,
            regularMarketTime: Math.floor(Date.parse('2026-12-28T18:00:00Z') / 1000),
            points: [
              { date: '2025-12-29', close: 100.0 }, // 364d ago (weekend fallback for 365d)
              { date: '2026-11-27', close: 160.0 }, // <= 2026-11-28 (1M)
              { date: '2026-12-18', close: 180.0 }, // <= 2026-12-21 (1W)
              { date: '2026-12-24', close: 196.0 }, // prior close (1D)
              { date: '2026-12-28', close: 200.0 },
            ],
          }),
        );
      }
      if (url.includes('/AAPL?') && url.includes('range=5d')) {
        return makeJsonResponse(
          makeYahooLivePayload({
            symbol: 'AAPL',
            price: 204.0,
            previousClose: 196.0,
            marketTime: Math.floor(Date.parse('2026-12-28T18:20:00Z') / 1000),
          }),
        );
      }
      if (url.includes('/NP?') && url.includes('range=1y')) {
        return makeJsonResponse(
          makeYahooSeriesPayload({
            symbol: 'NP',
            points: [
              { date: '2026-12-10', close: 50.0 },
              { date: '2026-12-21', close: 55.0 },
              { date: '2026-12-24', close: 58.0 },
              { date: '2026-12-28', close: 60.0 },
            ],
          }),
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const service = new StockPriceService(db, { fetchFn, now: () => nowMs });
    const returns1 = await service.getPeriodReturns(['AAPL', 'NP', 'ZZZZ', '../bad']);

    // AAPL exact returns
    assert.equal(returns1.AAPL?.current_price_cents, 20000);
    assert.equal(returns1.AAPL?.source, 'yahoo');
    assert.equal(returns1.AAPL?.as_of_date, '2026-12-28');
    assert.equal(returns1.AAPL?.change_1d_cents, 400);
    assert.equal(returns1.AAPL?.change_1d_pct, 2.04); // 4 / 196 * 100
    assert.equal(returns1.AAPL?.change_1w_cents, 2000);
    assert.equal(returns1.AAPL?.change_1w_pct, 11.11); // 20 / 180 * 100
    assert.equal(returns1.AAPL?.change_1m_cents, 4000);
    assert.equal(returns1.AAPL?.change_1m_pct, 25); // 40 / 160 * 100
    assert.equal(returns1.AAPL?.change_1y_cents, 10000);
    assert.equal(returns1.AAPL?.change_1y_pct, 100); // 100 / 100 * 100
    assert.deepEqual(returns1.AAPL?.reference_prices, {
      '1D': 19600,
      '1W': 18000,
      '1M': 16000,
      '1Y': 10000,
    });

    // Live cache previous_close_cents must use prior close (19600), NOT 1y chartPreviousClose (10000)
    const liveCached = await service.getCachedQuotes(['AAPL']);
    assert.equal(liveCached.AAPL?.previous_close_cents, 19600);

    // Recent IPO has 1D and 1W, null for 1M and 1Y
    assert.equal(returns1.NP?.change_1d_cents, 200);
    assert.equal(returns1.NP?.change_1w_cents, 500);
    assert.equal(returns1.NP?.change_1m_cents, null);
    assert.equal(returns1.NP?.change_1y_cents, null);

    // Unknown valid ticker returns unavailable; invalid ticker is omitted
    assert.equal(returns1.ZZZZ?.source, 'unavailable');
    assert.equal(returns1.ZZZZ?.current_price_cents, null);
    assert.equal(returns1['../bad'], undefined);

    // Within 15-min live TTL: 0 additional calls
    const callCountAfterInitial = calls.length;
    nowMs += 10 * 60 * 1000;
    const returns2 = await service.getPeriodReturns(['AAPL']);
    assert.equal(calls.length, callCountAfterInitial);
    assert.equal(returns2.AAPL?.source, 'cache');
    assert.equal(returns2.AAPL?.current_price_cents, 20000);

    // At +20 min (> 15-min live TTL, < 24h history TTL): refreshes ONLY range=5d live quote
    nowMs += 10 * 60 * 1000;
    const returns3 = await service.getPeriodReturns(['AAPL']);
    assert.equal(calls.length, callCountAfterInitial + 1);
    assert.ok(calls.at(-1)?.includes('range=5d'));
    assert.equal(returns3.AAPL?.current_price_cents, 20400);
    assert.equal(returns3.AAPL?.change_1d_cents, 800); // 204 - 196
    assert.equal(returns3.AAPL?.change_1y_cents, 10400); // 204 - 100
  });
});
