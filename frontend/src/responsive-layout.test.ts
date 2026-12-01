import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const cssUrl = new URL('../../static/style.css', import.meta.url);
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
  localClientWidth: number;
  localScrollWidth: number;
  inspectorClientWidth: number;
  inspectorScrollWidth: number;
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

test('wide Phase 2 tables scroll locally without widening a 375px page', async (t) => {
  const css = await readFile(cssUrl, 'utf8');
  const html = `<!doctype html>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>${css}</style>
    <style>.fixture-wide-table { min-width: 900px; }</style>
    <div class="app-shell">
      <main class="view-container">
        <div class="dashboard-view">
          <section class="card-panel">
            <div class="table-card">
              <div class="table-scroll" id="local-scroll">
                <table class="data-table fixture-wide-table">
                  <thead><tr>${Array.from({ length: 10 }, (_, i) => `<th>Column ${i + 1}</th>`).join('')}</tr></thead>
                  <tbody><tr>${Array.from({ length: 10 }, (_, i) => `<td>Value ${i + 1}</td>`).join('')}</tr></tbody>
                </table>
              </div>
            </div>
          </section>
        </div>
      </main>
      <main class="workspace">
        <aside class="panel sidebar">Document list</aside>
        <section class="panel inspector-pane">
          <section class="inspector-section" aria-label="Parsed line items">
            <div class="table-scroll" id="inspector-scroll">
              <table class="data-table fixture-wide-table">
                <thead><tr>${Array.from({ length: 10 }, (_, i) => `<th>Line item ${i + 1}</th>`).join('')}</tr></thead>
                <tbody><tr>${Array.from({ length: 10 }, (_, i) => `<td>Value ${i + 1}</td>`).join('')}</tr></tbody>
              </table>
            </div>
          </section>
        </section>
      </main>
    </div>`;

  const server = createServer((_request, response) => {
    response.writeHead(200, {
      Connection: 'close',
      'Content-Type': 'text/html; charset=utf-8',
    });
    response.end(html);
  });
  const port = await listen(server);
  t.after(() => closeServer(server));

  const profileDir = await mkdtemp(join(tmpdir(), 'w2fu-chrome-'));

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
    {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  const devToolsUrlPromise = waitForDevToolsUrl(chrome);
  t.after(async () => {
    await stopChrome(chrome, browserCdp);
    browserCdp?.close();
    await rm(profileDir, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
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

  await cdp.call('Page.enable');
  await cdp.call('Runtime.enable');
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 375,
    height: 812,
    screenWidth: 375,
    screenHeight: 812,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.reload', { ignoreCache: true });

  let metrics: ResponsiveMetrics | undefined;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const result = await cdp.call('Runtime.evaluate', {
        expression: `(() => {
          const local = document.querySelector('#local-scroll');
          const inspector = document.querySelector('#inspector-scroll');
          return {
            ready: document.readyState,
            viewportWidth: window.innerWidth,
            pageScrollWidth: document.documentElement.scrollWidth,
            localClientWidth: local?.clientWidth ?? 0,
            localScrollWidth: local?.scrollWidth ?? 0,
            inspectorClientWidth: inspector?.clientWidth ?? 0,
            inspectorScrollWidth: inspector?.scrollWidth ?? 0,
          };
        })()`,
        returnByValue: true,
      });
      const resultObj = result.result as { value?: ResponsiveMetrics } | undefined;
      metrics = resultObj?.value;
      if (metrics?.ready === 'complete' && metrics.localClientWidth > 0) break;
    } catch {
      // Reload can briefly invalidate the execution context; retry below.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  assert.ok(metrics, 'Chrome did not return responsive-layout metrics');
  assert.equal(metrics.viewportWidth, 375);
  assert.ok(
    metrics.localScrollWidth > metrics.localClientWidth,
    `fixture must exercise local overflow: ${JSON.stringify(metrics)}`,
  );
  assert.ok(
    metrics.inspectorScrollWidth > metrics.inspectorClientWidth,
    `inspector must exercise local overflow: ${JSON.stringify(metrics)}`,
  );
  assert.ok(
    metrics.pageScrollWidth <= metrics.viewportWidth,
    `page widened instead of containing the table: ${JSON.stringify(metrics)}`,
  );
});
