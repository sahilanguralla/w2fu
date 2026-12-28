import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  DocumentArchiveResponse,
  DocumentDeleteResponse,
  DocumentGroupsResponse,
  DocumentRestoreResponse,
  IgnoredMissingPeriodRecord,
  NextcloudClientPort,
  NextcloudConnectionStatus,
  RemotePdfEntry,
} from '@w2fu/shared';
import { loadConfig } from '../src/config.js';
import { buildDocumentSeriesKey } from '../src/document-groups.js';
import { NextcloudError } from '../src/nextcloud-client.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import { SyncService } from '../src/sync-service.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { makeTextPdfBytes } from './helpers/pdf-fixtures.js';
import { TestClient } from './helpers/test-server.js';

class MockNextcloudClient implements NextcloudClientPort {
  readonly username = 'u';

  readonly taxPath = '/Taxes';

  public entries = new Map<string, Buffer>();

  public failingDeletes = new Map<string, Error>();

  addEntry(fullPath: string, data: Buffer): void {
    this.entries.set(fullPath, data);
  }

  async testConnection(): Promise<NextcloudConnectionStatus> {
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

  async deletePdf(fullPath: string): Promise<{ deleted: boolean; alreadyMissing: boolean }> {
    const err = this.failingDeletes.get(fullPath);
    if (err) throw err;
    if (!this.entries.has(fullPath)) {
      return { deleted: false, alreadyMissing: true };
    }
    this.entries.delete(fullPath);
    return { deleted: true, alreadyMissing: false };
  }
}

async function setupDocMgmtHarness() {
  const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-docmgmt-'));
  const cacheDir = path.join(dir, 'cache');
  const staticDir = path.join(dir, 'static');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(path.join(staticDir, 'index.html'), '<html></html>', 'utf8');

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
  });

  const pdfCache = new SafePdfCache(cacheDir);
  const ncClient = new MockNextcloudClient();
  const syncService = new SyncService(db, ncClient, pdfCache);
  const instance = createApp({
    config,
    db,
    syncService,
    pdfCache,
    nextcloudClient: ncClient,
    staticDir,
    startBackgroundSync: false,
  });
  const client = await TestClient.create(instance.app);

  const loginResp = await client.post('/api/auth/login', {
    json: { username: 'admin', password: adminPassword },
  });
  const { csrf_token: csrf } = await loginResp.json<{ csrf_token: string }>();

  return {
    dir,
    db,
    pdfCache,
    ncClient,
    client,
    csrf,
    async close() {
      await client.close();
      await instance.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Document Management API Tests', () => {
  it('enforces auth, CSRF, and GET/POST method allowlist on new document management routes', async () => {
    const h = await setupDocMgmtHarness();
    try {
      // Wrong methods return 405
      const postGroups = await h.client.post('/api/documents/groups', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {},
      });
      assert.equal(postGroups.status, 405);

      const getIgnore = await h.client.get('/api/documents/missing-periods/ignore');
      assert.equal(getIgnore.status, 405);

      const delMethod = await fetch(
        `${h.client.baseUrl}/api/documents/11111111-1111-4111-8111-111111111111`,
        {
          method: 'DELETE',
        },
      );
      assert.equal(delMethod.status, 405);

      // Missing CSRF token on POST returns 403
      const noCsrf = await h.client.post('/api/documents/missing-periods/ignore', {
        json: { series_key: 'payslip|user|workday', tax_year: 2026, period_key: '2026-02-H1' },
      });
      assert.equal(noCsrf.status, 403);

      // Unauthenticated GET returns 401
      const unauthGet = await fetch(`${h.client.baseUrl}/api/documents/groups`);
      assert.equal(unauthGet.status, 401);
    } finally {
      await h.close();
    }
  });

  it('serves GET /api/documents/groups with owner, tax_year, and include_archived filters', async () => {
    const h = await setupDocMgmtHarness();
    try {
      const cacheA = await h.pdfCache.store(makeTextPdfBytes('User Payslip'));
      const cacheB = await h.pdfCache.store(makeTextPdfBytes('Spouse Payslip'));
      const cacheC = await h.pdfCache.store(makeTextPdfBytes('Archived Doc'));

      const docA = await h.db.upsertDocument({
        sha256: '1'.repeat(64),
        nextcloud_path: '/Taxes/2026/a.pdf',
        original_filename: 'a.pdf',
        cache_filename: cacheA,
        size_bytes: 100,
        tax_year: 2026,
        source: 'nextcloud',
      });
      await h.db.saveDocumentParse(docA.id, {
        docOwner: 'user',
        docCategory: 'payslip',
        institution: 'Workday',
        parserName: 'workday_payslip',
        parserVersion: '1.0',
        parseStatus: 'parsed',
        parseMetadataJson: { pay_frequency: 'semi_monthly', ytd_taxes_available: true },
        taxYear: 2026,
      });

      const docB = await h.db.upsertDocument({
        sha256: '2'.repeat(64),
        nextcloud_path: '/Taxes/2026/b.pdf',
        original_filename: 'b.pdf',
        cache_filename: cacheB,
        size_bytes: 100,
        tax_year: 2026,
        source: 'nextcloud',
      });
      await h.db.saveDocumentParse(docB.id, {
        docOwner: 'spouse',
        docCategory: 'payslip',
        institution: 'Cal Employee Connect',
        parserName: 'cal_employee_connect',
        parserVersion: '1.0',
        parseStatus: 'parsed',
        parseMetadataJson: { pay_period_label: '01/26', ytd_taxes_available: false },
        taxYear: 2026,
      });

      const docC = await h.db.upsertDocument({
        sha256: '3'.repeat(64),
        nextcloud_path: '/Taxes/2025/c.pdf',
        original_filename: 'c.pdf',
        cache_filename: cacheC,
        size_bytes: 100,
        tax_year: 2025,
        source: 'nextcloud',
        status: 'archived_user',
      });
      await h.db.saveDocumentParse(docC.id, {
        docOwner: 'user',
        docCategory: 'w2',
        institution: 'Workday',
        parserName: 'w2',
        parserVersion: '1.0',
        parseStatus: 'parsed',
        parseMetadataJson: {},
        taxYear: 2025,
      });

      // Filter strictly to user (active only)
      const userResp = await h.client.get('/api/documents/groups?owner=user&include_archived=0');
      assert.equal(userResp.status, 200);
      const userData = await userResp.json<DocumentGroupsResponse>();
      assert.equal(userData.groups.length, 1);
      assert.equal(userData.groups[0]?.doc_owner, 'user');
      assert.equal(userData.total_documents, 1);

      // Include archived reveals 2025 archived W-2
      const withArchResp = await h.client.get(
        '/api/documents/groups?owner=user&include_archived=1',
      );
      assert.equal(withArchResp.status, 200);
      const withArchData = await withArchResp.json<DocumentGroupsResponse>();
      assert.equal(withArchData.groups.length, 2);
      assert.equal(withArchData.total_documents, 2);

      // Invalid owner query returns 400
      const badOwner = await h.client.get('/api/documents/groups?owner=invalid');
      assert.equal(badOwner.status, 400);
    } finally {
      await h.close();
    }
  });

  it('archives and restores documents and triggers reconciliation', async () => {
    const h = await setupDocMgmtHarness();
    try {
      const cacheFile = await h.pdfCache.store(makeTextPdfBytes('Test'));
      const doc = await h.db.upsertDocument({
        sha256: '4'.repeat(64),
        nextcloud_path: '/Taxes/2026/pay.pdf',
        original_filename: 'pay.pdf',
        cache_filename: cacheFile,
        size_bytes: 100,
        tax_year: 2026,
        source: 'nextcloud',
      });

      const archResp = await h.client.post(`/api/documents/${doc.id}/archive`, {
        headers: { 'X-CSRF-Token': h.csrf },
        json: { reason: 'Superseded draft' },
      });
      assert.equal(archResp.status, 200);
      const archBody = await archResp.json<DocumentArchiveResponse>();
      assert.equal(archBody.document.status, 'archived_user');
      assert.deepEqual(archBody.reconciled_years, [2026]);

      const restResp = await h.client.post(`/api/documents/${doc.id}/restore`, {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {},
      });
      assert.equal(restResp.status, 200);
      const restBody = await restResp.json<DocumentRestoreResponse>();
      assert.equal(restBody.document.status, 'active');
      assert.deepEqual(restBody.reconciled_years, [2026]);

      const notFound = await h.client.post(
        '/api/documents/99999999-9999-4999-8999-999999999999/archive',
        { headers: { 'X-CSRF-Token': h.csrf }, json: {} },
      );
      assert.equal(notFound.status, 404);
    } finally {
      await h.close();
    }
  });

  it('deletes documents from both Nextcloud and w2fu, handles 404, and fails closed on Nextcloud 500', async () => {
    const h = await setupDocMgmtHarness();
    try {
      // 1. Fail-closed when Nextcloud delete fails
      const pdfBytes1 = makeTextPdfBytes('Fail Closed Doc');
      const cache1 = await h.pdfCache.store(pdfBytes1);
      const ncPath1 = '/Taxes/2026/fail_closed.pdf';
      h.ncClient.addEntry(ncPath1, pdfBytes1);
      h.ncClient.failingDeletes.set(
        ncPath1,
        new NextcloudError('Nextcloud DELETE failed with HTTP 500'),
      );
      const doc1 = await h.db.upsertDocument({
        sha256: '5'.repeat(64),
        nextcloud_path: ncPath1,
        original_filename: 'fail_closed.pdf',
        cache_filename: cache1,
        size_bytes: pdfBytes1.length,
        tax_year: 2026,
        source: 'nextcloud',
      });

      const failResp = await h.client.post(`/api/documents/${doc1.id}/delete`, {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {},
      });
      assert.equal(failResp.status, 502);
      // DB record and cached PDF MUST remain intact
      assert.ok(await h.db.getDocument(doc1.id));
      assert.equal(existsSync(h.pdfCache.resolvePath(cache1)), true);

      // 2. Successful delete removes Nextcloud file, DB record, and local cache
      h.ncClient.failingDeletes.delete(ncPath1);
      const okResp = await h.client.post(`/api/documents/${doc1.id}/delete`, {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {},
      });
      assert.equal(okResp.status, 200);
      const okBody = await okResp.json<DocumentDeleteResponse>();
      assert.deepEqual(okBody, {
        deleted_document_id: doc1.id,
        nextcloud_deleted: true,
        nextcloud_already_missing: false,
        reconciled_years: [2026],
      });
      assert.equal(h.ncClient.entries.has(ncPath1), false);
      assert.equal(await h.db.getDocument(doc1.id), null);
      assert.equal(existsSync(h.pdfCache.resolvePath(cache1)), false);

      // 3. Remote 404 still cleans up DB and local cache
      const pdfBytes2 = makeTextPdfBytes('Already Missing Remote');
      const cache2 = await h.pdfCache.store(pdfBytes2);
      const doc2 = await h.db.upsertDocument({
        sha256: '6'.repeat(64),
        nextcloud_path: '/Taxes/2026/already_gone.pdf',
        original_filename: 'already_gone.pdf',
        cache_filename: cache2,
        size_bytes: pdfBytes2.length,
        tax_year: 2026,
        source: 'nextcloud',
      });
      const missingResp = await h.client.post(`/api/documents/${doc2.id}/delete`, {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {},
      });
      assert.equal(missingResp.status, 200);
      const missingBody = await missingResp.json<DocumentDeleteResponse>();
      assert.equal(missingBody.nextcloud_deleted, false);
      assert.equal(missingBody.nextcloud_already_missing, true);
      assert.equal(await h.db.getDocument(doc2.id), null);
      assert.equal(existsSync(h.pdfCache.resolvePath(cache2)), false);
    } finally {
      await h.close();
    }
  });

  it('ignores and unignores missing periods and reflects changes in GET /api/documents/groups', async () => {
    const h = await setupDocMgmtHarness();
    try {
      const cacheFile = await h.pdfCache.store(makeTextPdfBytes('Brokerage Jan'));
      const doc = await h.db.upsertDocument({
        sha256: '7'.repeat(64),
        nextcloud_path: '/Taxes/2025/fid_jan.pdf',
        original_filename: 'fid_jan.pdf',
        cache_filename: cacheFile,
        size_bytes: 100,
        tax_year: 2025,
        source: 'nextcloud',
      });
      await h.db.saveDocumentParse(doc.id, {
        docOwner: 'joint',
        docCategory: 'brokerage_statement',
        institution: 'Fidelity',
        parserName: 'fidelity_statement',
        parserVersion: '1.0',
        parseStatus: 'parsed',
        parseMetadataJson: { statement_date: '2025-01-31', statement_period_end: '2025-01-31' },
        taxYear: 2025,
      });

      const seriesKey = buildDocumentSeriesKey('brokerage_statement', 'joint', 'Fidelity');

      // Invalid period_key returns 400
      const badPeriod = await h.client.post('/api/documents/missing-periods/ignore', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: { series_key: seriesKey, tax_year: 2025, period_key: 'not-a-period' },
      });
      assert.equal(badPeriod.status, 400);

      // Ignore 2025-02
      const igResp = await h.client.post('/api/documents/missing-periods/ignore', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {
          series_key: seriesKey,
          tax_year: 2025,
          period_key: '2025-02',
          reason: 'Account closed',
        },
      });
      assert.equal(igResp.status, 200);
      const igBody = await igResp.json<{ ignored_period: IgnoredMissingPeriodRecord }>();
      assert.equal(igBody.ignored_period.period_key, '2025-02');

      const groupsAfterIgnore = await (
        await h.client.get('/api/documents/groups?tax_year=2025')
      ).json<DocumentGroupsResponse>();
      const febSlot = groupsAfterIgnore.groups[0]?.year_coverages[0]?.slots.find(
        (s) => s.period_key === '2025-02',
      );
      assert.equal(febSlot?.status, 'ignored');
      assert.equal(febSlot?.ignore_reason, 'Account closed');
      assert.equal(groupsAfterIgnore.groups[0]?.missing_count, 10);
      assert.equal(groupsAfterIgnore.groups[0]?.ignored_missing_count, 1);

      // Unignore 2025-02
      const unigResp = await h.client.post('/api/documents/missing-periods/unignore', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: { series_key: seriesKey, tax_year: 2025, period_key: '2025-02' },
      });
      assert.equal(unigResp.status, 200);
      const unigBody = await unigResp.json<{ removed: boolean }>();
      assert.equal(unigBody.removed, true);

      const groupsAfterUnignore = await (
        await h.client.get('/api/documents/groups?tax_year=2025')
      ).json<DocumentGroupsResponse>();
      assert.equal(groupsAfterUnignore.groups[0]?.missing_count, 11);
      assert.equal(groupsAfterUnignore.groups[0]?.ignored_missing_count, 0);
    } finally {
      await h.close();
    }
  });
});
