import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildHtmlCspHeader, generateCspNonce } from '../../api/src/security.js';
import * as apiClient from '../src/api/client.js';

const distDirUrl = new URL('../dist/', import.meta.url);
const indexHtmlUrl = new URL('index.html', distDirUrl);
const iconSvgUrl = new URL('static/icon.svg', distDirUrl);
const uiCssUrl = new URL('static/ui.css', distDirUrl);
const uiJsUrl = new URL('static/ui.js', distDirUrl);
const fontsDirUrl = new URL('static/fonts/', distDirUrl);
const chromeBin =
  process.env.GOOGLE_CHROME_BIN || process.env.CHROME_BIN || '/usr/bin/google-chrome';

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
}

interface CdpClient {
  call: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  on: (method: string, fn: (params: Record<string, unknown> | undefined) => void) => void;
  close: () => void;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected server to bind to a numeric port'));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function waitForDevToolsUrl(chrome: ChildProcess, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const { stderr } = chrome;
    if (!stderr) {
      reject(new Error('Expected Chrome stderr pipe to be available'));
      return;
    }
    let stderrTail = '';
    const cleanup = () => {
      clearTimeout(timer);
      stderr.off('data', onData);
      chrome.off('error', onError);
      chrome.off('exit', onExit);
    };
    const onData = (chunk: Buffer | string) => {
      stderrTail += chunk.toString();
      if (stderrTail.length > 16_384) stderrTail = stderrTail.slice(-16_384);
      const match = stderrTail.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match?.[1]) {
        cleanup();
        stderr.resume();
        resolve(match[1]);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(new Error(`Failed to launch Chrome: ${error.message}\n${stderrTail.trim()}`));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Chrome exited before DevTools (code=${code}, signal=${signal})\n${stderrTail.trim()}`,
        ),
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for Chrome DevTools\n${stderrTail.trim()}`));
    }, timeoutMs);
    stderr.on('data', onData);
    chrome.once('error', onError);
    chrome.once('exit', onExit);
  });
}

async function openCdp(webSocketUrl: string): Promise<CdpClient> {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (reason?: unknown) => void }
  >();
  const listeners = new Map<string, ((params: Record<string, unknown> | undefined) => void)[]>();
  let nextId = 1;

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', (err) => reject(err), { once: true });
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as CdpMessage;
    if (message.method && listeners.has(message.method)) {
      for (const fn of listeners.get(message.method) ?? []) fn(message.params);
    }
    if (!message.id || !pending.has(message.id)) return;
    const handlers = pending.get(message.id);
    if (!handlers) return;
    pending.delete(message.id);
    if (message.error) handlers.reject(new Error(message.error.message));
    else handlers.resolve(message.result ?? {});
  });

  const rejectPending = (reason: Error) => {
    for (const { reject } of pending.values()) reject(reason);
    pending.clear();
  };
  socket.addEventListener('close', () => rejectPending(new Error('CDP closed')));
  socket.addEventListener('error', () => rejectPending(new Error('CDP error')));

  return {
    call(method: string, params: Record<string, unknown> = {}) {
      if (socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('CDP socket is not open'));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method: string, fn: (params: Record<string, unknown> | undefined) => void) {
      const existing = listeners.get(method) ?? [];
      existing.push(fn);
      listeners.set(method, existing);
    },
    close() {
      socket.close();
    },
  };
}

async function waitFor<T>(
  check: () => Promise<T | false | null | undefined>,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function stopChrome(chrome: ChildProcess, browserCdp: CdpClient | null): Promise<void> {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return;
  const exited = once(chrome, 'exit');
  const signal = (name: NodeJS.Signals) => {
    if (process.platform === 'win32') return chrome.kill(name);
    if (chrome.pid === undefined) return false;
    try {
      process.kill(-chrome.pid, name);
      return true;
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: unknown }).code !== 'ESRCH'
      ) {
        throw error;
      }
      return false;
    }
  };
  if (browserCdp) {
    try {
      await browserCdp.call('Browser.close');
    } catch {
      // ignore
    }
    const done = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
    ]);
    if (done) return;
  }
  if (chrome.exitCode === null) {
    signal('SIGTERM');
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3000))]);
  }
  if (chrome.exitCode === null) {
    signal('SIGKILL');
  }
}

test('wealth API client exposes all 20 typed endpoints matching backend contract', async () => {
  const recorded: { url: string; method: string; csrf: string | null; body: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  apiClient.setCsrfToken('csrf-test-token');
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    recorded.push({
      url: String(input),
      method: (init?.method || 'GET').toUpperCase(),
      csrf: headers.get('X-CSRF-Token'),
      body,
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    await apiClient.getWealthOverview({
      owner: 'user',
      include_half_joint: true,
      period: '1Y',
      include_rsu: true,
      include_tax: true,
      tax_year: 2026,
      account_id: 7,
    });
    await apiClient.getWealthHoldings({
      owner: 'spouse',
      include_half_joint: false,
      period: '1M',
      account_id: 8,
      sort: 'gain',
    });
    await apiClient.getWealthTransactions({
      owner: 'overall',
      include_half_joint: false,
      period: '1W',
      account_id: 8,
      q: 'dividend',
      include_transfers: false,
      include_trades: true,
      limit: 25,
      offset: 50,
    });
    await apiClient.createManualWealthAccount({
      institution: 'County Assessor',
      account_label: 'Primary Home',
      owner: 'joint',
      tax_wrapper: 'real_estate',
      account_kind: 'asset',
      account_subtype: 'real_estate',
      initial_balance_cents: 120000000,
      balance_date: '2026-12-01',
    });
    await apiClient.recordWealthAccountBalance(9, {
      balance_cents: 125000000,
      snapshot_date: '2026-12-15',
    });
    await apiClient.importWealthAccountHistory(9, {
      points: [{ date: '2026-01-01', balance_cents: 115000000 }],
    });
    await apiClient.updateWealthAccountSettings(9, {
      balance_source_priority: 'simplefin_first',
      holdings_source_priority: 'snaptrade_first',
      transactions_source_priority: 'manual_only',
      include_in_net_worth: true,
    });
    await apiClient.createManualWealthHolding({
      account_id: 9,
      symbol: 'VTI',
      security_name: 'Vanguard Total Stock',
      shares: '10',
      market_value_cents: 300000,
      cost_basis_total_cents: 250000,
    });
    await apiClient.updateWealthHolding(11, {
      cost_basis_mode: 'manual',
      cost_basis_total_cents: 240000,
    });
    await apiClient.deleteManualWealthHolding(11);
    await apiClient.updateWealthTransaction(22, {
      is_transfer: true,
      tag: 'Internal',
      tx_type: 'transfer',
    });
    await apiClient.getWealthConnections();
    await apiClient.claimSimpleFinConnection({
      label: 'My Bank Bridge',
      default_owner: 'joint',
      setup_token: 'b64token',
    });
    await apiClient.registerSnapTradeConnection({
      label: 'Primary SnapTrade',
      default_owner: 'user',
    });
    await apiClient.createSnapTradePortalUrl(5, {
      custom_redirect: 'https://example.com/settings/integrations',
    });
    await apiClient.deleteWealthConnection(5, { force_local_delete: true });
    await apiClient.linkWealthProviderAccount(33, {
      action: 'link_existing',
      canonical_account_id: 1,
      confirm_merge: true,
    });
    await apiClient.triggerWealthSync({ connection_id: 5 });
    await apiClient.getWealthSyncStatus('job-42');
    await apiClient.getWealthProjection({
      owner: 'overall',
      include_half_joint: false,
      deduct_cards_from_accessible: true,
      horizon_years: 4,
    });
  } finally {
    globalThis.fetch = originalFetch;
    apiClient.clearAuthState();
  }

  assert.equal(recorded.length, 20);
  assert.deepEqual(recorded[0], {
    url: '/api/wealth/overview?owner=user&include_half_joint=1&period=1Y&include_rsu=1&include_tax=1&tax_year=2026&account_id=7',
    method: 'GET',
    csrf: null,
    body: null,
  });
  assert.deepEqual(recorded[1], {
    url: '/api/wealth/holdings?owner=spouse&include_half_joint=0&period=1M&account_id=8&sort=gain',
    method: 'GET',
    csrf: null,
    body: null,
  });
  assert.deepEqual(recorded[2], {
    url: '/api/wealth/transactions?owner=overall&include_half_joint=0&period=1W&account_id=8&q=dividend&include_transfers=0&include_trades=1&limit=25&offset=50',
    method: 'GET',
    csrf: null,
    body: null,
  });
  assert.equal(recorded[3]!.url, '/api/wealth/accounts/manual');
  assert.equal(recorded[3]!.method, 'POST');
  assert.equal(recorded[3]!.csrf, 'csrf-test-token');
  assert.equal(recorded[4]!.url, '/api/wealth/accounts/9/balance');
  assert.equal(recorded[5]!.url, '/api/wealth/accounts/9/history');
  assert.equal(recorded[6]!.url, '/api/wealth/accounts/9/wealth-settings');
  assert.equal(recorded[7]!.url, '/api/wealth/holdings/manual');
  assert.equal(recorded[8]!.url, '/api/wealth/holdings/11/update');
  assert.equal(recorded[9]!.url, '/api/wealth/holdings/11/delete');
  assert.equal(recorded[10]!.url, '/api/wealth/transactions/22/update');
  assert.equal(recorded[11]!.url, '/api/wealth/connections');
  assert.equal(recorded[11]!.method, 'GET');
  assert.deepEqual(recorded[12], {
    url: '/api/wealth/connections/simplefin/claim',
    method: 'POST',
    csrf: 'csrf-test-token',
    body: { label: 'My Bank Bridge', default_owner: 'joint', setup_token: 'b64token' },
  });
  assert.deepEqual(recorded[13], {
    url: '/api/wealth/connections/snaptrade/register',
    method: 'POST',
    csrf: 'csrf-test-token',
    body: { label: 'Primary SnapTrade', default_owner: 'user' },
  });
  assert.deepEqual(recorded[14], {
    url: '/api/wealth/connections/snaptrade/5/portal',
    method: 'POST',
    csrf: 'csrf-test-token',
    body: { custom_redirect: 'https://example.com/settings/integrations' },
  });
  assert.deepEqual(recorded[15], {
    url: '/api/wealth/connections/5/delete',
    method: 'POST',
    csrf: 'csrf-test-token',
    body: { force_local_delete: true },
  });
  assert.deepEqual(recorded[16], {
    url: '/api/wealth/provider-accounts/33/link',
    method: 'POST',
    csrf: 'csrf-test-token',
    body: { action: 'link_existing', canonical_account_id: 1, confirm_merge: true },
  });
  assert.deepEqual(recorded[17], {
    url: '/api/wealth/sync',
    method: 'POST',
    csrf: 'csrf-test-token',
    body: { connection_id: 5 },
  });
  assert.deepEqual(recorded[18], {
    url: '/api/wealth/sync/status?job_id=job-42',
    method: 'GET',
    csrf: null,
    body: null,
  });
  assert.deepEqual(recorded[19], {
    url: '/api/wealth/projection?owner=overall&include_half_joint=0&deduct_cards_from_accessible=1&horizon_years=4',
    method: 'GET',
    csrf: null,
    body: null,
  });
});

test('Settings Integrations UI renders SimpleFIN quota meter, SnapTrade Connect Brokerage, pending_review merge prompt, and force_local_delete retry', async (t) => {
  const [indexHtml, iconSvg, uiCss, uiJs] = await Promise.all([
    readFile(indexHtmlUrl, 'utf8'),
    readFile(iconSvgUrl),
    readFile(uiCssUrl),
    readFile(uiJsUrl),
  ]);

  const accounts = [
    {
      id: 1,
      institution: 'Fidelity Investments',
      account_label: 'Individual Brokerage',
      account_last4: '4321',
      owner: 'user',
      tax_wrapper: 'taxable',
      plan_number: '',
      is_active: true,
      assumptions_json: {},
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'simplefin',
      include_in_net_worth: true,
      currency: 'USD',
      balance_source_priority: 'snaptrade_first',
      holdings_source_priority: 'snaptrade_first',
      transactions_source_priority: 'snaptrade_first',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    },
    {
      id: 2,
      institution: 'Fidelity Investments',
      account_label: 'Joint Cash Management',
      account_last4: '9876',
      owner: 'joint',
      tax_wrapper: 'taxable',
      plan_number: '',
      is_active: true,
      assumptions_json: {},
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
      include_in_net_worth: true,
      currency: 'USD',
      balance_source_priority: 'simplefin_first',
      holdings_source_priority: 'simplefin_first',
      transactions_source_priority: 'simplefin_first',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    },
  ];

  let connectionsPayload = {
    wealth_sync_enabled: true,
    encryption_key_configured: true,
    snaptrade_configured: true,
    simplefin_allowed_hosts: ['bridge.simplefin.org'],
    simplefin_daily_limit: 20,
    connections: [
      {
        id: 10,
        provider: 'simplefin',
        label: 'Household SimpleFIN',
        default_owner: 'joint',
        status: 'active',
        external_user_id: null,
        last_synced_at: '2026-12-28T12:00:00Z',
        last_error: 'Re-auth required for Acme Bank',
        requests_today_count: 7,
        requests_today_date: '2026-12-28',
        daily_request_limit: 20,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-28T12:00:00Z',
      },
      {
        id: 20,
        provider: 'snaptrade',
        label: 'Primary SnapTrade',
        default_owner: 'user',
        status: 'active',
        external_user_id: 'w2fu-user-abc',
        last_synced_at: '2026-12-28T13:00:00Z',
        last_error: null,
        requests_today_count: 3,
        requests_today_date: '2026-12-28',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-28T13:00:00Z',
      },
    ],
    provider_accounts: [
      {
        id: 101,
        connection_id: 10,
        provider: 'simplefin',
        external_account_id: 'sf-fid-1',
        institution_name: 'Fidelity',
        account_name: 'Fidelity Brokerage (dup)',
        account_number_last4: '',
        account_type_raw: 'investment',
        currency: 'USD',
        canonical_account_id: null,
        canonical_account: null,
        sync_status: 'pending_review',
        raw_balance_cents: 5000000,
        available_balance_cents: null,
        balance_as_of: '2026-12-28T12:00:00Z',
        last_synced_at: '2026-12-28T12:00:00Z',
        metadata_json: {},
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-28T12:00:00Z',
      },
      {
        id: 102,
        connection_id: 20,
        provider: 'snaptrade',
        external_account_id: 'st-fid-2',
        institution_name: 'Fidelity',
        account_name: 'SnapTrade Brokerage',
        account_number_last4: '4321',
        account_type_raw: 'INDIVIDUAL',
        currency: 'USD',
        canonical_account_id: 1,
        canonical_account: accounts[0],
        sync_status: 'linked',
        raw_balance_cents: 5005000,
        available_balance_cents: 120000,
        balance_as_of: '2026-12-28T13:00:00Z',
        last_synced_at: '2026-12-28T13:00:00Z',
        metadata_json: {},
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-28T13:00:00Z',
      },
    ],
    recent_sync_runs: [],
    pending_review_count: 1,
  };

  const postCalls: { path: string; body: Record<string, unknown> }[] = [];
  let failNextConnectionsGet = true;
  let failNextMerge = true;
  let failNextSnapTradeDelete = true;

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;
    if (path === '/static/ui.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript', Connection: 'close' });
      res.end(uiJs);
      return;
    }
    if (path === '/static/ui.css') {
      res.writeHead(200, { 'Content-Type': 'text/css', Connection: 'close' });
      res.end(uiCss);
      return;
    }
    if (path === '/static/icon.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', Connection: 'close' });
      res.end(iconSvg);
      return;
    }
    if (path.startsWith('/static/fonts/')) {
      const fontName = path.slice('/static/fonts/'.length);
      if (fontName.includes('..') || fontName.includes('/')) {
        res.writeHead(404, { Connection: 'close' }).end();
        return;
      }
      readFile(new URL(fontName, fontsDirUrl))
        .then((buf) => {
          res.writeHead(200, { 'Content-Type': 'font/woff2', Connection: 'close' });
          res.end(buf);
        })
        .catch(() => res.writeHead(404, { Connection: 'close' }).end());
      return;
    }

    if (path.startsWith('/api/')) {
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = chunks.length
            ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
            : {};
          postCalls.push({ path, body });
          const send = (payload: unknown, status = 200) => {
            res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
            res.end(JSON.stringify(payload));
          };

          if (path === '/api/wealth/connections/simplefin/claim') {
            send({
              connection: {
                id: 11,
                provider: 'simplefin',
                label: String(body.label || 'New Bridge'),
                default_owner: body.default_owner || 'joint',
                status: 'active',
                external_user_id: null,
                last_synced_at: '2026-12-28T14:00:00Z',
                last_error: null,
                requests_today_count: 1,
                requests_today_date: '2026-12-28',
                daily_request_limit: 20,
                created_at: '2026-12-28T14:00:00Z',
                updated_at: '2026-12-28T14:00:00Z',
              },
              sync_result: {
                runs: [],
                status: 'success',
                accounts_synced: 1,
                snapshots_written: 1,
                holdings_synced: 0,
                transactions_synced: 0,
                pending_review_count: 0,
                warnings: [],
                errors: [],
              },
            });
            return;
          }
          if (path === '/api/wealth/connections/snaptrade/20/portal') {
            send({ redirect_url: 'https://app.snaptrade.com/portal?session=readonly-test' });
            return;
          }
          if (path === '/api/wealth/connections/20/delete') {
            if (failNextSnapTradeDelete && !body.force_local_delete) {
              failNextSnapTradeDelete = false;
              send({ error: 'SnapTrade upstream deleteUser failed (502)' }, 502);
              return;
            }
            connectionsPayload = {
              ...connectionsPayload,
              connections: connectionsPayload.connections.filter((c) => c.id !== 20),
            };
            send({ deleted: true, upstream_deleted: Boolean(!body.force_local_delete) });
            return;
          }
          if (path === '/api/wealth/provider-accounts/102/link') {
            if (failNextMerge && body.confirm_merge === true) {
              failNextMerge = false;
              send({ error: 'Canonical account merge conflict (500)' }, 500);
              return;
            }
            send({
              provider_account: {
                ...connectionsPayload.provider_accounts[1]!,
                canonical_account_id: Number(body.canonical_account_id || 2),
              },
              canonical_account: accounts[1],
            });
            return;
          }
          if (path === '/api/accounts/1/update') {
            accounts[0] = {
              ...accounts[0]!,
              account_label: String(body.account_label || accounts[0]!.account_label),
              balance_source_priority: String(
                body.primary_source_priority || accounts[0]!.balance_source_priority,
              ),
              holdings_source_priority: String(
                body.primary_source_priority || accounts[0]!.holdings_source_priority,
              ),
              transactions_source_priority: String(
                body.primary_source_priority || accounts[0]!.transactions_source_priority,
              ),
            };
            send({ account: accounts[0] });
            return;
          }
          if (path === '/api/accounts/2/archive') {
            accounts[1] = {
              ...accounts[1]!,
              is_active: false,
              assumptions_json: {
                archived_at: '2026-12-29T00:00:00Z',
                archived_reason: 'user',
              },
            };
            send({
              account: accounts[1],
              ignored_provider_account_ids: [],
              linked_document_count: 1,
            });
            return;
          }
          if (path === '/api/accounts/2/restore') {
            accounts[1] = {
              ...accounts[1]!,
              is_active: true,
              assumptions_json: {},
            };
            send({
              account: accounts[1],
              relinked_provider_account_ids: [],
            });
            return;
          }
          if (path === '/api/wealth/accounts/1/wealth-settings') {
            accounts[0] = {
              ...accounts[0]!,
              balance_source_priority: String(body.balance_source_priority || 'snaptrade_first'),
            };
            send({ account: accounts[0] });
            return;
          }
          send({ status: 'ok' });
        });
        return;
      }

      const sendGet = (payload: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(payload));
      };
      if (path === '/api/auth/me') {
        sendGet({ username: 'admin', csrf_token: 'csrf-tok' });
        return;
      }
      if (path === '/api/config/nextcloud') {
        sendGet({
          nextcloud_url: 'https://nc.local',
          nextcloud_tax_path: '/Taxes',
          sync_interval_seconds: 300,
          llm_fallback_enabled: false,
          llm_fallback_model: '',
          latest_sync_run: null,
          connection: { reachable: true, status: 'ok', http_status: 207, tax_path: '/Taxes' },
        });
        return;
      }
      if (path === '/api/settings/household') {
        sendGet({
          settings: {
            owners: {
              user: { display_name: 'Alice', keywords: ['alice'] },
              spouse: { display_name: 'Bob', keywords: ['bob'] },
              joint: { display_name: 'Joint', keywords: ['joint'] },
            },
            filing_status: 'mfj',
            nextcloud_tax_root: '/Taxes',
            state_settings: {
              mode: 'auto',
              resident_state: 'CA',
              non_resident_states: [],
              custom_state_configs: {},
            },
          },
          state_catalog: [],
          mode: 'auto',
          resident_state: 'CA',
          effective_resident_state: 'CA',
          non_resident_states: [],
          detected_states: ['CA'],
          active_states: ['CA'],
          roles: { CA: 'resident' },
        });
        return;
      }
      if (path === '/api/documents/groups') {
        sendGet({
          groups: [],
          available_years: [],
          has_unassigned_year: false,
          available_owners: [],
          total_documents: 0,
          total_missing_periods: 0,
        });
        return;
      }
      if (path === '/api/accounts') {
        const acctReqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const includeArchived = acctReqUrl.searchParams.get('include_archived') === '1';
        const withSummaries = acctReqUrl.searchParams.get('with_summaries') === '1';
        const visibleAccounts = includeArchived
          ? accounts
          : accounts.filter((a) => a.is_active !== false);
        if (withSummaries) {
          const summariesById: Record<number, unknown> = {};
          for (const acct of visibleAccounts) {
            const linked = connectionsPayload.provider_accounts
              .filter((pa) => pa.sync_status === 'linked' && pa.canonical_account_id === acct.id)
              .map((pa) => pa.provider);
            const prio = acct.balance_source_priority || 'snaptrade_first';
            const primary =
              prio === 'manual_only'
                ? 'manual'
                : prio === 'simplefin_first'
                  ? linked.includes('simplefin')
                    ? 'simplefin'
                    : linked.includes('snaptrade')
                      ? 'snaptrade'
                      : 'manual'
                  : linked.includes('snaptrade')
                    ? 'snaptrade'
                    : linked.includes('simplefin')
                      ? 'simplefin'
                      : 'manual';
            summariesById[acct.id] = {
              primary_source: primary,
              latest_balance_cents: acct.id === 1 ? 12_500_000 : 1_850_000,
              latest_snapshot_date: '2026-12-28',
              linked_provider_count: linked.length,
              linked_providers: Array.from(new Set(linked)),
              linked_document_count: acct.id === 2 ? 1 : 0,
              has_wealth_data: true,
            };
          }
          sendGet({ accounts: visibleAccounts, summaries_by_id: summariesById });
        } else {
          sendGet({ accounts: visibleAccounts });
        }
        return;
      }
      if (path === '/api/label-mappings') {
        sendGet({ label_mappings: [] });
        return;
      }
      if (path === '/api/prior-year/2025') {
        sendGet({ tax_year: 2025, prior_year_return: null });
        return;
      }
      if (path === '/api/tax-configs/2026') {
        sendGet({
          tax_year: 2026,
          config: {
            fed_ordinary_brackets: [],
            fed_ltcg_brackets: [],
            ca_brackets: [],
            ny_brackets: [],
          },
          is_default: true,
        });
        return;
      }
      if (path === '/api/wealth/connections') {
        if (failNextConnectionsGet) {
          failNextConnectionsGet = false;
          res.writeHead(500, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({ error: 'Database temporarily unavailable' }));
          return;
        }
        sendGet(connectionsPayload);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: `Unmocked ${path}` }));
      return;
    }

    const nonce = generateCspNonce();
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': buildHtmlCspHeader(nonce),
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.end(indexHtml.replaceAll('{{CSP_NONCE}}', nonce));
  });

  const port = await listen(server);
  const profileDir = await mkdtemp(join(tmpdir(), 'w2fu-integrations-test-'));
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--password-store=basic',
      '--use-mock-keychain',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--no-proxy-server',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );

  let browserCdp: CdpClient | null = null;
  let cdp: CdpClient | null = null;
  t.after(async () => {
    cdp?.close();
    await stopChrome(chrome, browserCdp);
    browserCdp?.close();
    await closeServer(server).catch(() => {});
    await rm(profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(
      () => {},
    );
  });

  const browserWsUrl = await waitForDevToolsUrl(chrome);
  const debugOrigin = new URL(browserWsUrl).origin.replace(/^ws/, 'http');
  browserCdp = await openCdp(browserWsUrl);
  const targetResponse = await fetch(`${debugOrigin}/json/new?about%3Ablank`, { method: 'PUT' });
  assert.equal(targetResponse.ok, true);
  const pageTarget = (await targetResponse.json()) as { webSocketDebuggerUrl?: string };
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected Chrome page target');

  const pageCdp = await openCdp(pageTarget.webSocketDebuggerUrl);
  cdp = pageCdp;
  const uncaughtErrors: string[] = [];
  cdp.on('Runtime.exceptionThrown', (params) => {
    const details = params?.exceptionDetails as { text?: string } | undefined;
    uncaughtErrors.push(details?.text || 'Uncaught exception');
  });
  await cdp.call('Page.enable');
  await cdp.call('Runtime.enable');
  await cdp.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.__w2fuCspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__w2fuCspViolations.push(e.violatedDirective + ':' + e.blockedURI);
      });
      window.__w2fuOpenedUrls = [];
      window.open = (url, target, features) => {
        window.__w2fuOpenedUrls.push({ url, target, features });
        return null;
      };
    `,
  });

  await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}/settings/integrations` });

  // Initial GET /api/wealth/connections fails -> show error + Retry without false-positive env warnings
  const loadErrorState = await waitFor<{
    errorText: string;
    hasRetry: boolean;
    bodyText: string;
  }>(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `(() => {
        const err = document.querySelector('[data-testid="integrations-load-error"]');
        const retry = document.querySelector('[data-testid="integrations-retry-btn"]');
        if (!err || !retry) return null;
        return {
          errorText: err.textContent || '',
          hasRetry: true,
          bodyText: document.body?.innerText || '',
        };
      })()`,
      returnByValue: true,
    });
    return (
      r.result as { value?: { errorText: string; hasRetry: boolean; bodyText: string } | null }
    )?.value;
  }, 'initial connections load error state');

  assert.match(loadErrorState.errorText, /Database temporarily unavailable/);
  assert.equal(loadErrorState.hasRetry, true);
  assert.equal(
    loadErrorState.bodyText.includes('WEALTH_ENCRYPTION_KEY'),
    false,
    'Must not show false-positive WEALTH_ENCRYPTION_KEY warning on load failure',
  );
  assert.equal(
    loadErrorState.bodyText.includes('Not Configured'),
    false,
    'Must not show false-positive SnapTrade Not Configured badge on load failure',
  );
  assert.equal(
    loadErrorState.bodyText.includes('Claim & Connect SimpleFIN'),
    false,
    'Must defer forms/tables until connections load succeeds',
  );

  // Click Retry -> loads full Integrations UI
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="integrations-retry-btn"]').click()`,
  });

  const initialText = await waitFor<string>(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `(() => {
        const text = document.body?.innerText || '';
        return text.includes('7 / 20 today') && text.includes('Connect Brokerage') ? text : '';
      })()`,
      returnByValue: true,
    });
    const val = (r.result as { value?: string })?.value;
    return val || false;
  }, 'IntegrationsSection content to load');

  assert.match(initialText, /SimpleFIN Bridge/i);
  assert.match(initialText, /7 \/ 20 today/);
  assert.match(initialText, /Re-auth required for Acme Bank/);
  assert.match(initialText, /SnapTrade/i);
  assert.match(initialText, /Configured/i);
  assert.match(initialText, /Connect Brokerage/i);
  assert.match(initialText, /awaiting merge review in Settings → Accounts/i);
  // Connections section must NOT render moved account-mapping or source-priority tables
  assert.equal(initialText.includes('Per-Account Source Priority'), false);
  assert.equal(initialText.includes('Provider Account Mapping'), false);

  // Submit SimpleFIN Setup Token -> input must be cleared immediately and never stored in Web Storage
  await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const setVal = (selector, value) => {
        const el = document.querySelector(selector);
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal('#sf-label', 'Second Bridge');
      setVal('#sf-setup-token', 'SUPER_SECRET_ONE_TIME_TOKEN');
      document.querySelector('[data-testid="simplefin-claim-btn"]').click();
    })()`,
  });

  await waitFor(
    async () =>
      postCalls.some((c) => c.path === '/api/wealth/connections/simplefin/claim') || false,
    'SimpleFIN claim POST',
  );

  const secretCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      tokenValue: document.querySelector('#sf-setup-token')?.value || '',
      localKeys: JSON.stringify(localStorage),
      sessionKeys: JSON.stringify(sessionStorage),
    }))()`,
    returnByValue: true,
  });
  const secretState = (
    secretCheck.result as {
      value?: { tokenValue: string; localKeys: string; sessionKeys: string };
    }
  )?.value;
  assert.equal(secretState?.tokenValue, '', 'Setup token input must clear immediately on submit');
  assert.equal(secretState?.localKeys.includes('SUPER_SECRET_ONE_TIME_TOKEN'), false);
  assert.equal(secretState?.sessionKeys.includes('SUPER_SECRET_ONE_TIME_TOKEN'), false);

  // Click Connect Brokerage -> calls portal endpoint and opens URL with noopener,noreferrer
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="snaptrade-connect-btn-20"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `window.__w2fuOpenedUrls.length > 0`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'SnapTrade portal window.open');

  const openedRes = await cdp.call('Runtime.evaluate', {
    expression: `window.__w2fuOpenedUrls`,
    returnByValue: true,
  });
  assert.deepEqual((openedRes.result as { value?: unknown })?.value, [
    {
      url: 'https://app.snaptrade.com/portal?session=readonly-test',
      target: '_blank',
      features: 'noopener,noreferrer',
    },
  ]);

  // SnapTrade disconnect fails with 502 -> shows force_local_delete escape hatch
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="disconnect-connection-btn-20"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="confirm-disconnect-btn"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'disconnect dialog');
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="confirm-disconnect-btn"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="force-local-delete-btn"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'force_local_delete retry button');
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="force-local-delete-btn"]').click()`,
  });
  await waitFor(
    async () =>
      postCalls.some(
        (c) => c.path === '/api/wealth/connections/20/delete' && c.body.force_local_delete === true,
      ) || false,
    'force_local_delete POST',
  );

  // Navigate from Connections -> Unified Settings -> Accounts Hub
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="connections-go-to-accounts-btn"]').click()`,
  });

  // Verify Needs Review pending badge, Merge button, and single Primary Data Source badge on Accounts hub
  const accountsHubState = await waitFor<{
    badge: string;
    hasMergeBtn: boolean;
    acct1Source: string;
  }>(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `(() => {
        const badge = document.querySelector('[data-testid="provider-status-101"]')?.textContent?.trim() || '';
        const hasMergeBtn = Boolean(document.querySelector('[data-testid="merge-existing-btn-101"]'));
        const acct1Source = document.querySelector('[data-testid="account-primary-source-1"]')?.textContent?.trim() || '';
        if (!badge || !acct1Source) return null;
        return { badge, hasMergeBtn, acct1Source };
      })()`,
      returnByValue: true,
    });
    return (
      r.result as { value?: { badge: string; hasMergeBtn: boolean; acct1Source: string } | null }
    )?.value;
  }, 'unified Accounts hub to render');
  assert.deepEqual(accountsHubState, {
    badge: 'Pending Review',
    hasMergeBtn: true,
    acct1Source: 'SnapTrade',
  });

  // Open Configure drawer on Account 1 -> Data Source tab -> test Re-link merge dialog (500 error + retry)
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="configure-account-btn-1"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="drawer-tab-source"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'Configure drawer');

  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="drawer-tab-source"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('#drawer-relink-select-102'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'drawer relink select 102');

  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('#drawer-relink-select-102')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[role="listbox"] [role="option"][data-value="2"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'relink dropdown option 2');
  await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      document.querySelector('[role="listbox"] [role="option"][data-value="2"]').click();
      setTimeout(() => document.querySelector('[data-testid="relink-btn-102"]').click(), 30);
    })()`,
  });

  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="confirm-merge-dialog"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'confirm_merge dialog');

  // First Confirm Merge submit fails with 500 -> show inline error inside dialog while staying open
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="confirm-merge-submit-btn"]').click()`,
  });
  const mergeErrorText = await waitFor<string>(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="confirm-merge-dialog"] [data-testid="confirm-merge-error"]')?.textContent || ''`,
      returnByValue: true,
    });
    const val = (r.result as { value?: string })?.value;
    return val || false;
  }, 'inline confirm merge error');
  assert.match(mergeErrorText, /Canonical account merge conflict \(500\)/);

  // Retry Confirm Merge -> succeeds and closes dialog
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="confirm-merge-submit-btn"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `!document.querySelector('[data-testid="confirm-merge-dialog"]')`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'confirm_merge dialog to close after retry');
  assert.ok(
    postCalls.filter(
      (c) => c.path === '/api/wealth/provider-accounts/102/link' && c.body.confirm_merge === true,
    ).length >= 2,
    'Expected Confirm Merge to retry POST with confirm_merge: true',
  );

  // Re-open Configure drawer on Account 1 and switch single Primary Data Source to Manual -> posts primary_source_priority
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="configure-account-btn-1"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="drawer-tab-source"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'Configure drawer reopened');
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="drawer-tab-source"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="primary-source-radio-manual"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'primary source radio manual');
  await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      document.querySelector('[data-testid="primary-source-radio-manual"]').click();
      document.querySelector('[data-testid="drawer-save-account-btn"]').click();
    })()`,
  });
  await waitFor(
    async () =>
      postCalls.some(
        (c) =>
          c.path === '/api/accounts/1/update' && c.body.primary_source_priority === 'manual_only',
      ) || false,
    'unified account primary_source_priority POST',
  );

  // Soft-remove Account 2 -> confirm dialog -> hides row -> Show removed -> Restore
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="remove-account-btn-2"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="confirm-remove-account-btn"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'remove account confirmation dialog');
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="confirm-remove-account-btn"]').click()`,
  });
  await waitFor(
    async () => postCalls.some((c) => c.path === '/api/accounts/2/archive') || false,
    'account archive POST',
  );
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="show-removed-accounts-checkbox"]')) && !document.querySelector('[data-testid="account-row-2"]')`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'removed account hidden and Show removed checkbox shown');

  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="show-removed-accounts-checkbox"]').click()`,
  });
  await waitFor(async () => {
    const r = await pageCdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="restore-account-btn-2"]'))`,
      returnByValue: true,
    });
    return (r.result as { value?: boolean })?.value || false;
  }, 'restore account button visible');
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="restore-account-btn-2"]').click()`,
  });
  await waitFor(
    async () => postCalls.some((c) => c.path === '/api/accounts/2/restore') || false,
    'account restore POST',
  );

  // Verify zero CSP violations and zero uncaught errors
  const cspRes = await cdp.call('Runtime.evaluate', {
    expression: `window.__w2fuCspViolations`,
    returnByValue: true,
  });
  assert.deepEqual((cspRes.result as { value?: string[] })?.value, []);
  assert.deepEqual(uncaughtErrors, []);
});
