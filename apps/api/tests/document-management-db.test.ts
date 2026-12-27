import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { PostgresDatabase, type PoolClientLike, type PoolFactory } from '../src/db.js';
import { listMigrationFiles } from '../src/db-migrate.js';
import { FakeDatabase } from './helpers/fake-db.js';

describe('Document Management Migration 005 & Database Methods', () => {
  it('discovers idempotent 005_document_management.sql with archived_user and ignored_missing_periods', () => {
    const files = listMigrationFiles();
    const m005 = files.find((f) => f.name === '005_document_management.sql');
    assert.ok(m005, 'Expected 005_document_management.sql to exist in migrations directory');

    const sql = readFileSync(m005.fullPath, 'utf8');
    assert.match(sql, /archived_user/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS ignored_missing_periods/i);
    assert.match(sql, /UNIQUE\s*\(\s*series_key\s*,\s*tax_year\s*,\s*period_key\s*\)/i);
  });

  it('FakeDb supports archiveDocument, restoreDocument, deleteDocument, and preserves archived_user on path collision', async () => {
    const db = new FakeDatabase();
    const doc = await db.upsertDocument({
      sha256: 'a'.repeat(64),
      nextcloud_path: '/Taxes/2026/Payslips/p1.pdf',
      nextcloud_etag: '"e1"',
      original_filename: 'p1.pdf',
      cache_filename: `${'1'.repeat(32)}.pdf`,
      size_bytes: 1024,
      tax_year: 2026,
      folder_path: '/2026/Payslips',
      source: 'nextcloud',
      status: 'active',
    });

    await db.saveExtraction(
      doc.id,
      [{ page_number: 1, raw_text: 'hello', tables_json: [] }],
      'extracted',
      1,
      5,
    );
    await db.replaceDocumentLineItems(doc.id, [
      {
        tax_year: 2026,
        category: 'wage_regular',
        label: 'Salary',
        amount_cents: 500_000,
        owner: 'user',
      },
    ]);

    const archived = await db.archiveDocument(doc.id, { reason: 'Old draft' });
    assert.ok(archived);
    assert.equal(archived.status, 'archived_user');
    assert.equal(archived.parse_metadata_json.archived_reason, 'Old draft');

    const activeOnly = await db.listDocuments({ taxYear: 2026, includeArchived: false });
    assert.equal(activeOnly.length, 0);

    const withArchived = await db.listDocuments({ taxYear: 2026, includeArchived: true });
    assert.equal(withArchived.length, 1);

    // Path collision with a different SHA must preserve archived_user status
    await db.upsertDocument({
      sha256: 'b'.repeat(64),
      nextcloud_path: '/Taxes/2026/Payslips/p1.pdf',
      nextcloud_etag: '"e2"',
      original_filename: 'p1.pdf',
      cache_filename: `${'2'.repeat(32)}.pdf`,
      size_bytes: 2048,
      tax_year: 2026,
      folder_path: '/2026/Payslips',
      source: 'nextcloud',
      status: 'active',
    });
    const afterCollision = await db.getDocument(doc.id);
    assert.ok(afterCollision);
    assert.equal(afterCollision.status, 'archived_user');
    assert.equal(afterCollision.nextcloud_path, null);

    // Restore back to active
    const restored = await db.restoreDocument(doc.id);
    assert.ok(restored);
    assert.equal(restored.status, 'active');
    assert.equal(restored.duplicate_of_document_id, null);

    // Delete cascades pages and line items
    const delResult = await db.deleteDocument(doc.id);
    assert.deepEqual(delResult, {
      deleted: true,
      taxYear: 2026,
      cacheFilename: `${'1'.repeat(32)}.pdf`,
    });
    assert.equal(await db.getDocument(doc.id), null);
    assert.equal((await db.getDocumentPages(doc.id)).length, 0);
    assert.equal((await db.listLineItems({ documentId: doc.id, activeDocsOnly: false })).length, 0);

    // Deleting again returns deleted: false
    const delAgain = await db.deleteDocument(doc.id);
    assert.deepEqual(delAgain, { deleted: false, taxYear: null, cacheFilename: null });
  });

  it('FakeDb supports ignored missing periods CRUD idempotently', async () => {
    const db = new FakeDatabase();
    const row1 = await db.upsertIgnoredMissingPeriod({
      seriesKey: 'payslip|spouse|cal employee connect',
      taxYear: 2026,
      periodKey: '2026-03',
      reason: 'Unpaid leave',
      userId: 1,
    });
    assert.equal(row1.series_key, 'payslip|spouse|cal employee connect');
    assert.equal(row1.tax_year, 2026);
    assert.equal(row1.period_key, '2026-03');
    assert.equal(row1.reason, 'Unpaid leave');

    // Upsert same key updates reason without duplicating
    const row2 = await db.upsertIgnoredMissingPeriod({
      seriesKey: 'payslip|spouse|cal employee connect',
      taxYear: 2026,
      periodKey: '2026-03',
      reason: 'Sabbatical',
      userId: 1,
    });
    assert.equal(row2.reason, 'Sabbatical');

    await db.upsertIgnoredMissingPeriod({
      seriesKey: 'brokerage_statement|joint|fidelity',
      taxYear: 2025,
      periodKey: '2025-11',
      reason: null,
      userId: 1,
    });

    const all = await db.listIgnoredMissingPeriods();
    assert.equal(all.length, 2);
    const only2026 = await db.listIgnoredMissingPeriods({ taxYear: 2026 });
    assert.equal(only2026.length, 1);
    assert.equal(only2026[0]?.period_key, '2026-03');

    const removed = await db.deleteIgnoredMissingPeriod({
      seriesKey: 'payslip|spouse|cal employee connect',
      taxYear: 2026,
      periodKey: '2026-03',
    });
    assert.equal(removed, true);
    assert.equal((await db.listIgnoredMissingPeriods({ taxYear: 2026 })).length, 0);

    const removedAgain = await db.deleteIgnoredMissingPeriod({
      seriesKey: 'payslip|spouse|cal employee connect',
      taxYear: 2026,
      periodKey: '2026-03',
    });
    assert.equal(removedAgain, false);
  });

  it('PostgresDatabase issues parameterized SQL for archive, restore, delete, and ignored periods', async () => {
    const queries: { sql: string; params: unknown[] | undefined }[] = [];
    const docId = '11111111-1111-4111-8111-111111111111';
    const fakeDocRow = {
      id: docId,
      sha256: 'c'.repeat(64),
      nextcloud_path: '/Taxes/2026/a.pdf',
      nextcloud_etag: '"e"',
      original_filename: 'a.pdf',
      cache_filename: `${'a'.repeat(32)}.pdf`,
      size_bytes: 512,
      tax_year: 2026,
      folder_path: '/2026',
      source: 'nextcloud',
      status: 'archived_user',
      extraction_status: 'extracted',
      page_count: 1,
      text_char_count: 100,
      extraction_error: null,
      account_id: null,
      last_synced_at: null,
      doc_owner: 'user',
      doc_category: 'payslip',
      institution: 'Workday',
      parser_name: 'workday_payslip',
      parser_version: '1.0',
      parse_status: 'parsed',
      parse_metadata_json: {},
      parsed_at: null,
      duplicate_of_document_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const client: PoolClientLike = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        if (sql.includes('DELETE FROM documents')) {
          return {
            rows: [{ tax_year: 2026, cache_filename: fakeDocRow.cache_filename }],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM ignored_missing_periods') && sql.startsWith('\n        SELECT')) {
          return {
            rows: [
              {
                id: 1,
                series_key: 'payslip|user|workday',
                tax_year: 2026,
                period_key: '2026-02-H1',
                reason: 'New hire',
                created_by: 1,
                created_at: new Date().toISOString(),
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO ignored_missing_periods')) {
          return {
            rows: [
              {
                id: 1,
                series_key: 'payslip|user|workday',
                tax_year: 2026,
                period_key: '2026-02-H1',
                reason: 'New hire',
                created_by: 1,
                created_at: new Date().toISOString(),
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('DELETE FROM ignored_missing_periods')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE documents')) {
          return { rows: [fakeDocRow], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };

    const poolFactory: PoolFactory = () => ({
      async connect() {
        return client;
      },
      async query(sql: string, params?: unknown[]) {
        return client.query(sql, params);
      },
      async end() {},
    });

    const pgDb = new PostgresDatabase('postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu', {
      poolFactory,
    });
    await pgDb.open();

    const arch = await pgDb.archiveDocument(docId, { reason: 'Not needed' });
    assert.equal(arch?.id, docId);

    const rest = await pgDb.restoreDocument(docId);
    assert.equal(rest?.id, docId);

    const del = await pgDb.deleteDocument(docId);
    assert.equal(del.deleted, true);
    assert.equal(del.taxYear, 2026);

    const upserted = await pgDb.upsertIgnoredMissingPeriod({
      seriesKey: 'payslip|user|workday',
      taxYear: 2026,
      periodKey: '2026-02-H1',
      reason: 'New hire',
      userId: 1,
    });
    assert.equal(upserted.period_key, '2026-02-H1');

    const listed = await pgDb.listIgnoredMissingPeriods({ taxYear: 2026 });
    assert.equal(listed.length, 1);

    const deletedIgnore = await pgDb.deleteIgnoredMissingPeriod({
      seriesKey: 'payslip|user|workday',
      taxYear: 2026,
      periodKey: '2026-02-H1',
    });
    assert.equal(deletedIgnore, true);

    assert.ok(queries.some((q) => q.sql.includes("status = 'archived_user'")));
    assert.ok(queries.some((q) => /DELETE FROM documents\s+WHERE id = \$1::uuid/.test(q.sql)));
    assert.ok(queries.some((q) => q.sql.includes('INSERT INTO ignored_missing_periods')));
    await pgDb.close();
  });
});
