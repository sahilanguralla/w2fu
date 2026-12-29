import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  SnapTradeClient,
  SnapTradeConfigError,
  SnapTradeUpstreamError,
  canonicalizeJson,
  isSnapTradePersonalKeyError,
  signSnapTradeRequest,
} from '../src/wealth/snaptrade-client.js';

function makeJsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  });
}

describe('canonicalizeJson & signSnapTradeRequest', () => {
  it('recursively sorts object keys and omits whitespace like compact JSON', () => {
    const input = {
      z: 1,
      a: { d: true, b: [3, { y: 'hi', x: null }, 1] },
      m: undefined,
    };
    assert.equal(canonicalizeJson(input), '{"a":{"b":[3,{"x":null,"y":"hi"},1],"d":true},"z":1}');
  });

  it('produces exact Base64 HMAC-SHA256 digest for GET (content: null)', () => {
    const consumerKey = 'test-consumer-key-xyz';
    const path = '/api/v1/accounts';
    const query = 'clientId=CLIENT_1&timestamp=1735000000&userId=u1&userSecret=sec1';

    const expectedPayload = `{"content":null,"path":"${path}","query":"${query}"}`;
    const expectedSig = createHmac('sha256', consumerKey)
      .update(expectedPayload, 'utf8')
      .digest('base64');

    const actualSig = signSnapTradeRequest({
      consumerKey,
      path,
      query,
      content: null,
    });

    assert.equal(actualSig, expectedSig);
  });

  it('produces exact Base64 HMAC-SHA256 digest for POST with nested unsorted body', () => {
    const consumerKey = 'consumer-secret-abc';
    const path = '/api/v1/snapTrade/login';
    const query = 'clientId=CID&timestamp=1735000100&userId=u1&userSecret=sec1';
    const content = {
      customRedirect: 'https://w2fu.example.com/settings/integrations',
      connectionType: 'read',
      nested: { zKey: 2, aKey: 1 },
    };

    const expectedPayload =
      '{"content":{"connectionType":"read","customRedirect":"https://w2fu.example.com/settings/integrations","nested":{"aKey":1,"zKey":2}},"path":"/api/v1/snapTrade/login","query":"clientId=CID&timestamp=1735000100&userId=u1&userSecret=sec1"}';
    const expectedSig = createHmac('sha256', consumerKey)
      .update(expectedPayload, 'utf8')
      .digest('base64');

    const actualSig = signSnapTradeRequest({
      consumerKey,
      path,
      query,
      content,
    });

    assert.equal(actualSig, expectedSig);
  });
});

describe('SnapTradeClient configuration validation', () => {
  it('rejects missing clientId/consumerKey and non-HTTPS non-loopback baseUrl', () => {
    assert.throws(
      () => new SnapTradeClient({ clientId: '', consumerKey: 'secret' }),
      SnapTradeConfigError,
    );
    assert.throws(
      () => new SnapTradeClient({ clientId: 'cid', consumerKey: '  ' }),
      SnapTradeConfigError,
    );
    assert.throws(
      () =>
        new SnapTradeClient({
          clientId: 'cid',
          consumerKey: 'secret',
          baseUrl: 'http://api.snaptrade.com',
        }),
      SnapTradeConfigError,
    );
    assert.throws(
      () =>
        new SnapTradeClient({
          clientId: 'cid',
          consumerKey: 'secret',
          baseUrl: 'https://user:pass@api.snaptrade.com',
        }),
      SnapTradeConfigError,
    );
  });

  it('rejects dot-segment accountId values "." and ".." without calling fetch', async () => {
    let fetchCalled = false;
    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey: 'CKEY',
      pacingDelayMs: 0,
      fetchFn: async () => {
        fetchCalled = true;
        return makeJsonResponse([]);
      },
    });

    for (const badId of ['.', '..', ' . ', ' .. ']) {
      await assert.rejects(
        () => client.getAccountBalances('u1', 'sec1', badId),
        SnapTradeConfigError,
      );
      await assert.rejects(
        () => client.getAccountPositions('u1', 'sec1', badId),
        SnapTradeConfigError,
      );
      await assert.rejects(
        () => client.getAccountActivities('u1', 'sec1', badId),
        SnapTradeConfigError,
      );
    }
    assert.equal(fetchCalled, false);
  });
});

describe('SnapTradeClient user lifecycle & portal', () => {
  it('registers a user via POST /api/v1/snapTrade/registerUser with valid Signature header', async () => {
    const calls: { url: string; method?: string; headers: Headers; body: string }[] = [];
    const client = new SnapTradeClient({
      clientId: 'CID-1',
      consumerKey: 'CKEY-1',
      pacingDelayMs: 0,
      fetchFn: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method,
          headers: new Headers(init?.headers),
          body: String(init?.body ?? ''),
        });
        return makeJsonResponse({ userId: 'w2fu-user-1', userSecret: 'u-secret-999' });
      },
    });

    const registered = await client.registerUser('w2fu-user-1');
    assert.deepEqual(registered, { userId: 'w2fu-user-1', userSecret: 'u-secret-999' });
    assert.equal(calls.length, 1);

    const parsedUrl = new URL(calls[0]!.url);
    assert.equal(parsedUrl.origin, 'https://api.snaptrade.com');
    assert.equal(parsedUrl.pathname, '/api/v1/snapTrade/registerUser');
    assert.equal(parsedUrl.searchParams.get('clientId'), 'CID-1');
    assert.ok(parsedUrl.searchParams.get('timestamp'));
    assert.equal(calls[0]!.method, 'POST');

    const expectedSig = signSnapTradeRequest({
      consumerKey: 'CKEY-1',
      path: parsedUrl.pathname,
      query: parsedUrl.search.slice(1),
      content: { userId: 'w2fu-user-1' },
    });
    assert.equal(calls[0]!.headers.get('signature'), expectedSig);
  });

  it('createConnectionPortalUrl always sends connectionType: "read" (never "trade")', async () => {
    const capturedBodies: unknown[] = [];
    const client = new SnapTradeClient({
      clientId: 'CID-1',
      consumerKey: 'CKEY-1',
      pacingDelayMs: 0,
      fetchFn: async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return makeJsonResponse({
          redirectURI: 'https://app.snaptrade.com/snapTrade/redeemToken?token=abc',
        });
      },
    });

    const portalUrl = await client.createConnectionPortalUrl('u1', 'sec1', {
      customRedirect: 'https://w2fu.example.com/settings/integrations',
    });
    assert.equal(portalUrl, 'https://app.snaptrade.com/snapTrade/redeemToken?token=abc');
    assert.equal(capturedBodies.length, 1);
    assert.deepEqual(capturedBodies[0], {
      connectionType: 'read',
      customRedirect: 'https://w2fu.example.com/settings/integrations',
    });
  });

  it('deleteUser treats 200 and 204 as deleted, 404 as alreadyMissing, and redacts secrets on 500', async () => {
    const consumerKey = 'super-secret-consumer-key-XYZ';

    const ok200Client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey,
      pacingDelayMs: 0,
      fetchFn: async () => makeJsonResponse({ status: 'deleted' }, 200),
    });
    assert.deepEqual(await ok200Client.deleteUser('u1'), { deleted: true, alreadyMissing: false });

    const ok204Client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey,
      pacingDelayMs: 0,
      fetchFn: async () => new Response(null, { status: 204 }),
    });
    assert.deepEqual(await ok204Client.deleteUser('u1'), { deleted: true, alreadyMissing: false });

    const notFoundClient = new SnapTradeClient({
      clientId: 'CID',
      consumerKey,
      pacingDelayMs: 0,
      fetchFn: async () => makeJsonResponse({ detail: 'User not found' }, 404),
    });
    assert.deepEqual(await notFoundClient.deleteUser('u1'), {
      deleted: false,
      alreadyMissing: true,
    });

    const err500Client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey,
      pacingDelayMs: 0,
      fetchFn: async () =>
        new Response(`Upstream error mentioning ${consumerKey} and failure`, { status: 500 }),
    });
    const err = await err500Client.deleteUser('u1').catch((e: unknown) => e);
    assert.ok(err instanceof SnapTradeUpstreamError);
    assert.equal(err.statusCode, 500);
    assert.ok(!err.message.includes(consumerKey), 'Error message must redact consumerKey');
  });
});

describe('SnapTradeClient rate limiting, redirects, timeouts, and security', () => {
  it('retries once on HTTP 429 honoring Retry-After via sleepFn', async () => {
    const sleepCalls: number[] = [];
    let attempt = 0;

    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey: 'CKEY',
      pacingDelayMs: 0,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchFn: async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response('rate limited', {
            status: 429,
            headers: { 'Retry-After': '2' },
          });
        }
        return makeJsonResponse([]);
      },
    });

    const accounts = await client.listAccounts('u1', 'sec1');
    assert.deepEqual(accounts, []);
    assert.equal(attempt, 2);
    assert.deepEqual(sleepCalls, [2000]);
  });

  it('caps large Retry-After values and fails after single retry if still 429', async () => {
    const sleepCalls: number[] = [];
    let attempts = 0;

    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey: 'CKEY',
      pacingDelayMs: 0,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchFn: async () => {
        attempts += 1;
        return new Response('still rate limited', {
          status: 429,
          headers: { 'Retry-After': '9999' },
        });
      },
    });

    const err = await client.listAccounts('u1', 'sec1').catch((e: unknown) => e);
    assert.ok(err instanceof SnapTradeUpstreamError);
    assert.equal(err.statusCode, 429);
    assert.equal(attempts, 2);
    assert.equal(sleepCalls.length, 1);
    assert.ok(
      sleepCalls[0]! <= 30_000,
      `Expected capped Retry-After <= 30000, got ${sleepCalls[0]}`,
    );
  });

  it('rejects HTTP 3xx redirects with redirect: manual', async () => {
    let fetchCount = 0;
    let capturedRedirect: RequestInit['redirect'] | undefined;

    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey: 'CKEY',
      pacingDelayMs: 0,
      fetchFn: async (_input, init) => {
        fetchCount += 1;
        capturedRedirect = init?.redirect;
        return new Response(null, {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest/meta-data' },
        });
      },
    });

    const err = await client.listAccounts('u1', 'sec1').catch((e: unknown) => e);
    assert.ok(err instanceof SnapTradeUpstreamError);
    assert.equal(err.statusCode, 302);
    assert.equal(capturedRedirect, 'manual');
    assert.equal(fetchCount, 1);
  });

  it('applies sequential pacing delay between requests using sleepFn', async () => {
    const sleepCalls: number[] = [];
    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey: 'CKEY',
      pacingDelayMs: 150,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchFn: async () => makeJsonResponse([]),
    });

    await client.listAccounts('u1', 'sec1');
    await client.getAccountBalances('u1', 'sec1', 'acct-1');
    assert.equal(sleepCalls.length, 1);
    assert.ok(sleepCalls[0]! > 0 && sleepCalls[0]! <= 150);
  });

  it('redacts consumerKey and userSecret from upstream error messages', async () => {
    const consumerKey = 'my-secret-consumer-key-777';
    const userSecret = 'my-user-secret-888';

    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey,
      pacingDelayMs: 0,
      fetchFn: async () =>
        new Response(
          `Bad request for https://api.snaptrade.com?userSecret=${userSecret}&key=${consumerKey}`,
          { status: 400 },
        ),
    });

    const err = await client.listAccounts('u1', userSecret).catch((e: unknown) => e);
    assert.ok(err instanceof SnapTradeUpstreamError);
    assert.equal(err.statusCode, 400);
    assert.ok(!err.message.includes(consumerKey));
    assert.ok(!err.message.includes(userSecret));
  });

  it('aborts a stalled streaming body after HTTP 200 headers when timeoutMs elapses', async () => {
    const consumerKey = 'secret-ck-timeout';
    const userSecret = 'secret-us-timeout';

    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey,
      timeoutMs: 30,
      pacingDelayMs: 0,
      fetchFn: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('[{"id":"a1"'));
            // Never close or send rest of payload
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const err = await client.listAccounts('u1', userSecret).catch((e: unknown) => e);
    assert.ok(err instanceof SnapTradeUpstreamError);
    assert.match(err.message, /timed out/i);
    assert.ok(!err.message.includes(consumerKey));
    assert.ok(!err.message.includes(userSecret));
  });

  it('rejects responses exceeding maxResponseBytes', async () => {
    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey: 'CKEY',
      maxResponseBytes: 32,
      pacingDelayMs: 0,
      fetchFn: async () =>
        new Response(JSON.stringify([{ id: 'acct-1', name: 'Long Account Name Here' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    await assert.rejects(() => client.listAccounts('u1', 'sec1'), SnapTradeUpstreamError);
  });
});

describe('SnapTradeClient payload parsing', () => {
  it('parses accounts, balances, positions, and activities accurately', async () => {
    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey: 'CKEY',
      pacingDelayMs: 0,
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/v1/accounts') {
          return makeJsonResponse([
            {
              id: 'st-acct-1',
              brokerage_authorization: 'auth-1',
              name: 'Fidelity Individual',
              number: 'Z12349876',
              institution_name: 'Fidelity',
              created_date: '2024-05-01T00:00:00Z',
              balance: { total: { amount: 125430.89, currency: 'USD' } },
              meta: { type: 'INDIVIDUAL' },
            },
          ]);
        }
        if (url.pathname === '/api/v1/accounts/st-acct-1/balances') {
          return makeJsonResponse([
            {
              currency: { code: 'USD' },
              cash: 5430.89,
              buying_power: 5430.89,
              total: { amount: 125430.89, currency: 'USD' },
            },
          ]);
        }
        if (url.pathname === '/api/v1/accounts/st-acct-1/positions') {
          return makeJsonResponse([
            {
              symbol: {
                id: 'univ-vti',
                symbol: {
                  id: 'sym-vti',
                  symbol: 'VTI',
                  description: 'Vanguard Total Stock Market ETF',
                  currency: { code: 'USD' },
                  type: { code: 'et', description: 'ETF' },
                },
              },
              units: 215.123456,
              price: 280.5,
              average_purchase_price: 220.15,
              open_pnl: 12982.7,
              currency: { code: 'USD' },
            },
          ]);
        }
        if (url.pathname === '/api/v1/accounts/st-acct-1/activities') {
          return makeJsonResponse([
            {
              id: 'act-1',
              type: 'DIVIDEND',
              amount: 145.67,
              units: null,
              price: null,
              fee: 0,
              currency: { code: 'USD' },
              symbol: { symbol: 'VTI' },
              description: 'Dividend VTI',
              trade_date: '2025-01-15T12:00:00Z',
              settlement_date: '2025-01-16T00:00:00Z',
            },
            {
              id: 'act-2',
              type: 'BUY',
              amount: -2805,
              units: 10,
              price: 280.5,
              fee: 0,
              currency: { code: 'USD' },
              symbol: { symbol: 'VTI' },
              description: 'Bought 10 VTI',
              trade_date: '2025-01-10',
              settlement_date: '2025-01-11',
            },
          ]);
        }
        return new Response('not found', { status: 404 });
      },
    });

    const accounts = await client.listAccounts('u1', 'sec1');
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]!.id, 'st-acct-1');
    assert.equal(accounts[0]!.institutionName, 'Fidelity');
    assert.equal(accounts[0]!.accountNumberLast4, '9876');
    assert.equal(accounts[0]!.balanceCents, 12543089);
    assert.equal(accounts[0]!.currency, 'USD');

    const balances = await client.getAccountBalances('u1', 'sec1', 'st-acct-1');
    assert.equal(balances.length, 1);
    assert.equal(balances[0]!.currency, 'USD');
    assert.equal(balances[0]!.cashCents, 543089);
    assert.equal(balances[0]!.buyingPowerCents, 543089);
    assert.equal(balances[0]!.totalCents, 12543089);

    const positions = await client.getAccountPositions('u1', 'sec1', 'st-acct-1');
    assert.equal(positions.length, 1);
    assert.equal(positions[0]!.symbol, 'VTI');
    assert.equal(positions[0]!.securityName, 'Vanguard Total Stock Market ETF');
    assert.equal(positions[0]!.assetType, 'etf');
    assert.equal(positions[0]!.currency, 'USD');
    assert.equal(positions[0]!.units, '215.123456');
    assert.equal(positions[0]!.priceCents, 28050);
    assert.equal(positions[0]!.averagePurchasePriceCents, 22015);
    assert.equal(positions[0]!.marketValueCents, 6034213);

    const activities = await client.getAccountActivities('u1', 'sec1', 'st-acct-1', {
      startDate: '2025-01-01',
      endDate: '2025-01-31',
    });
    assert.equal(activities.length, 2);
    assert.equal(activities[0]!.type, 'DIVIDEND');
    assert.equal(activities[0]!.amountCents, 14567);
    assert.equal(activities[0]!.tradeDate, '2025-01-15');
    assert.equal(activities[0]!.settlementDate, '2025-01-16');
    assert.equal(activities[0]!.symbol, 'VTI');
    assert.equal(activities[1]!.type, 'BUY');
    assert.equal(activities[1]!.amountCents, -280500);
    assert.equal(activities[1]!.units, '10');
  });

  it('verifies real HTTP signature against a local test server', async () => {
    const consumerKey = 'local-test-consumer-key';
    const verifiedPaths: string[] = [];

    const server = http.createServer((req, res) => {
      const fullUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const content = bodyText ? (JSON.parse(bodyText) as unknown) : null;
        const expected = signSnapTradeRequest({
          consumerKey,
          path: fullUrl.pathname,
          query: fullUrl.search.slice(1),
          content,
        });
        if (req.headers.signature !== expected) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Invalid signature' }));
          return;
        }
        verifiedPaths.push(fullUrl.pathname);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([]));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const client = new SnapTradeClient({
        clientId: 'CID-LOCAL',
        consumerKey,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        pacingDelayMs: 0,
      });
      const accounts = await client.listAccounts('u1', 'sec1');
      assert.deepEqual(accounts, []);
      assert.deepEqual(verifiedPaths, ['/api/v1/accounts']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('SnapTradeClient Personal API key support', () => {
  it('encodes consumerKey with encodeURI when signing requests', () => {
    const consumerKey = 'key with spaces+chars';
    const path = '/api/v1/accounts';
    const query = 'clientId=CID&timestamp=1735000000';
    const expectedPayload = `{"content":null,"path":"${path}","query":"${query}"}`;
    const expectedSig = createHmac('sha256', encodeURI(consumerKey))
      .update(expectedPayload, 'utf8')
      .digest('base64');

    assert.equal(signSnapTradeRequest({ consumerKey, path, query, content: null }), expectedSig);
  });

  it('detects SnapTrade Personal API key HTTP 400 code 1012 errors accurately', () => {
    const personalErr = new SnapTradeUpstreamError(
      'SnapTrade upstream returned HTTP 400: {"detail":"Personal SnapTrade keys are provisioned with their user automatically at signup. Use the OAuth bearer flow to access the API; registerUser is not available for personal keys.","status_code":400,"code":"1012"}',
      400,
    );
    assert.equal(isSnapTradePersonalKeyError(personalErr), true);

    const other400 = new SnapTradeUpstreamError(
      'SnapTrade upstream returned HTTP 400: {"detail":"Invalid userId","status_code":400,"code":"1001"}',
      400,
    );
    assert.equal(isSnapTradePersonalKeyError(other400), false);

    const err500 = new SnapTradeUpstreamError(
      'SnapTrade upstream returned HTTP 500: {"code":"1012"}',
      500,
    );
    assert.equal(isSnapTradePersonalKeyError(err500), false);
    assert.equal(isSnapTradePersonalKeyError(new Error('code 1012')), false);
  });

  it('omits userId and userSecret on portal, accounts, balances, positions, and activities in Personal mode', async () => {
    const calls: { url: URL; method?: string; signature: string | null; body: string }[] = [];
    const client = new SnapTradeClient({
      clientId: 'CID-PERSONAL',
      consumerKey: 'CKEY-PERSONAL',
      pacingDelayMs: 0,
      fetchFn: async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const body = String(init?.body ?? '');
        calls.push({ url, method: init?.method, signature: headers.get('signature'), body });

        if (url.pathname === '/api/v1/snapTrade/login') {
          return makeJsonResponse({
            redirectURI: 'https://app.snaptrade.com/snapTrade/redeemToken?token=personal-ro',
          });
        }
        if (url.pathname === '/api/v1/accounts') {
          return makeJsonResponse([
            {
              id: 'p-acct-1',
              name: 'Personal Fidelity',
              number: '99887766',
              institution_name: 'Fidelity',
              balance: { total: { amount: 50000, currency: 'USD' } },
            },
          ]);
        }
        if (url.pathname === '/api/v1/accounts/p-acct-1/balances') {
          return makeJsonResponse([
            { currency: { code: 'USD' }, cash: 1000, total: { amount: 50000, currency: 'USD' } },
          ]);
        }
        if (url.pathname === '/api/v1/accounts/p-acct-1/positions') {
          return makeJsonResponse([]);
        }
        if (url.pathname === '/api/v1/accounts/p-acct-1/activities') {
          return makeJsonResponse([]);
        }
        return new Response('not found', { status: 404 });
      },
    });

    const portalUrl = await client.createConnectionPortalUrl(null, null, {
      customRedirect: 'https://w2fu.example.com/settings/integrations',
    });
    assert.equal(portalUrl, 'https://app.snaptrade.com/snapTrade/redeemToken?token=personal-ro');

    const accounts = await client.listAccounts(null, null);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]!.id, 'p-acct-1');

    const balances = await client.getAccountBalances(null, null, 'p-acct-1');
    assert.equal(balances[0]!.totalCents, 5_000_000);

    await client.getAccountPositions(null, null, 'p-acct-1');
    await client.getAccountActivities(null, null, 'p-acct-1', {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
    });

    assert.equal(calls.length, 5);
    for (const call of calls) {
      assert.equal(call.url.searchParams.get('clientId'), 'CID-PERSONAL');
      assert.ok(call.url.searchParams.get('timestamp'));
      assert.equal(call.url.searchParams.has('userId'), false);
      assert.equal(call.url.searchParams.has('userSecret'), false);

      const content = call.body ? (JSON.parse(call.body) as unknown) : null;
      const expectedSig = signSnapTradeRequest({
        consumerKey: 'CKEY-PERSONAL',
        path: call.url.pathname,
        query: call.url.search.slice(1),
        content,
      });
      assert.equal(call.signature, expectedSig);
    }

    assert.deepEqual(JSON.parse(calls[0]!.body), {
      connectionType: 'read',
      customRedirect: 'https://w2fu.example.com/settings/integrations',
    });
    assert.equal(calls[4]!.url.searchParams.get('startDate'), '2026-01-01');
    assert.equal(calls[4]!.url.searchParams.get('endDate'), '2026-01-31');
  });

  it('rejects partial userId/userSecret credentials with SnapTradeConfigError', async () => {
    let fetchCalled = false;
    const client = new SnapTradeClient({
      clientId: 'CID',
      consumerKey: 'CKEY',
      pacingDelayMs: 0,
      fetchFn: async () => {
        fetchCalled = true;
        return makeJsonResponse([]);
      },
    });

    await assert.rejects(() => client.listAccounts('u1', null), SnapTradeConfigError);
    await assert.rejects(() => client.listAccounts(null, 'sec1'), SnapTradeConfigError);
    await assert.rejects(() => client.createConnectionPortalUrl('u1', ''), SnapTradeConfigError);
    await assert.rejects(
      () => client.getAccountBalances('', 'sec1', 'acct-1'),
      SnapTradeConfigError,
    );
    assert.equal(fetchCalled, false);
  });
});
