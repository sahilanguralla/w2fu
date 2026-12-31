import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  SimpleFinClient,
  SimpleFinTimeoutError,
  SimpleFinUpstreamError,
  SimpleFinValidationError,
  normalizeSignedBalanceCents,
} from '../src/wealth/simplefin-client.js';

function encodeSetupToken(url: string): string {
  return Buffer.from(url, 'utf8').toString('base64');
}

function makeJsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  });
}

describe('normalizeSignedBalanceCents', () => {
  it('converts positive and negative asset balances using exact Decimal cents', () => {
    assert.equal(normalizeSignedBalanceCents('1234.56', false), 123456);
    assert.equal(normalizeSignedBalanceCents('-50.25', false), -5025);
    assert.equal(normalizeSignedBalanceCents('0.00', false), 0);
    assert.equal(normalizeSignedBalanceCents('-0.00', false), 0);
    assert.equal(normalizeSignedBalanceCents('10.005', false), 1001);
  });

  it('normalizes positive and negative liability magnitudes to negative cents', () => {
    assert.equal(normalizeSignedBalanceCents('4850.00', true), -485000);
    assert.equal(normalizeSignedBalanceCents('-4850.00', true), -485000);
    assert.equal(normalizeSignedBalanceCents(4850, true), -485000);
    assert.equal(normalizeSignedBalanceCents('0.00', true), 0);
  });

  it('rejects non-numeric or non-finite balance values', () => {
    assert.throws(() => normalizeSignedBalanceCents('', false), SimpleFinValidationError);
    assert.throws(
      () => normalizeSignedBalanceCents('not-a-number', false),
      SimpleFinValidationError,
    );
    assert.throws(() => normalizeSignedBalanceCents(Number.NaN, false), SimpleFinValidationError);
    assert.throws(
      () => normalizeSignedBalanceCents(Number.POSITIVE_INFINITY, true),
      SimpleFinValidationError,
    );
  });
});

describe('SimpleFinClient.claimSetupToken', () => {
  it('claims a valid base64 setup token against an allowed HTTPS host and returns Access URL', async () => {
    const claimUrl = 'https://bridge.simplefin.org/simplefin/claim/TEST_TOKEN_123';
    const expectedAccessUrl = 'https://key123:secret456@bridge.simplefin.org/simplefin';
    const calls: { url: string; init?: RequestInit }[] = [];

    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response(expectedAccessUrl, { status: 200 });
      },
    });

    const accessUrl = await client.claimSetupToken(`${encodeSetupToken(claimUrl)}\n`);
    assert.equal(accessUrl, expectedAccessUrl);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, claimUrl);
    assert.equal(calls[0]!.init?.method, 'POST');
    assert.equal(calls[0]!.init?.redirect, 'manual');
  });

  it('rejects malformed base64 setup tokens without calling upstream', async () => {
    let called = false;
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () => {
        called = true;
        return new Response('never');
      },
    });

    const invalidTokens = [
      '',
      '   ',
      'not!valid!base64',
      'aHR0\ncHM6', // embedded control character
      'aHR0cHM6Ly9icmlkZ2Uuc2ltcGxlZmluLm9yZw', // missing padding
      'YWJjZA==', // invalid padding for length
      Buffer.from([0xff, 0xfe, 0xfd]).toString('base64'), // invalid UTF-8
    ];

    for (const token of invalidTokens) {
      await assert.rejects(() => client.claimSetupToken(token), SimpleFinValidationError);
    }
    assert.equal(called, false);
  });

  it('rejects http:// scheme, private/loopback IPs, disallowed hosts, userinfo, and unexpected ports without calling upstream', async () => {
    let called = false;
    // Even if private IPs were mistakenly added to allowedHosts, production mode must still block them.
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org', '127.0.0.1', '169.254.169.254', '10.0.0.1'],
      fetchFn: async () => {
        called = true;
        return new Response('never');
      },
    });

    const blockedClaimUrls = [
      'http://bridge.simplefin.org/simplefin/claim/ABC',
      'https://127.0.0.1/simplefin/claim/ABC',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/claim',
      'https://192.168.1.10/claim',
      'https://172.16.5.4/claim',
      'https://[::1]/claim',
      'https://[::ffff:127.0.0.1]/claim',
      'https://2130706433/claim',
      'https://localhost/claim',
      'https://evil.example.com/simplefin/claim/ABC',
      'https://bridge.simplefin.org.evil.com/simplefin/claim/ABC',
      'https://user:pass@bridge.simplefin.org/simplefin/claim/ABC',
      'https://@bridge.simplefin.org/simplefin/claim/ABC',
      'https://bridge.simplefin.org:8443/simplefin/claim/ABC',
    ];

    for (const badUrl of blockedClaimUrls) {
      await assert.rejects(
        () => client.claimSetupToken(encodeSetupToken(badUrl)),
        SimpleFinValidationError,
        `Expected ${badUrl} to be rejected`,
      );
    }
    assert.equal(called, false);
  });

  it('rejects HTTP 302 redirects during claim without following them', async () => {
    let fetchCount = 0;
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () => {
        fetchCount += 1;
        return new Response(null, {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest/meta-data' },
        });
      },
    });

    const token = encodeSetupToken('https://bridge.simplefin.org/simplefin/claim/ABC');
    await assert.rejects(() => client.claimSetupToken(token), SimpleFinUpstreamError);
    assert.equal(fetchCount, 1);
  });

  it('rejects an invalid Access URL returned by upstream (disallowed host or missing Basic Auth)', async () => {
    const token = encodeSetupToken('https://bridge.simplefin.org/simplefin/claim/ABC');

    const badHostClient = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () =>
        new Response('https://user:secretpass@evil.example.com/simplefin', { status: 200 }),
    });
    const err = await badHostClient.claimSetupToken(token).catch((e: unknown) => e);
    assert.ok(err instanceof SimpleFinValidationError);
    assert.ok(!err.message.includes('secretpass'), 'Returned error must redact credentials');

    const missingAuthClient = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () => new Response('https://bridge.simplefin.org/simplefin', { status: 200 }),
    });
    await assert.rejects(() => missingAuthClient.claimSetupToken(token), SimpleFinValidationError);
  });
});

describe('SimpleFinClient.fetchAccounts', () => {
  it('strips Basic Auth from the request URL, sends Authorization header, and passes start-date & pending=1', async () => {
    const accessUrl = 'https://mykey:my%2Bsecret@bridge.simplefin.org/simplefin';
    const captured: {
      url: string;
      authHeader: string | null;
      redirect?: RequestInit['redirect'];
    }[] = [];

    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async (input, init) => {
        const headers = new Headers(init?.headers);
        captured.push({
          url: String(input),
          authHeader: headers.get('authorization'),
          redirect: init?.redirect,
        });
        return makeJsonResponse({ errors: [], accounts: [] });
      },
    });

    await client.fetchAccounts(accessUrl, { startDateUnix: 1700000000, includePending: true });
    assert.equal(captured.length, 1);
    assert.equal(
      captured[0]!.url,
      'https://bridge.simplefin.org/simplefin/accounts?start-date=1700000000&pending=1',
    );
    assert.ok(!captured[0]!.url.includes('mykey'));
    assert.ok(!captured[0]!.url.includes('my%2Bsecret'));
    assert.equal(
      captured[0]!.authHeader,
      `Basic ${Buffer.from('mykey:my+secret', 'utf8').toString('base64')}`,
    );
    assert.equal(captured[0]!.redirect, 'manual');
  });

  it('rejects HTTP 302 redirects on fetchAccounts without following them', async () => {
    let fetchCount = 0;
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () => {
        fetchCount += 1;
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/steal-auth' },
        });
      },
    });

    await assert.rejects(
      () => client.fetchAccounts('https://user:pass@bridge.simplefin.org/simplefin'),
      SimpleFinUpstreamError,
    );
    assert.equal(fetchCount, 1);
  });

  it('redacts Basic Auth credentials from upstream error messages when fetchAccounts fails', async () => {
    const secretUser = 'sfin_user_99';
    const secretPass = 'super_secret_token_42';
    const basicB64 = Buffer.from(`${secretUser}:${secretPass}`, 'utf8').toString('base64');
    const accessUrl = `https://${secretUser}:${secretPass}@bridge.simplefin.org/simplefin`;

    const throwingClient = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () => {
        throw new Error(`Connection failed for ${accessUrl} with Authorization: Basic ${basicB64}`);
      },
    });

    const networkErr = await throwingClient.fetchAccounts(accessUrl).catch((e: unknown) => e);
    assert.ok(networkErr instanceof SimpleFinUpstreamError);
    assert.ok(!networkErr.message.includes(secretPass));
    assert.ok(!networkErr.message.includes(basicB64));

    const httpErrorClient = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () =>
        new Response(`Upstream error for ${accessUrl} (token ${secretPass})`, {
          status: 502,
        }),
    });

    const httpErr = await httpErrorClient.fetchAccounts(accessUrl).catch((e: unknown) => e);
    assert.ok(httpErr instanceof SimpleFinUpstreamError);
    assert.ok(!httpErr.message.includes(secretPass));
    assert.ok(!httpErr.message.includes(secretUser));
  });

  it('parses accounts, fractional high-precision holdings, transactions, and non-fatal errors[]', async () => {
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () =>
        makeJsonResponse({
          errors: ['Connection to Example Bank needs re-authentication'],
          accounts: [
            {
              org: {
                domain: 'fidelity.com',
                name: 'Fidelity Investments',
                'sfin-url': 'https://bridge.simplefin.org/simplefin',
                url: 'https://www.fidelity.com',
                id: 'fidelity.com',
              },
              id: 'ACT-FID-1',
              name: 'Individual Brokerage',
              currency: 'usd',
              balance: '125430.89',
              'available-balance': '12000.10',
              'balance-date': 1735000000,
              transactions: [
                {
                  id: 'TX-1',
                  posted: 1734912000,
                  amount: '-125.50',
                  description: 'WHOLE FOODS MKT',
                  payee: 'Whole Foods',
                  memo: 'Groceries',
                  transacted_at: 1734910000,
                  pending: false,
                },
                {
                  id: 'TX-PENDING',
                  posted: 0,
                  amount: '-19.99',
                  description: 'PENDING CHARGE',
                  transacted_at: 1735000000,
                  pending: true,
                },
                {
                  id: 'TX-PENDING-POSTED-ZERO',
                  posted: 0,
                  amount: '-8.75',
                  description: 'PENDING WITHOUT FLAG',
                  transacted_at: 1735003600,
                },
              ],
              holdings: [
                {
                  id: 'HLD-VTI',
                  created: 1735000000,
                  currency: 'USD',
                  cost_basis: '50000.00',
                  description: 'Vanguard Total Stock Market ETF',
                  market_value: '62500.45',
                  purchase_price: '250.00',
                  shares: '215.123456',
                  symbol: 'VTI',
                },
                {
                  id: 'HLD-FRAC',
                  currency: 'USD',
                  description: 'Bitcoin Trust',
                  market_value: '12.34',
                  shares: '0.00012575',
                  symbol: 'FBTC',
                },
              ],
            },
          ],
        }),
    });

    const result = await client.fetchAccounts('https://key:secret@bridge.simplefin.org/simplefin');
    assert.deepEqual(result.errors, ['Connection to Example Bank needs re-authentication']);
    assert.equal(result.accounts.length, 1);

    const acct = result.accounts[0]!;
    assert.equal(acct.id, 'ACT-FID-1');
    assert.equal(acct.name, 'Individual Brokerage');
    assert.equal(acct.currency, 'USD');
    assert.equal(acct.org.name, 'Fidelity Investments');
    assert.equal(acct.balanceCents, 12543089);
    assert.equal(acct.availableBalanceCents, 1200010);
    assert.equal(acct.balanceDateUnix, 1735000000);

    assert.equal(acct.transactions.length, 3);
    assert.equal(acct.transactions[0]!.amountCents, -12550);
    assert.equal(acct.transactions[0]!.postedDate, '2024-12-23');
    assert.equal(acct.transactions[0]!.pending, false);
    assert.equal(acct.transactions[1]!.id, 'TX-PENDING');
    assert.equal(acct.transactions[1]!.postedUnix, null);
    assert.equal(acct.transactions[1]!.postedDate, '2024-12-24');
    assert.equal(acct.transactions[1]!.pending, true);
    assert.equal(acct.transactions[2]!.id, 'TX-PENDING-POSTED-ZERO');
    assert.equal(acct.transactions[2]!.postedUnix, null);
    assert.equal(acct.transactions[2]!.pending, true);

    assert.equal(acct.holdings.length, 2);
    assert.equal(acct.holdings[0]!.symbol, 'VTI');
    assert.equal(acct.holdings[0]!.shares, '215.123456');
    assert.equal(acct.holdings[0]!.marketValueCents, 6250045);
    assert.equal(acct.holdings[0]!.costBasisCents, 5000000);
    assert.equal(acct.holdings[0]!.purchasePriceCents, 25000);
    assert.equal(acct.holdings[1]!.symbol, 'FBTC');
    assert.equal(acct.holdings[1]!.shares, '0.00012575');
    assert.equal(acct.holdings[1]!.costBasisCents, null);
  });

  it('extracts accountNumberLast4 from SimpleFIN account names when extra account_number is absent', async () => {
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async () =>
        makeJsonResponse({
          errors: [],
          accounts: [
            {
              org: { domain: 'www.fidelity.com', name: 'Fidelity Investments Sahil' },
              id: 'ACT-1',
              name: 'Individual - TOD (7434)',
              currency: 'USD',
              balance: '30.64',
            },
            {
              org: { domain: 'www.citi.com', name: 'Citibank Sahil' },
              id: 'ACT-2',
              name: 'Citi Custom Cash® Card-4838',
              currency: 'USD',
              balance: '-1459.86',
            },
            {
              org: { domain: 'www.chase.com', name: 'Chase Bank Sahil' },
              id: 'ACT-3',
              name: 'Checking ****9156',
              currency: 'USD',
              balance: '7385.79',
            },
            {
              org: { domain: 'card.apple.com', name: 'Apple Card (Updated Monthly)' },
              id: 'ACT-4',
              name: 'Sahil',
              currency: 'USD',
              balance: '-784.15',
            },
          ],
        }),
    });

    const result = await client.fetchAccounts('https://key:secret@bridge.simplefin.org/simplefin');
    assert.equal(result.accounts[0]!.accountNumberLast4, '7434');
    assert.equal(result.accounts[1]!.accountNumberLast4, '4838');
    assert.equal(result.accounts[2]!.accountNumberLast4, '9156');
    assert.equal(result.accounts[3]!.accountNumberLast4, '');
  });

  it('rejects responses exceeding maxResponseBytes via content-length and streaming chunks', async () => {
    const contentLengthClient = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      maxResponseBytes: 128,
      fetchFn: async () =>
        new Response('{"errors":[],"accounts":[]}', {
          status: 200,
          headers: { 'content-length': '256', 'content-type': 'application/json' },
        }),
    });

    await assert.rejects(
      () => contentLengthClient.fetchAccounts('https://k:s@bridge.simplefin.org/simplefin'),
      SimpleFinUpstreamError,
    );

    const streamingClient = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      maxResponseBytes: 64,
      fetchFn: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"errors":[],"accounts":['));
            controller.enqueue(
              new TextEncoder().encode('{"id":"1","name":"A","balance":"100.00"}]}'),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    await assert.rejects(
      () => streamingClient.fetchAccounts('https://k:s@bridge.simplefin.org/simplefin'),
      SimpleFinUpstreamError,
    );
  });

  it('works against a local HTTP test server when allowHttpForTests is true', async () => {
    const receivedAuths: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/simplefin/claim/TOKEN') {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`http://u1:p1@127.0.0.1:${port}/simplefin`);
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/simplefin/accounts')) {
        receivedAuths.push(String(req.headers.authorization ?? ''));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            errors: [],
            accounts: [
              {
                org: { name: 'Test Bank' },
                id: 'A1',
                name: 'Savings',
                currency: 'USD',
                balance: '250.00',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const client = new SimpleFinClient({
        allowedHosts: ['127.0.0.1'],
        allowHttpForTests: true,
      });

      const accessUrl = await client.claimSetupToken(
        encodeSetupToken(`http://127.0.0.1:${addr.port}/simplefin/claim/TOKEN`),
      );
      const res = await client.fetchAccounts(accessUrl);
      assert.equal(res.accounts.length, 1);
      assert.equal(res.accounts[0]!.balanceCents, 25000);
      assert.equal(receivedAuths[0], `Basic ${Buffer.from('u1:p1', 'utf8').toString('base64')}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts requests exceeding timeoutMs and raises SimpleFinUpstreamError without leaking secrets', async () => {
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      timeoutMs: 25,
      fetchFn: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });

    const err = await client
      .fetchAccounts('https://secretUser:secretPass99@bridge.simplefin.org/simplefin')
      .catch((e: unknown) => e);
    assert.ok(err instanceof SimpleFinUpstreamError);
    assert.ok(err instanceof SimpleFinTimeoutError);
    assert.match(err.message, /timed out/i);
    assert.ok(!err.message.includes('secretPass99'));
  });

  it('aborts a stalled streaming body after HTTP 200 headers when timeoutMs elapses', async () => {
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      timeoutMs: 30,
      fetchFn: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"errors":[],"accounts":'));
            // Intentionally never enqueue remaining chunks or close the stream.
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const err = await client
      .fetchAccounts('https://secretUser:secretPass99@bridge.simplefin.org/simplefin')
      .catch((e: unknown) => e);
    assert.ok(err instanceof SimpleFinUpstreamError);
    assert.ok(err instanceof SimpleFinTimeoutError);
    assert.match(err.message, /timed out/i);
    assert.ok(!err.message.includes('secretPass99'));
  });

  it('sends balances-only=1 and omits start-date and pending when balancesOnly is true', async () => {
    const requestedUrls: string[] = [];
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      fetchFn: async (input) => {
        requestedUrls.push(String(input));
        return makeJsonResponse({ errors: [], accounts: [] });
      },
    });

    await client.fetchAccounts('https://u:p@bridge.simplefin.org/simplefin', {
      startDateUnix: 1700000000,
      includePending: true,
      balancesOnly: true,
    });

    assert.equal(requestedUrls.length, 1);
    const parsed = new URL(requestedUrls[0]!);
    assert.equal(parsed.searchParams.get('balances-only'), '1');
    assert.equal(parsed.searchParams.has('start-date'), false);
    assert.equal(parsed.searchParams.has('pending'), false);
  });

  it('follows same-origin HTTP 307 temporary redirects on fetchAccounts (relative and absolute) while preserving Basic Auth', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      redirectDelayMs: 0,
      fetchFn: async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(input), auth: headers.get('authorization') });
        if (calls.length === 1) {
          return new Response(
            JSON.stringify({
              errlist: [],
              accounts: [],
              'x-api-message': ['Response not ready yet.'],
            }),
            {
              status: 307,
              headers: {
                location: '/simplefin/accounts?start-date=1700000000&pending=1',
                'retry-after': '0',
              },
            },
          );
        }
        if (calls.length === 2) {
          return new Response(null, {
            status: 307,
            headers: {
              location: 'https://bridge.simplefin.org/simplefin/accounts?version=2',
            },
          });
        }
        return makeJsonResponse({
          errors: [],
          accounts: [
            {
              org: { name: 'Shareworks' },
              id: 'SW-1',
              name: 'Equity Plan',
              currency: 'USD',
              balance: '1000.00',
            },
          ],
        });
      },
    });

    const result = await client.fetchAccounts('https://u:p@bridge.simplefin.org/simplefin', {
      startDateUnix: 1700000000,
    });
    assert.equal(calls.length, 3);
    const expectedAuth = `Basic ${Buffer.from('u:p', 'utf8').toString('base64')}`;
    assert.equal(calls[0]!.auth, expectedAuth);
    assert.equal(
      calls[1]!.url,
      'https://bridge.simplefin.org/simplefin/accounts?start-date=1700000000&pending=1',
    );
    assert.equal(calls[1]!.auth, expectedAuth);
    assert.equal(calls[2]!.url, 'https://bridge.simplefin.org/simplefin/accounts?version=2');
    assert.equal(calls[2]!.auth, expectedAuth);
    assert.equal(result.accounts.length, 1);
    assert.equal(result.accounts[0]!.balanceCents, 100_000);
  });

  it('rejects cross-origin, private-IP, userinfo, or missing-Location HTTP 307 redirects without following them', async () => {
    const badLocations: (string | null)[] = [
      null,
      'https://evil.example.com/steal-auth',
      'https://beta-bridge.simplefin.org/simplefin/accounts',
      'http://bridge.simplefin.org/simplefin/accounts',
      'https://169.254.169.254/latest/meta-data',
      'https://attacker:pw@bridge.simplefin.org/simplefin/accounts',
    ];

    for (const loc of badLocations) {
      let fetchCount = 0;
      const client = new SimpleFinClient({
        allowedHosts: ['bridge.simplefin.org', 'beta-bridge.simplefin.org'],
        redirectDelayMs: 0,
        fetchFn: async () => {
          fetchCount += 1;
          const headers: Record<string, string> = loc ? { location: loc } : {};
          return new Response(null, { status: 307, headers });
        },
      });

      const err = await client
        .fetchAccounts('https://user:secretpass@bridge.simplefin.org/simplefin')
        .catch((e: unknown) => e);
      assert.ok(
        err instanceof SimpleFinUpstreamError && !(err instanceof SimpleFinTimeoutError),
        `Expected non-timeout SimpleFinUpstreamError for Location=${String(loc)}, got ${String(err)}`,
      );
      assert.equal(fetchCount, 1, `Must not follow unsafe 307 Location=${String(loc)}`);
    }
  });

  it('still rejects HTTP 307 redirects on claimSetupToken (POST)', async () => {
    let fetchCount = 0;
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      redirectDelayMs: 0,
      fetchFn: async () => {
        fetchCount += 1;
        return new Response(null, {
          status: 307,
          headers: { location: 'https://bridge.simplefin.org/simplefin/claim/OTHER' },
        });
      },
    });

    const token = encodeSetupToken('https://bridge.simplefin.org/simplefin/claim/ABC');
    await assert.rejects(() => client.claimSetupToken(token), SimpleFinUpstreamError);
    assert.equal(fetchCount, 1);
  });

  it('raises SimpleFinTimeoutError when HTTP 307 temporary redirects exceed maxTemporaryRedirects', async () => {
    let fetchCount = 0;
    const client = new SimpleFinClient({
      allowedHosts: ['bridge.simplefin.org'],
      maxTemporaryRedirects: 2,
      redirectDelayMs: 0,
      fetchFn: async () => {
        fetchCount += 1;
        return new Response(null, {
          status: 307,
          headers: { location: '/simplefin/accounts' },
        });
      },
    });

    const err = await client
      .fetchAccounts('https://u:p@bridge.simplefin.org/simplefin')
      .catch((e: unknown) => e);
    assert.ok(err instanceof SimpleFinTimeoutError);
    assert.equal(fetchCount, 3); // initial + 2 hops
  });
});
