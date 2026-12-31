import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildHtmlCspHeader, generateCspNonce } from '../../api/src/security.js';

const distDirUrl = new URL('../dist/', import.meta.url);
const indexHtmlUrl = new URL('index.html', distDirUrl);
const uiCssUrl = new URL('static/ui.css', distDirUrl);
const frontendSrcDir = fileURLToPath(new URL('../src/', import.meta.url));
const chromeBin =
  process.env.GOOGLE_CHROME_BIN || process.env.CHROME_BIN || '/usr/bin/google-chrome';

interface CdpMessage {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message: string };
}

interface CdpClient {
  call: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => void;
}

interface ResponsiveMetrics {
  ready: string;
  viewportWidth: number;
  pageScrollWidth: number;
  hasTarget: boolean;
  tableClientWidth: number;
  tableScrollWidth: number;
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
    const appendStderr = (chunk: string) => {
      stderrTail += chunk;
      if (stderrTail.length > 16_384) {
        stderrTail = stderrTail.slice(-16_384);
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      stderr.off('data', onData);
      chrome.off('error', onError);
      chrome.off('exit', onExit);
    };

    const onData = (chunk: Buffer | string) => {
      appendStderr(chunk.toString());
      const match = stderrTail.match(/DevTools listening on (ws:\/\/\S+)/);
      const wsUrl = match?.[1];
      if (wsUrl) {
        cleanup();
        stderr.resume();
        resolve(wsUrl);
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
          `Chrome exited before DevTools was ready (code=${code}, signal=${signal})\n${stderrTail.trim()}`,
        ),
      );
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for Chrome DevTools\n${stderrTail.trim()}`,
        ),
      );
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
  let nextId = 1;

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', (err) => reject(err), { once: true });
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as CdpMessage;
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
  socket.addEventListener('close', () => {
    rejectPending(new Error('Chrome DevTools connection closed'));
  });
  socket.addEventListener('error', () => {
    rejectPending(new Error('Chrome DevTools connection failed'));
  });

  return {
    call(method: string, params: Record<string, unknown> = {}) {
      if (socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('Chrome DevTools connection is not open'));
      }
      const id = nextId;
      nextId += 1;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise<Record<string, unknown>>((resolve, reject) =>
        pending.set(id, { resolve, reject }),
      );
    },
    close() {
      socket.close();
    },
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForExit(exited: Promise<unknown[]>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopChrome(chrome: ChildProcess, browserCdp: CdpClient | undefined): Promise<void> {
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

  let terminated = false;
  if (browserCdp) {
    try {
      await withTimeout(browserCdp.call('Browser.close'), 2000);
    } catch {
      // Fall back to process signals when Chrome closes the socket first.
    }
    terminated = await waitForExit(exited, 5000);
  }
  if (!terminated && chrome.exitCode === null && chrome.signalCode === null) {
    signal('SIGTERM');
    terminated = await waitForExit(exited, 5000);
  }
  if (!terminated && chrome.exitCode === null && chrome.signalCode === null) {
    signal('SIGKILL');
    terminated = await waitForExit(exited, 5000);
    if (!terminated) throw new Error('Chrome did not exit after SIGKILL');
  }
}

const STATIC_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function makeAccount(id: number, institution: string, label: string) {
  return {
    id,
    institution,
    account_label: label,
    account_last4: String(1000 + id),
    owner: 'user',
    tax_wrapper: 'taxable',
    plan_number: '',
    is_active: true,
    assumptions_json: { notes: 'Fixture account with a deliberately long descriptive note' },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

const API_STUBS: Record<string, unknown> = {
  '/api/auth/me': { username: 'demo', csrf_token: 'test-csrf' },
  '/api/config/nextcloud': { nextcloud_tax_path: '/Taxes', connection: { reachable: true } },
  '/api/settings/household': {
    settings: {
      owners: {
        user: { display_name: 'Primary', keywords: [] },
        spouse: { display_name: 'Spouse', keywords: [] },
        joint: { display_name: 'Joint', keywords: ['joint'] },
      },
      filing_status: 'mfj',
      state_settings: {
        mode: 'auto',
        resident_state: null,
        non_resident_states: [],
        custom_state_configs: {},
      },
      nextcloud_tax_root: '/Taxes',
    },
    state_catalog: [],
    detected_states: [],
    active_states: [],
    roles: {},
  },
  '/api/documents': { documents: [] },
  '/api/documents/groups': {
    groups: [],
    available_years: [2026],
    has_unassigned_year: false,
    available_owners: [],
    total_documents: 0,
    total_missing_periods: 0,
  },
  '/api/accounts': {
    accounts: [
      makeAccount(1, 'Fidelity Investments', 'Individual Brokerage Account'),
      makeAccount(2, 'Charles Schwab', 'Joint Brokerage Account'),
      makeAccount(3, 'Morgan Stanley at Work', 'Equity Compensation Account'),
    ],
  },
  '/api/label-mappings': { label_mappings: [] },
  '/api/rsu/grants': { grants: [] },
  '/api/rsu/prices': { stock_price_enabled: false, quotes: {} },
  '/api/spends/overview': {
    owner: 'overall',
    include_half_joint: false,
    period: '3M',
    window_start: '2026-10-01',
    window_end: '2026-12-31',
    observed_days: 92,
    gross_spend_cents: 14250,
    refund_offset_cents: 0,
    total_spend_cents: 14250,
    prior_period_spend_cents: 0,
    delta_pct: null,
    monthly_avg_cents: 4714,
    transaction_count: 1,
    categorized_count: 1,
    uncategorized_count: 0,
    coverage_pct: 100,
    excluded_count: 0,
    top_category: {
      category_id: 1,
      name: 'Groceries',
      group_name: 'Everyday',
      color: '#0f766e',
      total_cents: 14250,
      pct: 100,
      tx_count: 1,
    },
    by_category: [
      {
        category_id: 1,
        name: 'Groceries',
        group_name: 'Everyday',
        color: '#0f766e',
        total_cents: 14250,
        pct: 100,
        tx_count: 1,
      },
    ],
    monthly_trend: [
      {
        month: '2026-12',
        label: 'Dec',
        total_cents: 14250,
        slices: [{ category_id: 1, name: 'Groceries', color: '#0f766e', total_cents: 14250 }],
      },
    ],
    actual_connection: null,
  },
  '/api/spends/categories': {
    categories: [
      {
        id: 1,
        connection_id: null,
        name: 'Groceries',
        group_name: 'Everyday',
        color: '#0f766e',
        source: 'builtin',
        external_id: null,
        is_income: false,
        is_hidden: false,
        sort_order: 1,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ],
  },
  '/api/spends/transactions': {
    owner: 'overall',
    include_half_joint: false,
    period: '3M',
    total_count: 1,
    limit: 50,
    offset: 0,
    transactions: [
      {
        id: 501,
        account_id: 1,
        account_label: 'Chase Sapphire Reserve',
        account_owner: 'joint',
        posted_date: '2026-12-20',
        amount_cents: -14250,
        spend_cents: 14250,
        currency: 'USD',
        payee: 'TRADER JOES #142',
        normalized_payee: "Trader Joe's",
        description: 'TRADER JOES #142 SAN FRANCISCO CA',
        mcc_code: '5411',
        spend_category_id: 1,
        spend_category_name: 'Groceries',
        spend_category_group: 'Everyday',
        spend_category_color: '#0f766e',
        spend_category_source: 'mcc',
        spend_category_locked: false,
      },
    ],
  },
  '/api/spends/rules': {
    actual_rules: [],
    custom_rules: [],
    actual_connection: null,
  },
  '/api/spends/actual/config': {
    connection: null,
    encryption_key_configured: true,
    allow_http: false,
    allowed_hosts: [],
  },
};

/**
 * Serves the real production build (apps/web/dist) on 127.0.0.1 exactly like the API server:
 * a fresh CSP nonce per HTML response, strict CSP header, and static assets from dist/static.
 */
async function startAppServer(authenticated: boolean): Promise<{ server: Server; port: number }> {
  const indexTemplate = await readFile(indexHtmlUrl, 'utf8');
  const server = createServer((request, response) => {
    const reqPath = (request.url ?? '/').split('?')[0] ?? '/';
    if (reqPath.startsWith('/static/')) {
      const rel = reqPath.slice('/static/'.length);
      const ext = extname(rel);
      if (rel.includes('..') || !STATIC_TYPES[ext]) {
        response.writeHead(404, { Connection: 'close' }).end();
        return;
      }
      readFile(new URL(`static/${rel}`, distDirUrl))
        .then((body) => {
          response.writeHead(200, { Connection: 'close', 'Content-Type': STATIC_TYPES[ext] });
          response.end(body);
        })
        .catch(() => response.writeHead(404, { Connection: 'close' }).end());
      return;
    }
    if (reqPath.startsWith('/api/')) {
      if (reqPath === '/api/auth/me' && !authenticated) {
        response.writeHead(401, { Connection: 'close', 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'Authentication required' }));
        return;
      }
      const body = API_STUBS[reqPath] ?? {};
      response.writeHead(200, { Connection: 'close', 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
      return;
    }
    const nonce = generateCspNonce();
    response.writeHead(200, {
      Connection: 'close',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': buildHtmlCspHeader(nonce),
      'Cache-Control': 'no-store',
    });
    response.end(indexTemplate.replaceAll('{{CSP_NONCE}}', nonce));
  });
  const port = await listen(server);
  return { server, port };
}

async function launchChrome(
  t: { after: (fn: () => unknown) => void },
  prefix: string,
): Promise<{ debugOrigin: string; browserCdp: CdpClient }> {
  const profileDir = await mkdtemp(join(tmpdir(), prefix));
  let browserCdp: CdpClient | undefined;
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
    { detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const devToolsUrlPromise = waitForDevToolsUrl(chrome);
  t.after(async () => {
    await stopChrome(chrome, browserCdp);
    browserCdp?.close();
    await rm(profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const wsUrl = await devToolsUrlPromise;
  browserCdp = await openCdp(wsUrl);
  return { debugOrigin: new URL(wsUrl).origin.replace(/^ws/, 'http'), browserCdp };
}

async function openPage(debugOrigin: string, url: string): Promise<CdpClient> {
  const targetResponse = await fetch(`${debugOrigin}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  });
  assert.equal(targetResponse.ok, true);
  const target = (await targetResponse.json()) as { webSocketDebuggerUrl: string };
  const cdp = await openCdp(target.webSocketDebuggerUrl);
  await cdp.call('Page.enable');
  await cdp.call('Runtime.enable');
  return cdp;
}

async function setViewport(cdp: CdpClient, width: number, height: number): Promise<void> {
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    screenWidth: width,
    screenHeight: height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

async function collectMetrics(
  cdp: CdpClient,
  readySelector: string,
  tableSelector: string | null,
  expectedWidth: number,
): Promise<ResponsiveMetrics | undefined> {
  let metrics: ResponsiveMetrics | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const result = await cdp.call('Runtime.evaluate', {
        expression: `(() => {
          const target = document.querySelector(${JSON.stringify(readySelector)});
          const table = ${tableSelector ? `document.querySelector(${JSON.stringify(tableSelector)})` : 'null'};
          return {
            ready: document.readyState,
            viewportWidth: window.innerWidth,
            pageScrollWidth: document.documentElement.scrollWidth,
            hasTarget: Boolean(target),
            tableClientWidth: table?.clientWidth ?? 0,
            tableScrollWidth: table?.scrollWidth ?? 0,
          };
        })()`,
        returnByValue: true,
      });
      metrics = (result.result as { value?: ResponsiveMetrics } | undefined)?.value;
      if (
        metrics?.ready === 'complete' &&
        metrics.hasTarget &&
        metrics.viewportWidth === expectedWidth &&
        (!tableSelector || metrics.tableClientWidth > 0)
      ) {
        // Allow one more frame for layout to settle after data loads.
        await new Promise((resolve) => {
          setTimeout(resolve, 150);
        });
        const settled = await cdp.call('Runtime.evaluate', {
          expression: `(() => {
            const table = ${tableSelector ? `document.querySelector(${JSON.stringify(tableSelector)})` : 'null'};
            return {
              ready: document.readyState,
              viewportWidth: window.innerWidth,
              pageScrollWidth: document.documentElement.scrollWidth,
              hasTarget: true,
              tableClientWidth: table?.clientWidth ?? 0,
              tableScrollWidth: table?.scrollWidth ?? 0,
            };
          })()`,
          returnByValue: true,
        });
        return (settled.result as { value?: ResponsiveMetrics } | undefined)?.value;
      }
    } catch {
      // Navigation can briefly invalidate the execution context; retry.
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  return metrics;
}

test('built MUI login view fits 375px and 1440px viewports with zero horizontal page overflow', async (t) => {
  const { server, port } = await startAppServer(false);
  t.after(() => closeServer(server));
  const { debugOrigin } = await launchChrome(t, 'w2fu-resp-login-');
  const cdp = await openPage(debugOrigin, 'about:blank');
  t.after(() => cdp.close());

  for (const [width, height] of [
    [375, 812],
    [1440, 900],
  ] as const) {
    await setViewport(cdp, width, height);
    await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    const metrics = await collectMetrics(cdp, 'input[type="password"]', null, width);
    assert.ok(
      metrics?.hasTarget,
      `Login view did not render at ${width}px: ${JSON.stringify(metrics)}`,
    );
    assert.ok(
      metrics.pageScrollWidth <= metrics.viewportWidth,
      `Login view widened ${width}px page: ${JSON.stringify(metrics)}`,
    );
  }
});

test('built MUI shell keeps wide Settings tables scrolling locally at 375px and fits 1440px', async (t) => {
  const { server, port } = await startAppServer(true);
  t.after(() => closeServer(server));
  const { debugOrigin } = await launchChrome(t, 'w2fu-resp-shell-');
  const cdp = await openPage(debugOrigin, 'about:blank');
  t.after(() => cdp.close());

  const tableSelector = '.settings-content .MuiTableContainer-root';

  await setViewport(cdp, 375, 812);
  await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}/settings/accounts` });
  const mobile = await collectMetrics(cdp, tableSelector, tableSelector, 375);
  assert.ok(mobile?.hasTarget, `Accounts table did not render at 375px: ${JSON.stringify(mobile)}`);
  assert.ok(
    mobile.tableScrollWidth > mobile.tableClientWidth,
    `Accounts table must exercise local horizontal overflow at 375px: ${JSON.stringify(mobile)}`,
  );
  assert.ok(
    mobile.pageScrollWidth <= mobile.viewportWidth,
    `Page widened instead of containing the table at 375px: ${JSON.stringify(mobile)}`,
  );

  await setViewport(cdp, 1440, 900);
  const desktop = await collectMetrics(cdp, tableSelector, tableSelector, 1440);
  assert.ok(
    desktop?.hasTarget,
    `Accounts table did not render at 1440px: ${JSON.stringify(desktop)}`,
  );
  assert.ok(
    desktop.pageScrollWidth <= desktop.viewportWidth,
    `Shell widened 1440px page: ${JSON.stringify(desktop)}`,
  );

  // Verify Option 1C header + Taxes sub-tab card + Spends page fit 375px & 1440px with zero horizontal overflow
  for (const [routePath, readySel] of [
    ['/taxes/rsu', '[data-testid="taxes-subnav-card"]'],
    ['/spends', '[data-testid="spends-view"]'],
  ] as const) {
    await setViewport(cdp, 375, 812);
    await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}${routePath}` });
    const mobileMetrics = await collectMetrics(cdp, readySel, null, 375);
    assert.ok(
      mobileMetrics?.hasTarget,
      `${routePath} did not render ${readySel} at 375px: ${JSON.stringify(mobileMetrics)}`,
    );
    assert.ok(
      mobileMetrics.pageScrollWidth <= mobileMetrics.viewportWidth,
      `${routePath} overflowed 375px viewport: ${JSON.stringify(mobileMetrics)}`,
    );

    await setViewport(cdp, 1440, 900);
    const desktopMetrics = await collectMetrics(cdp, readySel, null, 1440);
    assert.ok(
      desktopMetrics?.hasTarget,
      `${routePath} did not render ${readySel} at 1440px: ${JSON.stringify(desktopMetrics)}`,
    );
    assert.ok(
      desktopMetrics.pageScrollWidth <= desktopMetrics.viewportWidth,
      `${routePath} overflowed 1440px viewport: ${JSON.stringify(desktopMetrics)}`,
    );
  }
});

async function collectTsxFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectTsxFiles(full)));
    } else if (entry.name.endsWith('.tsx')) {
      results.push(full);
    }
  }
  return results;
}

test('frontend TSX components use MUI sx instead of inline style attributes (CSP nonce styling)', async () => {
  const files = await collectTsxFiles(frontendSrcDir);
  assert.ok(files.length > 0, 'Expected frontend TSX files');
  const violations: string[] = [];
  for (const file of files) {
    const src = await readFile(file, 'utf8');
    if (/\bstyle\s*=\s*\{\{/.test(src) || /\bstyle\s*=\s*["']/.test(src)) {
      violations.push(file);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Found forbidden inline style attributes in: ${violations.join(', ')}`,
  );
});

test('bundled ui.css and index.html contain zero external http(s) URLs or @import rules', async () => {
  const [uiCss, indexHtml] = await Promise.all([
    readFile(uiCssUrl, 'utf8'),
    readFile(indexHtmlUrl, 'utf8'),
  ]);
  assert.equal(
    /https?:\/\//i.test(uiCss),
    false,
    'dist/static/ui.css must not contain http(s) URLs',
  );
  assert.equal(/@import\b/i.test(uiCss), false, 'dist/static/ui.css must not contain @import');
  assert.equal(
    /(?:src|href)\s*=\s*["']https?:\/\//i.test(indexHtml),
    false,
    'dist/index.html must not reference external URLs',
  );
  assert.ok(
    indexHtml.includes('{{CSP_NONCE}}'),
    'dist/index.html must carry the CSP nonce placeholder',
  );
});
