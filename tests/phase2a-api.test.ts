import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AutoFiler } from '../src/auto-filer.js';
import { loadConfig } from '../src/config.js';
import { NextcloudWebDavClient } from '../src/nextcloud-client.js';
import { ParseService } from '../src/parse-service.js';
import { ParserRegistry } from '../src/parsers/registry.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import { SyncService } from '../src/sync-service.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { makeTextPdfBytes } from './helpers/pdf-fixtures.js';
import { TestClient } from './helpers/test-server.js';

describe('Phase 2A API Integration Tests', () => {
  it('enforces auth/CSRF/methods and executes parse, line-item override/confirm, accounts, labels, and auto-filing flow', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-phase2a-'));
    const cacheDir = path.join(dir, 'cache');
    const staticDir = path.join(dir, 'static');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(path.join(staticDir, 'index.html'), '<html></html>', 'utf8');

    const moveCalls: Array<{ src: string; dest: string }> = [];
    const mockNc = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (req.method === 'PROPFIND') {
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/remote.php/dav/files/taxuser/Taxes/2026/Incoming/payslip_2026_02.pdf</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"e1"</d:getetag>
        <d:getcontentlength>128</d:getcontentlength>
        <d:resourcetype/>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        res.end(xml);
        return;
      }
      if (req.method === 'MKCOL') {
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === 'MOVE') {
        moveCalls.push({
          src: decodeURIComponent(reqUrl),
          dest: decodeURIComponent(String(req.headers.destination ?? '')),
        });
        res.writeHead(201, { ETag: '"e-moved"' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockNc.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockNc.address() as AddressInfo;

    let instance: ReturnType<typeof createApp> | null = null;
    let client: TestClient | null = null;
    try {
      const db = new FakeDatabase();
      const adminPassword = 'StrongAdminPassword!123';
      await db.ensureAdminUser('admin', await hashPassword(adminPassword));

      const config = loadConfig({
        DATABASE_HOST: 'localhost',
        DATABASE_USER: 'app',
        DATABASE_NAME: 'tax_estimator',
        DATABASE_PASSWORD: 'test-db-password',
        NEXTCLOUD_URL: `http://127.0.0.1:${addr.port}`,
        NEXTCLOUD_USERNAME: 'taxuser',
        NEXTCLOUD_APP_PASSWORD: 'nc-password',
        NEXTCLOUD_TAX_PATH: '/Taxes',
        ALLOW_HTTP_NEXTCLOUD_FOR_TESTS: '1',
        ALLOW_INSECURE_TEST_COOKIES: '1',
        CACHE_DIR: cacheDir,
        APP_ORIGIN: 'http://127.0.0.1:8080',
      });

      const pdfCache = new SafePdfCache(cacheDir);
      const ncClient = new NextcloudWebDavClient(
        config.nextcloudUrl,
        config.nextcloudUsername,
        config.nextcloudAppPassword,
        config.nextcloudTaxPath,
      );
      const parseService = new ParseService(db, new ParserRegistry());
      const autoFiler = new AutoFiler(db, ncClient);
      const syncService = new SyncService(db, ncClient, pdfCache, { parseService, autoFiler });

      instance = createApp({
        config,
        db,
        syncService,
        pdfCache,
        nextcloudClient: ncClient,
        staticDir,
        startBackgroundSync: false,
        parseService,
        autoFiler,
      });
      client = await TestClient.create(instance.app);
      // Unauthenticated checks
      assert.equal((await client.get('/api/accounts')).status, 401);
      assert.equal((await client.post('/api/auto-filing/preview', { json: {} })).status, 401);

      // Login
      const loginResp = await client.post('/api/auth/login', {
        json: { username: 'admin', password: adminPassword },
      });
      assert.equal(loginResp.status, 200);
      const { csrf_token: csrf } = await loginResp.json<{ csrf_token: string }>();

      // Method allowlist checks on Phase 2A endpoints
      assert.equal((await client.request('PUT', '/api/accounts')).status, 405);
      assert.equal((await client.get('/api/auto-filing/apply')).status, 405);

      // Seed Workday payslip document
      const pdfBytes = makeTextPdfBytes('Workday Payslip');
      const cacheName = await pdfCache.store(pdfBytes);
      const doc = await db.upsertDocument({
        source: 'nextcloud',
        nextcloud_path: '/Taxes/2026/Incoming/payslip_2026_02.pdf',
        folder_path: '/Taxes/2026/Incoming',
        original_filename: 'payslip_2026_02.pdf',
        tax_year: 2026,
        sha256: cacheName.replace(/\.pdf$/, ''),
        size_bytes: pdfBytes.length,
        nextcloud_etag: '"e1"',
        extraction_status: 'extracted',
        cache_filename: cacheName,
        status: 'active',
      });
      const rawText = [
        'Company: Acme Corp',
        'Name: Primary Earner',
        'Pay Period Begin: 02/01/2026',
        'Pay Period End: 02/15/2026',
        'Check Date: 02/15/2026',
        'Earnings',
        'Description Dates Hours Rate Amount YTD',
        'Salary Pay 02/01/2026 - 02/15/2026 80 62.50 5,000.00 15,000.00',
        'Employee Taxes',
        'Description Amount YTD',
        'Federal Withholding 900.00 2,700.00',
        'Work - CA 350.00 1,050.00',
        'OASDI 310.00 930.00',
        'Medicare 72.50 217.50',
        'Pre Tax Deductions',
        'Description Amount YTD',
        '401(k) Contribution 500.00 1,500.00',
        'Summary',
        'Current Gross Pay 5,000.00 Net Pay 2,867.50',
      ].join('\n');
      await db.saveExtraction(
        doc.id,
        [{ page_number: 1, raw_text: rawText, tables_json: [] }],
        'extracted',
        1,
        rawText.length,
      );

      // Missing CSRF rejected on POST
      assert.equal((await client.post(`/api/documents/${doc.id}/parse`)).status, 403);

      // Parse single document
      const parseResp = await client.post(`/api/documents/${doc.id}/parse`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { use_llm: false },
      });
      assert.equal(parseResp.status, 200);
      const parsed = await parseResp.json<{
        parse_result_summary: { doc_category: string; doc_owner: string | null };
        line_items_count: number;
      }>();
      assert.equal(parsed.parse_result_summary.doc_category, 'payslip');
      assert.ok(parsed.line_items_count >= 4);

      // Parse-all endpoint works idempotently
      const parseAllResp = await client.post('/api/documents/parse-all', {
        headers: { 'X-CSRF-Token': csrf },
        json: { tax_year: 2026, force: false },
      });
      assert.equal(parseAllResp.status, 200);
      const parseAllData = await parseAllResp.json<{ total: number }>();
      assert.ok(parseAllData.total >= 1);

      // Fetch document line items & provenance
      const liResp = await client.get(`/api/documents/${doc.id}/line-items`);
      assert.equal(liResp.status, 200);
      const liData = await liResp.json<{ line_items: Array<{ id: number; category: string }> }>();
      assert.ok(liData.line_items.length >= 4);
      const firstItem = liData.line_items[0]!;

      const provResp = await client.get(`/api/line-items/${firstItem.id}/provenance`);
      assert.equal(provResp.status, 200);
      const provData = await provResp.json<{ line_item: { id: number }; audit_trail: unknown[] }>();
      assert.equal(provData.line_item.id, firstItem.id);

      // Override and confirm line item
      const overrideResp = await client.post(`/api/line-items/${firstItem.id}/override`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { amount_cents: 550000, reason: 'Adjusted retro pay' },
      });
      assert.equal(overrideResp.status, 200);
      const overrideData = await overrideResp.json<{
        line_item: { amount_cents: number; confidence_status: string };
      }>();
      assert.equal(overrideData.line_item.amount_cents, 550000);
      assert.equal(overrideData.line_item.confidence_status, 'overridden');

      const confirmResp = await client.post(`/api/line-items/${firstItem.id}/confirm`, {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(confirmResp.status, 200);
      const confirmData = await confirmResp.json<{ line_item: { confidence_status: string } }>();
      assert.equal(confirmData.line_item.confidence_status, 'confirmed');

      // Accounts & label mappings
      const acctResp = await client.post('/api/accounts', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Fidelity',
          account_label: 'Taxable Brokerage',
          account_last4: '4321',
          owner: 'joint',
          tax_wrapper: 'taxable',
        },
      });
      assert.equal(acctResp.status, 200);
      const { account } = await acctResp.json<{ account: { id: number; institution: string } }>();
      assert.equal(account.institution, 'Fidelity');

      const acctUpdResp = await client.post(`/api/accounts/${account.id}/update`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { account_label: 'Main Brokerage' },
      });
      assert.equal(acctUpdResp.status, 200);

      const acctsList = await client.get('/api/accounts');
      assert.equal(acctsList.status, 200);

      const lmResp = await client.post('/api/label-mappings', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          institution: 'Workday',
          raw_label: 'Custom Bonus',
          mapped_category: 'bonus_wages',
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: true,
        },
      });
      assert.equal(lmResp.status, 200);
      assert.equal((await client.get('/api/label-mappings')).status, 200);

      // Auto-filing preview, apply, history, and undo
      const previewResp = await client.post('/api/auto-filing/preview', {
        headers: { 'X-CSRF-Token': csrf },
        json: { doc_ids: [doc.id] },
      });
      assert.equal(previewResp.status, 200);
      const previewData = await previewResp.json<{
        previews: Array<{ doc_id: string; action: string; target_path: string }>;
      }>();
      assert.equal(previewData.previews.length, 1);
      assert.equal(previewData.previews[0]!.action, 'move');
      assert.ok(previewData.previews[0]!.target_path.includes('/Taxes/2026/'));

      const applyResp = await client.post('/api/auto-filing/apply', {
        headers: { 'X-CSRF-Token': csrf },
        json: { doc_ids: [doc.id] },
      });
      assert.equal(applyResp.status, 200);
      const applyData = await applyResp.json<{
        moved: Array<{ move_log_id: number; to_path: string }>;
      }>();
      assert.equal(applyData.moved.length, 1);
      const moveId = applyData.moved[0]!.move_log_id;
      assert.equal(moveCalls.length, 1);

      const historyResp = await client.get('/api/auto-filing/history');
      assert.equal(historyResp.status, 200);
      const historyData = await historyResp.json<{ moves: Array<{ id: number }> }>();
      assert.ok(historyData.moves.some((m) => m.id === moveId));

      const undoResp = await client.post(`/api/auto-filing/${moveId}/undo`, {
        headers: { 'X-CSRF-Token': csrf },
      });
      assert.equal(undoResp.status, 200);
      const undoData = await undoResp.json<{ restored_path: string }>();
      assert.equal(undoData.restored_path, '/Taxes/2026/Incoming/payslip_2026_02.pdf');
      assert.equal(moveCalls.length, 2);
    } finally {
      if (client) await client.close();
      if (instance) await instance.shutdown();
      mockNc.closeAllConnections?.();
      await new Promise<void>((resolve) => mockNc.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces auth/CSRF/verification on duplicate endpoints, preserves overrides, and never deletes Nextcloud files', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-dup-api-'));
    const cacheDir = path.join(dir, 'cache');
    const staticDir = path.join(dir, 'static');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(path.join(staticDir, 'index.html'), '<html></html>', 'utf8');

    const ncMethodsCalled: string[] = [];
    const mockNc = http.createServer((req, res) => {
      ncMethodsCalled.push(`${req.method} ${req.url}`);
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockNc.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockNc.address() as AddressInfo;

    let instance: ReturnType<typeof createApp> | null = null;
    let client: TestClient | null = null;
    try {
      const db = new FakeDatabase();
      const adminPassword = 'StrongAdminPassword!123';
      await db.ensureAdminUser('admin', await hashPassword(adminPassword));

      const config = loadConfig({
        DATABASE_HOST: 'localhost',
        DATABASE_USER: 'app',
        DATABASE_NAME: 'tax_estimator',
        DATABASE_PASSWORD: 'test-db-password',
        NEXTCLOUD_URL: `http://127.0.0.1:${addr.port}`,
        NEXTCLOUD_USERNAME: 'taxuser',
        NEXTCLOUD_APP_PASSWORD: 'nc-password',
        NEXTCLOUD_TAX_PATH: '/Taxes',
        ALLOW_HTTP_NEXTCLOUD_FOR_TESTS: '1',
        ALLOW_INSECURE_TEST_COOKIES: '1',
        CACHE_DIR: cacheDir,
        APP_ORIGIN: 'http://127.0.0.1:8080',
      });

      const pdfCache = new SafePdfCache(cacheDir);
      const ncClient = new NextcloudWebDavClient(
        config.nextcloudUrl,
        config.nextcloudUsername,
        config.nextcloudAppPassword,
        config.nextcloudTaxPath,
      );
      const parseService = new ParseService(db, new ParserRegistry());
      const autoFiler = new AutoFiler(db, ncClient);
      const syncService = new SyncService(db, ncClient, pdfCache, { parseService, autoFiler });

      instance = createApp({
        config,
        db,
        syncService,
        pdfCache,
        nextcloudClient: ncClient,
        staticDir,
        startBackgroundSync: false,
        parseService,
        autoFiler,
      });
      client = await TestClient.create(instance.app);

      // Unauthenticated requests -> 401
      assert.equal((await client.get('/api/documents/duplicates')).status, 401);
      assert.equal(
        (await client.post('/api/documents/duplicates/resolve', { json: {} })).status,
        401,
      );

      // Login
      const loginResp = await client.post('/api/auth/login', {
        json: { username: 'admin', password: adminPassword },
      });
      assert.equal(loginResp.status, 200);
      const { csrf_token: csrf } = await loginResp.json<{ csrf_token: string }>();

      // Method allowlist checks
      assert.equal(
        (await client.post('/api/documents/duplicates', { headers: { 'X-CSRF-Token': csrf } }))
          .status,
        405,
      );
      assert.equal((await client.get('/api/documents/duplicates/resolve')).status, 405);

      const makePayslipText = (
        periodBegin: string,
        periodEnd: string,
        gross: string,
        footer: string,
      ) =>
        [
          'Company: Acme Corp',
          'Name: Primary Earner',
          `Pay Period Begin: ${periodBegin}`,
          `Pay Period End: ${periodEnd}`,
          `Check Date: ${periodEnd}`,
          'Earnings',
          'Description Dates Hours Rate Amount YTD',
          `Salary Pay ${periodBegin} - ${periodEnd} 80 62.50 ${gross} 15,000.00`,
          'Employee Taxes',
          'Description Amount YTD',
          'Federal Withholding 900.00 2,700.00',
          'Work - CA 350.00 1,050.00',
          'Summary',
          `Current Gross Pay ${gross} Net Pay 3,750.00`,
          footer,
        ].join('\n');

      const seedPayslip = async (filename: string, rawText: string) => {
        const pdfBytes = makeTextPdfBytes(`${filename} ${rawText.slice(0, 40)}`);
        const cacheName = await pdfCache.store(pdfBytes);
        const doc = await db.upsertDocument({
          source: 'nextcloud',
          nextcloud_path: `/Taxes/2026/Incoming/${filename}`,
          folder_path: '/Taxes/2026/Incoming',
          original_filename: filename,
          tax_year: 2026,
          sha256: cacheName.replace(/\.pdf$/, ''),
          size_bytes: pdfBytes.length,
          nextcloud_etag: `"etag-${filename}"`,
          extraction_status: 'extracted',
          cache_filename: cacheName,
          status: 'active',
        });
        await db.saveExtraction(
          doc.id,
          [{ page_number: 1, raw_text: rawText, tables_json: [] }],
          'extracted',
          1,
          rawText.length,
        );
        await parseService.parseDocument(doc.id, { reconcileYear: false });
        return doc;
      };

      const docA = await seedPayslip(
        'payslip_feb_1.pdf',
        makePayslipText('02/01/2026', '02/15/2026', '5,000.00', 'Printed Copy A'),
      );
      const docB = await seedPayslip(
        'payslip_feb_2.pdf',
        makePayslipText('02/01/2026', '02/15/2026', '5,000.00', 'Printed Copy B'),
      );
      const docC = await seedPayslip(
        'payslip_feb_3.pdf',
        makePayslipText('02/01/2026', '02/15/2026', '5,000.00', 'Printed Copy C'),
      );
      const docOther = await seedPayslip(
        'payslip_feb_second_half.pdf',
        makePayslipText('02/16/2026', '02/28/2026', '5,000.00', 'Printed Copy Other'),
      );

      // Inspect duplicates
      const dupResp = await client.get('/api/documents/duplicates?tax_year=2026');
      assert.equal(dupResp.status, 200);
      const dupData = await dupResp.json<{
        total_groups: number;
        total_duplicate_documents: number;
        groups: Array<{
          match_type: string;
          canonical: { id: string };
          duplicates: Array<{ id: string }>;
        }>;
      }>();
      assert.equal(dupData.total_groups, 1);
      assert.equal(dupData.total_duplicate_documents, 2);
      assert.equal(dupData.groups[0]!.match_type, 'semantic_record');
      const groupIds = new Set([
        dupData.groups[0]!.canonical.id,
        ...dupData.groups[0]!.duplicates.map((d) => d.id),
      ]);
      assert.ok(groupIds.has(docA.id) && groupIds.has(docB.id) && groupIds.has(docC.id));
      assert.equal(groupIds.has(docOther.id), false);

      // Missing CSRF on resolve -> 403
      const noCsrfResp = await client.post('/api/documents/duplicates/resolve', {
        json: {
          canonical_document_id: docA.id,
          duplicate_document_ids: [docB.id],
          action: 'archive',
        },
      });
      assert.equal(noCsrfResp.status, 403);

      // Attempting to resolve non-duplicate document -> 409
      const nonDupResp = await client.post('/api/documents/duplicates/resolve', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          canonical_document_id: docA.id,
          duplicate_document_ids: [docOther.id],
          action: 'archive',
        },
      });
      assert.equal(nonDupResp.status, 409);

      // Override a salary line item on docB before archiving docB into docA
      const docBItems = await db.listLineItems({ documentId: docB.id, activeDocsOnly: false });
      const salaryItemB = docBItems.find((li) => li.label.toLowerCase().includes('salary'));
      assert.ok(salaryItemB);
      const overrideBResp = await client.post(`/api/line-items/${salaryItemB.id}/override`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { amount_cents: 525000, reason: 'Manual override on duplicate B' },
      });
      assert.equal(overrideBResp.status, 200);

      // Archive docB into docA
      const archiveResp = await client.post('/api/documents/duplicates/resolve', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          canonical_document_id: docA.id,
          duplicate_document_ids: [docB.id],
          action: 'archive',
          reason: 'Archive re-saved duplicate B',
        },
      });
      assert.equal(archiveResp.status, 200);
      const archiveData = await archiveResp.json<{
        action: string;
        canonical_document_id: string;
        processed_document_ids: string[];
        preserved_overrides_count: number;
        reconciled_years: number[];
      }>();
      assert.equal(archiveData.action, 'archive');
      assert.equal(archiveData.canonical_document_id, docA.id);
      assert.deepEqual(archiveData.processed_document_ids, [docB.id]);
      assert.equal(archiveData.preserved_overrides_count, 1);
      assert.deepEqual(archiveData.reconciled_years, [2026]);

      const archivedDocB = await db.getDocument(docB.id);
      assert.ok(archivedDocB !== null);
      assert.equal(archivedDocB.status, 'archived_duplicate');
      assert.equal(archivedDocB.duplicate_of_document_id, docA.id);

      // List archived_duplicate documents via GET /api/documents?status=archived_duplicate
      const archivedListResp = await client.get('/api/documents?status=archived_duplicate');
      assert.equal(archivedListResp.status, 200);
      const archivedList = await archivedListResp.json<{ documents: Array<{ id: string }> }>();
      assert.equal(archivedList.documents.length, 1);
      assert.equal(archivedList.documents[0]!.id, docB.id);

      // Verify docA inherited docB's override and audit trail
      const docAItems = await db.listLineItems({ documentId: docA.id, activeDocsOnly: false });
      const salaryItemA = docAItems.find((li) => li.label.toLowerCase().includes('salary'));
      assert.ok(salaryItemA);
      assert.equal(salaryItemA.amount_cents, 525000);
      assert.equal(salaryItemA.confidence_status, 'overridden');
      const auditA = await db.listLineItemAudit(salaryItemA.id);
      assert.ok(auditA.some((a) => a.action === 'override'));
      assert.ok(auditA.some((a) => a.action === 'dedup_merge'));

      // Override a withholding item on docC, then remove docC from DB (keeping Nextcloud untouched)
      const docCItems = await db.listLineItems({ documentId: docC.id, activeDocsOnly: false });
      const fedItemC = docCItems.find((li) => li.category === 'withholding_fed');
      assert.ok(fedItemC);
      const overrideCResp = await client.post(`/api/line-items/${fedItemC.id}/override`, {
        headers: { 'X-CSRF-Token': csrf },
        json: { amount_cents: 95000, reason: 'Manual withholding fix on C' },
      });
      assert.equal(overrideCResp.status, 200);

      const removeResp = await client.post('/api/documents/duplicates/resolve', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          canonical_document_id: docA.id,
          duplicate_document_ids: [docC.id],
          action: 'remove',
          reason: 'Remove duplicate C from DB',
        },
      });
      assert.equal(removeResp.status, 200);
      const removeData = await removeResp.json<{
        action: string;
        processed_document_ids: string[];
        preserved_overrides_count: number;
        reconciled_years: number[];
      }>();
      assert.equal(removeData.action, 'remove');
      assert.deepEqual(removeData.processed_document_ids, [docC.id]);
      assert.equal(removeData.preserved_overrides_count, 1);
      assert.deepEqual(removeData.reconciled_years, [2026]);

      // docC removed from DB, Nextcloud never called (no DELETE), override preserved on docA
      assert.equal(await db.getDocument(docC.id), null);
      assert.deepEqual(ncMethodsCalled, []);
      const docAItemsAfter = await db.listLineItems({ documentId: docA.id, activeDocsOnly: false });
      const fedItemA = docAItemsAfter.find((li) => li.category === 'withholding_fed');
      assert.ok(fedItemA);
      assert.equal(fedItemA.amount_cents, 95000);
      assert.equal(fedItemA.confidence_status, 'overridden');
      const fedAuditA = await db.listLineItemAudit(fedItemA.id);
      assert.ok(fedAuditA.some((a) => a.action === 'override'));
      assert.ok(fedAuditA.some((a) => a.action === 'dedup_merge'));

      // Duplicate report is now empty
      const finalDupResp = await client.get('/api/documents/duplicates?tax_year=2026');
      assert.equal(finalDupResp.status, 200);
      const finalDupData = await finalDupResp.json<{
        total_groups: number;
        total_duplicate_documents: number;
      }>();
      assert.equal(finalDupData.total_groups, 0);
      assert.equal(finalDupData.total_duplicate_documents, 0);
    } finally {
      if (client) await client.close();
      if (instance) await instance.shutdown();
      mockNc.closeAllConnections?.();
      await new Promise<void>((resolve) => mockNc.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
