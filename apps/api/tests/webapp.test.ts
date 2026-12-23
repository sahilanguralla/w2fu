import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { NextcloudWebDavClient } from '../src/nextcloud-client.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword, SlidingWindowRateLimiter } from '../src/security.js';
import { SyncService } from '../src/sync-service.js';
import { createApp, main, type WebAppInstance } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { makeEncryptedPdfBytes, makeTextPdfBytes } from './helpers/pdf-fixtures.js';
import { TestClient } from './helpers/test-server.js';

interface Harness {
  dir: string;
  staticDir: string;
  cacheDir: string;
  db: FakeDatabase;
  logs: string[];
  instance: WebAppInstance;
  client: TestClient;
  adminPassword: string;
  ncAppPassword: string;
  close(): Promise<void>;
}

async function createHarness(opts?: {
  ncUrl?: string;
  secureCookies?: boolean;
  appOrigin?: string;
  loginRateLimiter?: SlidingWindowRateLimiter;
  apiRateLimiter?: SlidingWindowRateLimiter;
}): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-webapp-test-'));
  const cacheDir = path.join(dir, 'cache');
  const staticDir = path.join(dir, 'static');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(
    path.join(staticDir, 'index.html'),
    '<html><head><meta name="csp-nonce" content="{{CSP_NONCE}}" /></head><body>w2fu ui</body></html>',
    'utf8',
  );
  writeFileSync(path.join(staticDir, 'styles.css'), 'body { color: #111; }\n', 'utf8');
  writeFileSync(path.join(staticDir, 'ui.js'), 'console.log("ok");\n', 'utf8');
  // Sibling secret outside staticDir to prove /static/../secret.txt never escapes
  writeFileSync(path.join(dir, 'secret.txt'), 'TOP_SECRET_DO_NOT_SERVE', 'utf8');

  const adminPassword = 'StrongAdminPassword!123';
  const ncAppPassword = 'super-secret-nextcloud-token-xyz';
  const db = new FakeDatabase();
  const pwHash = await hashPassword(adminPassword);
  await db.ensureAdminUser('admin', pwHash);

  const config = loadConfig({
    DATABASE_HOST: 'localhost',
    DATABASE_USER: 'app',
    DATABASE_NAME: 'tax_estimator',
    DATABASE_PASSWORD: 'dbsecret',
    NEXTCLOUD_URL: opts?.ncUrl ?? 'https://nc.example.com',
    NEXTCLOUD_USERNAME: 'taxuser',
    NEXTCLOUD_APP_PASSWORD: ncAppPassword,
    NEXTCLOUD_TAX_PATH: '/Taxes',
    NEXTCLOUD_SYNC_INTERVAL_SECONDS: '3600',
    ALLOW_HTTP_NEXTCLOUD_FOR_TESTS: opts?.ncUrl?.startsWith('http://') ? '1' : '0',
    ALLOW_INSECURE_TEST_COOKIES: opts?.secureCookies ? '0' : '1',
    CACHE_DIR: cacheDir,
    LISTEN_HOST: '127.0.0.1',
    LISTEN_PORT: '8080',
    SECURE_COOKIES: opts?.secureCookies ? '1' : '0',
    APP_ORIGIN:
      opts?.appOrigin ?? (opts?.secureCookies ? 'https://127.0.0.1:8080' : 'http://127.0.0.1:8080'),
  });

  const pdfCache = new SafePdfCache(cacheDir);
  const ncClient = new NextcloudWebDavClient(
    config.nextcloudUrl,
    config.nextcloudUsername,
    config.nextcloudAppPassword,
    config.nextcloudTaxPath,
  );
  const syncService = new SyncService(db, ncClient, pdfCache, {
    nextcloudAppPasswordForRedaction: config.nextcloudAppPassword,
  });

  const logs: string[] = [];
  const instance = createApp({
    config,
    db,
    syncService,
    pdfCache,
    nextcloudClient: ncClient,
    staticDir,
    startBackgroundSync: false,
    loginRateLimiter: opts?.loginRateLimiter,
    apiRateLimiter: opts?.apiRateLimiter,
    logError: (msg) => logs.push(msg),
  });
  const client = await TestClient.create(instance.app);

  return {
    dir,
    staticDir,
    cacheDir,
    db,
    logs,
    instance,
    client,
    adminPassword,
    ncAppPassword,
    async close() {
      await client.close();
      await instance.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function loginAdmin(h: Harness): Promise<string> {
  const resp = await h.client.post('/api/auth/login', {
    json: { username: 'admin', password: h.adminPassword },
  });
  assert.equal(resp.status, 200);
  const payload = await resp.json<{ csrf_token: string }>();
  assert.ok(payload.csrf_token);
  return payload.csrf_token;
}

describe('WebApp Express Integration Tests', () => {
  it('sets security headers and blocks static path traversal even on unnormalized raw socket requests', async () => {
    const h = await createHarness();
    try {
      const health = await h.client.get('/api/health');
      assert.equal(health.status, 200);
      assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(health.headers.get('x-frame-options'), 'DENY');
      assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
      assert.ok(
        (health.headers.get('content-security-policy') ?? '').includes("default-src 'self'"),
      );
      assert.equal(health.headers.get('cache-control'), 'no-store');

      const root = await h.client.get('/');
      assert.equal(root.status, 200);
      const rootHtml = await root.text();
      assert.ok(rootHtml.includes('w2fu ui'));
      assert.equal(rootHtml.includes('{{CSP_NONCE}}'), false);
      assert.equal(root.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(root.headers.get('cache-control'), 'no-store');
      const nonceMatch1 = /content="([^"]+)"/.exec(rootHtml);
      assert.ok(nonceMatch1?.[1], 'Expected CSP nonce meta tag in HTML');
      const csp1 = root.headers.get('content-security-policy') ?? '';
      assert.ok(csp1.includes(`'nonce-${nonceMatch1[1]}'`));
      assert.ok(csp1.includes("script-src 'self'"));

      const root2 = await h.client.get('/');
      assert.equal(root2.status, 200);
      const rootHtml2 = await root2.text();
      const nonceMatch2 = /content="([^"]+)"/.exec(rootHtml2);
      assert.ok(nonceMatch2?.[1]);
      assert.notEqual(
        nonceMatch1[1],
        nonceMatch2[1],
        'Each HTML response must get a fresh CSP nonce',
      );

      const staticCss = await h.client.get('/static/styles.css');
      assert.equal(staticCss.status, 200);

      const missingStatic = await h.client.get('/static/does-not-exist.js');
      assert.equal(missingStatic.status, 404);

      const url = new URL(h.client.baseUrl);
      const rawStatus = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(Number(url.port), url.hostname, () => {
          sock.write(
            `GET /static/../secret.txt HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`,
          );
        });
        const chunks: Buffer[] = [];
        sock.on('data', (chunk) => chunks.push(chunk));
        sock.on('end', () => {
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
        sock.on('error', reject);
      });
      assert.ok(rawStatus.startsWith('HTTP/1.1 404') || rawStatus.startsWith('HTTP/1.1 400'));
      assert.equal(rawStatus.includes('TOP_SECRET_DO_NOT_SERVE'), false);
    } finally {
      await h.close();
    }
  });

  it('enforces Host and same-origin Origin/Referer checks', async () => {
    const h = await createHarness({ appOrigin: 'http://127.0.0.1:8080' });
    try {
      const url = new URL(h.client.baseUrl);
      const { origin } = url;
      // Use http.request for custom Host header because fetch() strips forbidden Host headers
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ username: 'admin', password: h.adminPassword });
        const req = http.request(
          {
            hostname: url.hostname,
            port: Number(url.port),
            path: '/api/auth/login',
            method: 'POST',
            headers: {
              Host: 'evil.example',
              Origin: origin,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.write(body);
        req.end();
      });
      assert.equal(badHostStatus, 403);

      const badOrigin = await h.client.post('/api/auth/login', {
        headers: { Origin: 'https://evil.example' },
        json: { username: 'admin', password: h.adminPassword },
      });
      assert.equal(badOrigin.status, 403);

      const badReferer = await h.client.post('/api/auth/login', {
        headers: { Referer: 'https://evil.example/login' },
        json: { username: 'admin', password: h.adminPassword },
      });
      assert.equal(badReferer.status, 403);

      const goodOrigin = await h.client.post('/api/auth/login', {
        headers: { Origin: origin },
        json: { username: 'admin', password: h.adminPassword },
      });
      assert.equal(goodOrigin.status, 200);
    } finally {
      await h.close();
    }
  });

  it('enforces auth lifecycle, CSRF verification, and cookie expiration on logout', async () => {
    const h = await createHarness();
    try {
      const unauthDocs = await h.client.get('/api/documents');
      assert.equal(unauthDocs.status, 401);

      const unauthSync = await h.client.post('/api/sync');
      assert.equal(unauthSync.status, 401);

      const badLogin = await h.client.post('/api/auth/login', {
        json: { username: 'admin', password: 'wrong-password' },
      });
      assert.equal(badLogin.status, 401);

      const emptyLogin = await h.client.post('/api/auth/login', {
        json: { username: '', password: '' },
      });
      assert.equal(emptyLogin.status, 400);

      const loginResp = await h.client.post('/api/auth/login', {
        json: { username: 'admin', password: h.adminPassword },
      });
      assert.equal(loginResp.status, 200);
      const setCookies = loginResp.headers.getSetCookie();
      assert.ok(setCookies.some((c) => c.startsWith('w2fu_session=') && c.includes('HttpOnly')));
      const loginData = await loginResp.json<{
        username: string;
        csrf_token: string;
      }>();
      assert.equal(loginData.username, 'admin');
      const csrf = loginData.csrf_token;
      assert.ok(csrf);

      const meResp = await h.client.get('/api/auth/me');
      assert.equal(meResp.status, 200);
      const meData = await meResp.json<{ username: string; csrf_token: string }>();
      assert.equal(meData.username, 'admin');
      assert.equal(meData.csrf_token, csrf);

      const noCsrf = await h.client.post('/api/sync');
      assert.equal(noCsrf.status, 403);

      const wrongCsrf = await h.client.post('/api/sync', {
        headers: { 'X-CSRF-Token': 'wrong-token' },
      });
      assert.equal(wrongCsrf.status, 403);

      const logoutResp = await h.client.post('/api/auth/logout', {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(logoutResp.status, 200);
      const logoutCookies = logoutResp.headers.getSetCookie();
      assert.ok(logoutCookies.some((c) => /Max-Age=0/i.test(c)));

      const meAfter = await h.client.get('/api/auth/me');
      assert.equal(meAfter.status, 401);
    } finally {
      await h.close();
    }
  });

  it('uses __Host-w2fu_session cookie prefix when secureCookies is enabled', async () => {
    const h = await createHarness({ secureCookies: true });
    try {
      const loginResp = await h.client.post('/api/auth/login', {
        json: { username: 'admin', password: h.adminPassword },
      });
      assert.equal(loginResp.status, 200);
      const setCookies = loginResp.headers.getSetCookie();
      assert.ok(
        setCookies.some(
          (c) =>
            c.startsWith('__Host-w2fu_session=') && c.includes('Secure') && c.includes('HttpOnly'),
        ),
      );
    } finally {
      await h.close();
    }
  });

  it('rejects unsupported HTTP methods with 405 and Allow headers', async () => {
    const h = await createHarness();
    try {
      const csrf = await loginAdmin(h);

      for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']) {
        const resp = await h.client.request(method, '/api/health');
        assert.equal(resp.status, 405, `Expected 405 for ${method}`);
        assert.equal(resp.headers.get('allow'), 'GET, POST');
      }

      const postHealth = await h.client.post('/api/health', {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(postHealth.status, 405);

      const getSync = await h.client.get('/api/sync');
      assert.equal(getSync.status, 405);

      const unknownApi = await h.client.get('/api/does-not-exist');
      assert.equal(unknownApi.status, 404);
    } finally {
      await h.close();
    }
  });

  it('enforces login and per-session API rate limits with 429 and Retry-After', async () => {
    const loginRateLimiter = new SlidingWindowRateLimiter(2, 60);
    const apiRateLimiter = new SlidingWindowRateLimiter(2, 60);
    const h = await createHarness({ loginRateLimiter, apiRateLimiter });
    try {
      const a1 = await h.client.post('/api/auth/login', {
        json: { username: 'admin', password: 'wrong' },
      });
      assert.equal(a1.status, 401);
      const a2 = await h.client.post('/api/auth/login', {
        json: { username: 'admin', password: 'wrong' },
      });
      assert.equal(a2.status, 401);
      const a3 = await h.client.post('/api/auth/login', {
        json: { username: 'admin', password: 'wrong' },
      });
      assert.equal(a3.status, 429);
      assert.ok(Number(a3.headers.get('retry-after')) >= 1);

      const loginLimiterFresh = new SlidingWindowRateLimiter(10, 60);
      const h2 = await createHarness({
        loginRateLimiter: loginLimiterFresh,
        apiRateLimiter: new SlidingWindowRateLimiter(3, 60),
      });
      try {
        await loginAdmin(h2);
        const r1 = await h2.client.get('/api/documents');
        assert.equal(r1.status, 200);
        const r2 = await h2.client.get('/api/documents');
        assert.equal(r2.status, 200);
        const r3 = await h2.client.get('/api/documents');
        assert.equal(r3.status, 429);
        assert.ok(Number(r3.headers.get('retry-after')) >= 1);
      } finally {
        await h2.close();
      }
    } finally {
      await h.close();
    }
  });

  it('handles Nextcloud sync against local WebDAV server and triggers auto-download + extraction', async () => {
    const w2Pdf = makeTextPdfBytes('Form W-2 Wage and Tax Statement Employer LLC Wages 150000.00');
    let mkcolCalls = 0;
    const mockNc = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (req.method === 'PROPFIND') {
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/remote.php/dav/files/taxuser/Taxes/2026/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/files/taxuser/Taxes/2026/w2_statement.pdf</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"etag-w2-1"</d:getetag>
        <d:getcontentlength>${w2Pdf.length}</d:getcontentlength>
        <d:resourcetype/>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }
      if (req.method === 'MKCOL') {
        mkcolCalls += 1;
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === 'GET' && reqUrl.endsWith('/w2_statement.pdf')) {
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(w2Pdf);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockNc.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockNc.address() as AddressInfo;
    let h: Harness | null = null;
    try {
      h = await createHarness({ ncUrl: `http://127.0.0.1:${addr.port}` });
      const csrf = await loginAdmin(h);

      const cfgResp = await h.client.get('/api/config/nextcloud?check=1');
      assert.equal(cfgResp.status, 200);
      const cfgData = await cfgResp.json<{ connection: { reachable: boolean; status: string } }>();
      assert.equal(cfgData.connection.reachable, true);
      assert.equal(cfgData.connection.status, 'ok');

      const syncResp = await h.client.post('/api/sync', {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(syncResp.status, 200);
      const syncData = await syncResp.json<{
        status: string;
        discovered: number;
        added: number;
      }>();
      assert.equal(syncData.status, 'success');
      assert.equal(syncData.discovered, 1);
      assert.equal(syncData.added, 1);

      const listResp = await h.client.get('/api/documents?tax_year=2026');
      assert.equal(listResp.status, 200);
      const docsPayload = await listResp.json<{
        documents: { id: string; original_filename: string; extraction_status: string }[];
      }>();
      assert.equal(docsPayload.documents.length, 1);
      assert.equal(docsPayload.documents[0]!.original_filename, 'w2_statement.pdf');
      assert.equal(docsPayload.documents[0]!.extraction_status, 'extracted');

      const docId = docsPayload.documents[0]!.id;
      const dlResp = await h.client.get(`/api/documents/${docId}/download`);
      assert.equal(dlResp.status, 200);
      assert.equal(dlResp.headers.get('content-type'), 'application/pdf');
      assert.ok((await dlResp.read()).equals(w2Pdf));

      assert.ok(mkcolCalls >= 0);
    } finally {
      if (h) await h.close();
      mockNc.closeAllConnections?.();
      await new Promise<void>((resolve) => mockNc.close(() => resolve()));
    }
  });

  it('validates multipart uploads, sanitizes filenames, handles Nextcloud errors cleanly, and supports download', async () => {
    const uploadedPayloads = new Map<string, Buffer>();
    const mockNc = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (req.method === 'MKCOL') {
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        if (reqUrl.includes('conflict')) {
          res.writeHead(412);
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          uploadedPayloads.set(reqUrl, Buffer.concat(chunks));
          res.writeHead(201, { ETag: '"etag-up-1"' });
          res.end();
        });
        return;
      }
      if (req.method === 'PROPFIND') {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        res.end('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockNc.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockNc.address() as AddressInfo;
    let h: Harness | null = null;
    try {
      h = await createHarness({ ncUrl: `http://127.0.0.1:${addr.port}` });
      const csrf = await loginAdmin(h);

      // Invalid tax_year
      const badYearForm = new FormData();
      badYearForm.append('tax_year', '1995');
      badYearForm.append(
        'file',
        new Blob([makeTextPdfBytes('Test')], { type: 'application/pdf' }),
        'ok.pdf',
      );
      const badYearResp = await h.client.post('/api/documents/upload', {
        headers: { 'X-CSRF-Token': csrf },
        body: badYearForm,
      });
      assert.equal(badYearResp.status, 400);

      // Non-PDF bytes
      const badPdfForm = new FormData();
      badPdfForm.append('tax_year', '2026');
      badPdfForm.append(
        'file',
        new Blob([Buffer.from('not a pdf')], { type: 'application/pdf' }),
        'bad.pdf',
      );
      const badPdfResp = await h.client.post('/api/documents/upload', {
        headers: { 'X-CSRF-Token': csrf },
        body: badPdfForm,
      });
      assert.equal(badPdfResp.status, 400);

      // Valid PDF with traversal filename -> sanitized
      const pdfBytes = makeTextPdfBytes('Pay Statement Salary $4,000.00');
      const goodForm = new FormData();
      goodForm.append('tax_year', '2026');
      goodForm.append(
        'file',
        new Blob([pdfBytes], { type: 'application/pdf' }),
        '../../etc/My <Unsafe> Pay 2026.pdf',
      );
      const upResp = await h.client.post('/api/documents/upload', {
        headers: { 'X-CSRF-Token': csrf },
        body: goodForm,
      });
      assert.equal(upResp.status, 200);
      const upDoc = await upResp.json<{
        id: string;
        original_filename: string;
        extraction_status: string;
      }>();
      assert.equal(upDoc.extraction_status, 'extracted');
      assert.equal(upDoc.original_filename.includes('..'), false);
      assert.equal(upDoc.original_filename.includes('/'), false);

      // Download verifies sanitized Content-Disposition filename
      const dlResp = await h.client.get(`/api/documents/${upDoc.id}/download`);
      assert.equal(dlResp.status, 200);
      const disp = dlResp.headers.get('content-disposition') ?? '';
      assert.ok(disp.includes('attachment; filename="'));
      assert.ok((await dlResp.read()).equals(pdfBytes));

      // Conflict (412 from WebDAV) returns 409 (use distinct PDF bytes so it doesn't deduplicate by sha256)
      const conflictBytes = makeTextPdfBytes('Unique Conflict PDF 2026');
      const conflictForm = new FormData();
      conflictForm.append('tax_year', '2026');
      conflictForm.append(
        'file',
        new Blob([conflictBytes], { type: 'application/pdf' }),
        'conflict.pdf',
      );
      const conflictResp = await h.client.post('/api/documents/upload', {
        headers: { 'X-CSRF-Token': csrf },
        body: conflictForm,
      });
      assert.equal(conflictResp.status, 409);

      // Encrypted PDF upload still stores with encrypted_pdf status
      const encBytes = makeEncryptedPdfBytes();
      const encForm = new FormData();
      encForm.append('tax_year', '2026');
      encForm.append('file', new Blob([encBytes], { type: 'application/pdf' }), 'locked.pdf');
      const encResp = await h.client.post('/api/documents/upload', {
        headers: { 'X-CSRF-Token': csrf },
        body: encForm,
      });
      assert.equal(encResp.status, 200);
      const encDoc = await encResp.json<{ extraction_status: string }>();
      assert.equal(encDoc.extraction_status, 'encrypted_pdf');
    } finally {
      if (h) await h.close();
      mockNc.closeAllConnections?.();
      await new Promise<void>((resolve) => mockNc.close(() => resolve()));
    }
  });

  it('supports document detail, reextract, tax-year update, and validates query/path params', async () => {
    const h = await createHarness();
    try {
      const csrf = await loginAdmin(h);
      const pdfBytes = makeTextPdfBytes('2026 Form W-2 Wages 90000.00 SSN 123-45-6789');
      const cacheName = await h.instance.context.pdfCache.store(pdfBytes);
      const doc = await h.db.upsertDocument({
        source: 'nextcloud',
        nextcloud_path: '/Taxes/2025/doc.pdf',
        folder_path: '/Taxes/2025',
        original_filename: 'doc.pdf',
        tax_year: 2025,
        sha256: cacheName.replace(/\.pdf$/, ''),
        size_bytes: pdfBytes.length,
        nextcloud_etag: '"e1"',
        extraction_status: 'extracted',
        cache_filename: cacheName,
        status: 'active',
      });
      await h.db.saveExtraction(
        doc.id,
        [{ page_number: 1, raw_text: 'SSN 123-45-6789 Account 9876543210', tables_json: [] }],
        'extracted',
        1,
        36,
      );

      // Detail endpoint masks PII in pages
      const detailResp = await h.client.get(`/api/documents/${doc.id}`);
      assert.equal(detailResp.status, 200);
      const detailData = await detailResp.json<{
        document: { id: string; tax_year: number };
        pages: { raw_text: string }[];
      }>();
      assert.equal(detailData.document.id, doc.id);
      assert.equal(detailData.pages[0]!.raw_text.includes('123-45-6789'), false);

      // Reextract updates pages
      const reResp = await h.client.post(`/api/documents/${doc.id}/reextract`, {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(reResp.status, 200);
      const reData = await reResp.json<{ document: { extraction_status: string } }>();
      assert.equal(reData.document.extraction_status, 'extracted');

      // Update tax year
      const tyResp = await h.client.post(`/api/documents/${doc.id}/tax-year`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { tax_year: 2026 },
      });
      assert.equal(tyResp.status, 200);
      const tyData = await tyResp.json<{ document: { tax_year: number } }>();
      assert.equal(tyData.document.tax_year, 2026);

      // Invalid UUID & invalid query params
      assert.equal((await h.client.get('/api/documents/not-a-uuid')).status, 400);
      assert.equal((await h.client.get('/api/documents?tax_year=abc')).status, 400);
      assert.equal((await h.client.get('/api/documents?status=bogus')).status, 400);
      assert.equal((await h.client.get('/api/documents?include_archived=maybe')).status, 400);
    } finally {
      await h.close();
    }
  });

  it('suppresses database details and redacts secrets from error responses and logs', async () => {
    const h = await createHarness();
    try {
      await loginAdmin(h);
      const err = Object.assign(
        new Error(
          `FATAL password "${h.ncAppPassword}" database "tax_estimator" column "secret_col"`,
        ),
        { code: '42703' },
      );
      h.db.raiseOnList = err;

      const resp = await h.client.get('/api/documents');
      assert.equal(resp.status, 500);
      const body = await resp.json<{ error: string }>();
      assert.equal(body.error, 'Internal server error');

      assert.ok(h.logs.length >= 1);
      const joined = h.logs.join('\n');
      assert.equal(joined.includes(h.ncAppPassword), false);
      assert.equal(joined.includes('secret_col'), false);
    } finally {
      await h.close();
    }
  });

  it('redacts Nextcloud password in sync errors and returns 502 on sync error', async () => {
    const h = await createHarness({ ncUrl: 'http://127.0.0.1:1' });
    try {
      const csrf = await loginAdmin(h);
      const resp = await h.client.post('/api/sync', {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(resp.status, 502);
      const body = await resp.json<{ status: string; error?: string }>();
      assert.equal(body.status, 'error');
      assert.equal((body.error ?? '').includes(h.ncAppPassword), false);
    } finally {
      await h.close();
    }
  });

  it('serves SPA index.html for allow-listed frontend routes and rejects POST or unknown routes', async () => {
    const h = await createHarness();
    try {
      for (const route of [
        '/overview',
        '/overview/summary',
        '/overview/quarterly',
        '/overview/waterfall',
        '/documents',
        '/documents/550e8400-e29b-41d4-a716-446655440000',
        '/rsu',
        '/planner',
        '/settings',
        '/settings/accounts',
      ]) {
        const resp = await h.client.get(route);
        assert.equal(resp.status, 200, `Expected 200 for ${route}`);
        assert.ok((resp.headers.get('content-type') ?? '').includes('text/html'));
      }

      const postSpa = await h.client.post('/rsu', { json: {} });
      assert.equal(postSpa.status, 405);

      const unknownResp = await h.client.get('/does-not-exist');
      assert.equal(unknownResp.status, 404);
    } finally {
      await h.close();
    }
  });
});

describe('WebApp main() Entrypoint Tests', () => {
  it('wires config, DB seeding, and shutdown cleanly via dependency injection', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-main-test-'));
    try {
      const db = new FakeDatabase();
      let seenHost = '';
      let seenPort = 0;

      const instance = await main({
        loadConfig: () =>
          loadConfig({
            DATABASE_HOST: 'localhost',
            DATABASE_USER: 'app',
            DATABASE_NAME: 'tax_estimator',
            DATABASE_PASSWORD: 'pw',
            NEXTCLOUD_URL: 'https://nc.example.com',
            NEXTCLOUD_USERNAME: 'u',
            NEXTCLOUD_APP_PASSWORD: 'p',
            ALLOW_INSECURE_TEST_COOKIES: '1',
            CACHE_DIR: dir,
            APP_ADMIN_USERNAME: 'seeded_admin',
            APP_ADMIN_PASSWORD: 'StrongSeededPassword!99',
            LISTEN_HOST: '127.0.0.1',
            LISTEN_PORT: '18080',
          }),
        createDatabase: () => db,
        runServer: async (_inst, host, port) => {
          seenHost = host;
          seenPort = port;
        },
      });

      assert.equal(seenHost, '127.0.0.1');
      assert.equal(seenPort, 18080);
      assert.ok(db.users.has('seeded_admin'));
      await instance.shutdown();
      assert.equal(db.closed, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects weak APP_ADMIN_PASSWORD on startup before starting server', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-main-weak-'));
    try {
      const db = new FakeDatabase();
      await assert.rejects(
        () =>
          main({
            loadConfig: () =>
              loadConfig({
                DATABASE_HOST: 'localhost',
                DATABASE_USER: 'app',
                DATABASE_NAME: 'tax_estimator',
                DATABASE_PASSWORD: 'pw',
                NEXTCLOUD_URL: 'https://nc.example.com',
                NEXTCLOUD_USERNAME: 'u',
                NEXTCLOUD_APP_PASSWORD: 'p',
                ALLOW_INSECURE_TEST_COOKIES: '1',
                CACHE_DIR: dir,
                APP_ADMIN_USERNAME: 'admin',
                APP_ADMIN_PASSWORD: 'short',
              }),
            createDatabase: () => db,
            runServer: async () => {
              throw new Error('should not start');
            },
          }),
        /at least/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
