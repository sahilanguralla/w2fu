import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const indexHtmlUrl = new URL('../../static/index.html', import.meta.url);
const styleCssUrl = new URL('../../static/style.css', import.meta.url);
const uiJsUrl = new URL('../../static/ui.js', import.meta.url);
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
    const stderr = chrome.stderr;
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
  const listeners = new Map<string, Array<(params: Record<string, unknown> | undefined) => void>>();
  let nextId = 1;

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', (err) => reject(err), { once: true });
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as CdpMessage;
    if (message.method && listeners.has(message.method)) {
      for (const fn of listeners.get(message.method) ?? []) {
        fn(message.params);
      }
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
      const id = nextId;
      nextId += 1;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise<Record<string, unknown>>((resolve, reject) =>
        pending.set(id, { resolve, reject }),
      );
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

test('production ui.js renders authenticated shell and all 5 tabs with zero uncaught errors', async (t) => {
  const [indexHtml, styleCss, uiJs] = await Promise.all([
    readFile(indexHtmlUrl, 'utf8'),
    readFile(styleCssUrl, 'utf8'),
    readFile(uiJsUrl, 'utf8'),
  ]);

  const apiStubs: Record<string, unknown> = {
    '/api/auth/me': { username: 'demo' },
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
      state_catalog: [
        {
          code: 'CA',
          name: 'California',
          has_income_tax: true,
          engine: 'built_in',
          default_flat_rate: 0.093,
        },
        {
          code: 'TX',
          name: 'Texas',
          has_income_tax: false,
          engine: 'no_income_tax',
          default_flat_rate: 0.0,
        },
      ],
      detected_states: [],
      active_states: [],
      roles: {},
    },
    '/api/documents': { documents: [] },
    '/api/tax/2026/summary': {
      annual: { combined: {}, federal: {}, california: {}, new_york: {}, payroll: {} },
      quarterly: { as_of_date: '2026-11-30', jurisdictions: {} },
      reconciliation_warnings: [],
      estimated_payments: [],
    },
    '/api/tax/2026/waterfall': { tax_year: 2026, stages: [] },
    '/api/rsu/grants': { grants: [] },
    '/api/withholding/plan': {
      target_year: 2027,
      baselines: { user: {}, spouse: {} },
      paychecks_per_year: { user: 24, spouse: 12 },
      projected_income: {},
      projected_withholding: {},
      annual_taxes: { federal: {}, california: {}, new_york: {}, combined: {} },
      targets: {
        safe_harbor: { federal: {}, california: {}, new_york: {} },
        zero_april_balance: { federal: {}, california: {}, new_york: {} },
      },
    },
    '/api/accounts': { accounts: [] },
    '/api/prior-year/2025': { prior_year_return: null },
    '/api/tax-configs/2026': {
      config: {
        fed_ordinary_brackets: [],
        fed_ltcg_brackets: [],
        ca_brackets: [],
        ny_brackets: [],
      },
      is_default: true,
    },
    '/api/label-mappings': { label_mappings: [] },
    '/api/auto-filing/preview': { previews: [] },
    '/api/auto-filing/history': { moves: [] },
  };

  const server = createServer((request, response) => {
    const reqUrl = new URL(request.url || '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;

    if (path === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
      response.end(indexHtml);
      return;
    }
    if (path === '/static/style.css') {
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', Connection: 'close' });
      response.end(styleCss);
      return;
    }
    if (path === '/static/ui.js') {
      response.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        Connection: 'close',
      });
      response.end(uiJs);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(apiStubs, path)) {
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        Connection: 'close',
      });
      response.end(JSON.stringify(apiStubs[path]));
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      Connection: 'close',
    });
    response.end('{}');
  });

  const port = await listen(server);
  t.after(() => closeServer(server));

  const profileDir = await mkdtemp(join(tmpdir(), 'w2fu-render-'));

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
  const debugOrigin = new URL(wsUrl).origin.replace(/^ws/, 'http');
  browserCdp = await openCdp(wsUrl);
  const targetResponse = await fetch(
    `${debugOrigin}/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/`)}`,
    { method: 'PUT' },
  );
  assert.equal(targetResponse.ok, true);
  const target = (await targetResponse.json()) as { webSocketDebuggerUrl: string };
  const cdp = await openCdp(target.webSocketDebuggerUrl);
  t.after(() => cdp.close());

  const uncaughtErrors: string[] = [];
  cdp.on('Runtime.exceptionThrown', (params) => {
    const details = params?.exceptionDetails as { text?: string } | undefined;
    uncaughtErrors.push(details?.text || 'Runtime exception');
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params?.type === 'error') {
      const args = Array.isArray(params.args)
        ? (params.args as Array<{ value?: unknown; description?: string }>)
        : [];
      const text = args.map((a) => String(a.value || a.description || '')).join(' ');
      uncaughtErrors.push(`console.error: ${text}`);
    }
  });

  await cdp.call('Page.enable');
  await cdp.call('Runtime.enable');
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    screenWidth: 1280,
    screenHeight: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.reload', { ignoreCache: true });

  let ready = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const evalRes = await cdp.call('Runtime.evaluate', {
      expression: `(() => ({
        title: document.querySelector('.topbar-title')?.textContent || '',
        tabs: document.querySelectorAll('.nav-tab').length,
        rootLen: (document.querySelector('#root')?.textContent || '').trim().length,
      }))()`,
      returnByValue: true,
    });
    const resultObj = evalRes.result as
      { value?: { title?: string; tabs?: number; rootLen?: number } } | undefined;
    const val = resultObj?.value;
    if (val && val.title === 'w2fu' && val.tabs === 5 && (val.rootLen ?? 0) > 50) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  assert.equal(
    ready,
    true,
    `App shell did not mount cleanly. Errors: ${JSON.stringify(uncaughtErrors)}`,
  );

  for (let idx = 0; idx < 5; idx += 1) {
    await cdp.call('Runtime.evaluate', {
      expression: `document.querySelectorAll('.nav-tab')[${idx}].click()`,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const checkRes = await cdp.call('Runtime.evaluate', {
      expression: `(document.querySelector('#root')?.textContent || '').trim().length`,
      returnByValue: true,
    });
    const checkVal = (checkRes.result as { value?: number } | undefined)?.value ?? 0;
    assert.ok(checkVal > 50, `Tab ${idx} rendered empty root`);
  }

  assert.deepEqual(
    uncaughtErrors,
    [],
    `Expected 0 runtime/console errors, got: ${JSON.stringify(uncaughtErrors)}`,
  );
});
