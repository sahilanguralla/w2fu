import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { NextcloudClientPort, RemotePdfEntry, NextcloudConnectionStatus } from '@w2fu/shared';
import {
  NextcloudConflictError,
  NextcloudError,
  inferTaxYearFromPath,
} from '../src/nextcloud-client.js';
import { ParseService, computeTextFingerprint } from '../src/parse-service.js';
import { ParserRegistry } from '../src/parsers/registry.js';
import { PdfValidationError, SafePdfCache, inspectPdfBytes } from '../src/pdf-inspector.js';
import { SyncService } from '../src/sync-service.js';
import { FakeDatabase } from './helpers/fake-db.js';
import {
  makeBlankPdfBytes,
  makeEncryptedPdfBytes,
  makeMultilinePdfBytes,
  makeTextPdfBytes,
} from './helpers/pdf-fixtures.js';

export class FakeNextcloudClient implements NextcloudClientPort {
  public taxPath: string;

  public username: string;

  public entries = new Map<string, { entry: RemotePdfEntry; data: Buffer }>();

  public downloadCalls: string[] = [];

  public uploadCalls: string[] = [];

  public deleteCalls: string[] = [];

  public failingDownloads = new Map<string, Error>();

  public failingDeletes = new Map<string, Error>();

  private failListExc: Error | null = null;

  public listDelayMs = 0;

  public activeListCalls = 0;

  public maxConcurrentListCalls = 0;

  private etagSeq = 0;

  constructor(taxPath = '/Taxes', username = 'ncuser') {
    this.taxPath = taxPath.replace(/\/+$/, '') || '/';
    this.username = username;
  }

  private nextEtag(): string {
    this.etagSeq += 1;
    return `"etag-${this.etagSeq}"`;
  }

  private toRelative(fullPath: string): string {
    const prefix = this.taxPath === '/' ? '/' : `${this.taxPath}/`;
    if (!fullPath.startsWith(prefix)) {
      throw new Error(`Path outside tax_path: ${fullPath}`);
    }
    return fullPath.slice(prefix.length);
  }

  addEntry(
    fullPath: string,
    data: Buffer,
    opts?: { etag?: string; taxYear?: number | null },
  ): RemotePdfEntry {
    const rel = this.toRelative(fullPath);
    const lastSlash = rel.lastIndexOf('/');
    const parent = lastSlash !== -1 ? rel.slice(0, lastSlash) : '';
    const folderPath = parent ? `/${parent}` : '/';
    const filename = lastSlash !== -1 ? rel.slice(lastSlash + 1) : rel;
    const resolvedYear = opts?.taxYear !== undefined ? opts.taxYear : inferTaxYearFromPath(rel);
    const entry: RemotePdfEntry = {
      relativePath: rel,
      fullPath,
      filename,
      etag: opts?.etag !== undefined ? opts.etag : this.nextEtag(),
      sizeBytes: data.length,
      taxYear: resolvedYear,
      folderPath,
    };
    this.entries.set(fullPath, { entry, data });
    return entry;
  }

  moveEntry(
    oldFullPath: string,
    newFullPath: string,
    opts?: { taxYear?: number | null },
  ): RemotePdfEntry {
    const existing = this.entries.get(oldFullPath);
    if (!existing) throw new Error(`Missing entry: ${oldFullPath}`);
    this.entries.delete(oldFullPath);
    return this.addEntry(newFullPath, existing.data, { taxYear: opts?.taxYear });
  }

  removeEntry(fullPath: string): void {
    this.entries.delete(fullPath);
  }

  failWith(message: string): void {
    this.failListExc = new NextcloudError(message);
  }

  clearFailure(): void {
    this.failListExc = null;
  }

  async testConnection(): Promise<NextcloudConnectionStatus> {
    return {
      reachable: true,
      status: 'ok',
      http_status: 207,
      tax_path: this.taxPath,
    };
  }

  async listPdfs(): Promise<RemotePdfEntry[]> {
    this.activeListCalls += 1;
    this.maxConcurrentListCalls = Math.max(this.maxConcurrentListCalls, this.activeListCalls);
    try {
      if (this.listDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.listDelayMs));
      }
      if (this.failListExc !== null) {
        throw this.failListExc;
      }
      return Array.from(this.entries.values()).map((v) => structuredClone(v.entry));
    } finally {
      this.activeListCalls -= 1;
    }
  }

  async downloadPdf(fullPath: string): Promise<Buffer> {
    this.downloadCalls.push(fullPath);
    const failErr = this.failingDownloads.get(fullPath);
    if (failErr) {
      throw failErr;
    }
    const found = this.entries.get(fullPath);
    if (!found) {
      throw new NextcloudError(`Not found: ${fullPath}`);
    }
    return found.data;
  }

  async uploadPdf(
    relativeSubpath: string,
    data: Buffer | Uint8Array,
    opts?: { ifNoneMatch?: boolean },
  ): Promise<RemotePdfEntry> {
    this.uploadCalls.push(relativeSubpath);
    const fullPath =
      this.taxPath === '/' ? `/${relativeSubpath}` : `${this.taxPath}/${relativeSubpath}`;
    if (opts?.ifNoneMatch && this.entries.has(fullPath)) {
      throw new NextcloudConflictError(`Nextcloud PUT failed with HTTP 412 for ${relativeSubpath}`);
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    return this.addEntry(fullPath, buf);
  }

  async movePdf(sourceFullPath: string, destRelativeSubpath: string): Promise<RemotePdfEntry> {
    const destFullPath =
      this.taxPath === '/' ? `/${destRelativeSubpath}` : `${this.taxPath}/${destRelativeSubpath}`;
    return this.moveEntry(sourceFullPath, destFullPath);
  }

  async deletePdf(fullPath: string): Promise<{ deleted: boolean; alreadyMissing: boolean }> {
    this.deleteCalls.push(fullPath);
    const err = this.failingDeletes.get(fullPath);
    if (err) {
      throw err;
    }
    if (!this.entries.has(fullPath)) {
      return { deleted: false, alreadyMissing: true };
    }
    this.entries.delete(fullPath);
    return { deleted: true, alreadyMissing: false };
  }
}

describe('SyncServiceTests', () => {
  let tmpDir: string;
  let cache: SafePdfCache;
  let db: FakeDatabase;
  let nc: FakeNextcloudClient;
  const secret = 'super-secret-nc-pw!@#';
  let svc: SyncService;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w2fu-sync-test-'));
    cache = new SafePdfCache(tmpDir);
    db = new FakeDatabase();
    nc = new FakeNextcloudClient();
    svc = new SyncService(db, nc, cache, {
      nextcloudAppPasswordForRedaction: secret,
    });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('sync deduplicates ui upload and handles move and delete', async () => {
    const pdfBytes = makeTextPdfBytes('Paystub Gross 5000.00');

    const doc = await svc.uploadFromUi('pay.pdf', pdfBytes, 2026);
    assert.equal(doc.duplicate, false);
    assert.equal(doc.nextcloud_path, '/Taxes/2026/uploads/pay.pdf');
    assert.equal(doc.source, 'ui_upload');
    assert.equal(doc.tax_year, 2026);
    assert.equal(doc.extraction_status, 'extracted');

    const stats1 = await svc.syncFromNextcloud('manual');
    assert.equal(stats1.status, 'success');
    assert.equal(stats1.added, 0);
    assert.equal((await db.listDocuments({ includeArchived: true })).length, 1);

    nc.moveEntry('/Taxes/2026/uploads/pay.pdf', '/Taxes/2025/pay.pdf', { taxYear: 2025 });
    const stats2 = await svc.syncFromNextcloud('manual');
    assert.equal(stats2.status, 'success');
    assert.equal(stats2.added, 0);
    assert.equal((await db.listDocuments({ includeArchived: true })).length, 1);
    const updatedDoc = await db.getDocument(doc.id);
    assert.ok(updatedDoc !== null);
    assert.equal(updatedDoc.tax_year, 2025);
    assert.equal(updatedDoc.nextcloud_path, '/Taxes/2025/pay.pdf');
    assert.equal(updatedDoc.status, 'active');

    nc.removeEntry('/Taxes/2025/pay.pdf');
    const stats3 = await svc.syncFromNextcloud('manual');
    assert.equal(stats3.status, 'success');
    assert.equal(stats3.archived, 1);
    const archivedDoc = await db.getDocument(doc.id);
    assert.ok(archivedDoc !== null);
    assert.equal(archivedDoc.status, 'archived_missing_in_nextcloud');
  });

  it('failed sync preserves existing documents and sanitizes errors', async () => {
    const pdfBytes = makeTextPdfBytes('Existing W2');
    nc.addEntry('/Taxes/2025/w2.pdf', pdfBytes);
    const initial = await svc.syncFromNextcloud('manual');
    assert.equal(initial.added, 1);
    assert.equal((await db.listDocuments({ includeArchived: false })).length, 1);

    const encoded = encodeURIComponent(secret)
      .replace(/!/g, '%21')
      .replace(/'/g, '%27')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/\*/g, '%2A');
    const basic = Buffer.from(`ncuser:${secret}`, 'utf8').toString('base64');
    nc.failWith(`Auth failed for ${secret} url=${encoded} header=Basic ${basic}`);

    const res = await svc.syncFromNextcloud('scheduled');
    assert.equal(res.status, 'error');
    assert.ok(res.error);
    assert.equal(res.error.includes(secret), false);
    assert.equal(res.error.includes(encoded), false);
    assert.equal(res.error.includes(basic), false);
    assert.ok(res.error.includes('[REDACTED]'));
    assert.equal((await db.listDocuments({ includeArchived: false })).length, 1);

    const latestRun = await db.getLatestSyncRun();
    assert.ok(latestRun !== null);
    assert.equal(latestRun.status, 'error');
    assert.ok(latestRun.error_message);
    assert.equal(latestRun.error_message.includes(secret), false);
    assert.equal(latestRun.error_message.includes(encoded), false);
    assert.equal(latestRun.error_message.includes(basic), false);
  });

  it('sync skips unchanged etag without downloading', async () => {
    const pdfBytes = makeTextPdfBytes('1099-DIV Dividends 123.45');
    nc.addEntry('/Taxes/2025/div.pdf', pdfBytes, { etag: '"v1"' });

    const res1 = await svc.syncFromNextcloud('manual');
    assert.equal(res1.added, 1);
    assert.equal(nc.downloadCalls.length, 1);

    nc.downloadCalls.length = 0;
    const res2 = await svc.syncFromNextcloud('manual');
    assert.equal(res2.unchanged, 1);
    assert.equal(res2.added, 0);
    assert.equal(nc.downloadCalls.length, 0);
  });

  it('sync isolates bad and corrupt pdfs without aborting', async () => {
    const goodPdf = makeTextPdfBytes('Valid 1099-INT');
    const corruptPdf = Buffer.from('%PDF-1.4\nthis-is-corrupted-body', 'utf8');
    const spoofedPdf = Buffer.from('<html>Not a PDF</html>', 'utf8');

    nc.addEntry('/Taxes/2025/good.pdf', goodPdf);
    nc.addEntry('/Taxes/2025/corrupt.pdf', corruptPdf);
    nc.addEntry('/Taxes/2025/spoofed.pdf', spoofedPdf);
    nc.addEntry('/Taxes/2025/failing_dl.pdf', goodPdf);
    nc.failingDownloads.set(
      '/Taxes/2025/failing_dl.pdf',
      new NextcloudError(`Download failed with ${secret}`),
    );

    const res = await svc.syncFromNextcloud('manual');
    assert.equal(res.status, 'success');
    assert.equal(res.discovered, 4);
    assert.equal(res.added, 2);
    assert.equal(res.errors, 3);
    assert.equal(res.archived, 0);

    const goodDoc = await db.getDocumentByNextcloudPath('/Taxes/2025/good.pdf');
    assert.ok(goodDoc !== null);
    assert.equal(goodDoc.extraction_status, 'extracted');

    const corruptDoc = await db.getDocumentByNextcloudPath('/Taxes/2025/corrupt.pdf');
    assert.ok(corruptDoc !== null);
    assert.equal(corruptDoc.extraction_status, 'error');
    assert.ok(corruptDoc.extraction_error);
  });

  it('sync lock prevents concurrent overlap', async () => {
    nc.addEntry('/Taxes/2025/w2.pdf', makeTextPdfBytes('W2'));
    nc.listDelayMs = 50;

    const [r1, r2] = await Promise.all([
      svc.syncFromNextcloud('manual'),
      svc.syncFromNextcloud('scheduled'),
    ]);
    assert.equal(nc.maxConcurrentListCalls, 1);
    assert.deepEqual(new Set([r1.status, r2.status]), new Set(['success']));
    assert.equal(r1.added + r2.added, 1);
    assert.equal(r1.unchanged + r2.unchanged, 1);
  });

  it('upload from ui validates sanitizes and deduplicates', async () => {
    const pdfBytes = makeTextPdfBytes('Brokerage Statement');

    await assert.rejects(() => svc.uploadFromUi('test.pdf', pdfBytes, 1999));
    await assert.rejects(() => svc.uploadFromUi('test.pdf', pdfBytes, true as unknown as number));
    await assert.rejects(() => svc.uploadFromUi('bad.exe', pdfBytes, 2025), PdfValidationError);
    await assert.rejects(
      () => svc.uploadFromUi('fake.pdf', Buffer.from('not-a-pdf', 'utf8'), 2025),
      PdfValidationError,
    );

    const first = await svc.uploadFromUi('../../secret/My W2 (2025)!.pdf', pdfBytes, 2025);
    assert.equal(first.duplicate, false);
    assert.equal(first.original_filename, 'My_W2_2025.pdf');
    assert.equal(first.nextcloud_path, '/Taxes/2025/uploads/My_W2_2025.pdf');
    assert.equal(nc.uploadCalls.length, 1);

    const second = await svc.uploadFromUi('different_name.pdf', pdfBytes, 2025);
    assert.equal(second.duplicate, true);
    assert.equal(second.id, first.id);
    assert.equal(nc.uploadCalls.length, 1);
  });

  it('reextract document reads cache and updates db', async () => {
    const pdfBytes = makeTextPdfBytes('Reextract Me 2025');
    const doc = await svc.uploadFromUi('reextract.pdf', pdfBytes, 2025);

    await db.saveExtraction(doc.id, [], 'error', 0, 0, 'old error');

    const refreshed = await svc.reextractDocument(doc.id);
    assert.equal(refreshed.extraction_status, 'extracted');
    assert.equal(refreshed.page_count, 1);
    assert.ok(refreshed.text_char_count > 0);
    assert.equal(refreshed.extraction_error, null);
    const pages = await db.getDocumentPages(doc.id);
    assert.equal(pages.length, 1);
    assert.ok(pages[0]!.raw_text.includes('Reextract Me'));

    await assert.rejects(() => svc.reextractDocument(crypto.randomUUID()), /not found/i);
  });

  it('run background loop handles errors and stops cleanly', async () => {
    nc.failWith(`Temporary outage ${secret}`);
    const controller = new AbortController();

    const task = svc.runBackgroundLoop(60, controller.signal);
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await task;

    const latest = await db.getLatestSyncRun();
    assert.ok(latest !== null);
    assert.equal(latest.trigger, 'scheduled');
    assert.equal(latest.status, 'error');
    assert.ok(latest.error_message);
    assert.equal(latest.error_message.includes(secret), false);
  });

  it('move reuses cache without reextracting and reappearing doc reactivates', async () => {
    let inspectCalls = 0;
    const spyInspect: typeof inspectPdfBytes = async (data, fn) => {
      inspectCalls += 1;
      return inspectPdfBytes(data, fn);
    };
    const svcSpy = new SyncService(db, nc, cache, {
      nextcloudAppPasswordForRedaction: secret,
      inspectPdfFn: spyInspect,
    });

    const pdfBytes = makeTextPdfBytes('Reuse Cache PDF');
    nc.addEntry('/Taxes/2025/orig.pdf', pdfBytes, { etag: '"etag-1"' });
    const res1 = await svcSpy.syncFromNextcloud('manual');
    assert.equal(res1.added, 1);
    const doc1 = await db.getDocumentByNextcloudPath('/Taxes/2025/orig.pdf');
    assert.ok(doc1 !== null);
    const cachedFilesBefore = new Set(await fs.readdir(tmpDir));

    inspectCalls = 0;
    nc.moveEntry('/Taxes/2025/orig.pdf', '/Taxes/2026/moved.pdf');
    const res2 = await svcSpy.syncFromNextcloud('manual');
    assert.equal(inspectCalls, 0);
    assert.equal(res2.deduplicated, 1);
    assert.deepEqual(new Set(await fs.readdir(tmpDir)), cachedFilesBefore);
    const doc2 = await db.getDocument(doc1.id);
    assert.ok(doc2 !== null);
    assert.equal(doc2.cache_filename, doc1.cache_filename);
    assert.equal(doc2.tax_year, 2026);

    nc.removeEntry('/Taxes/2026/moved.pdf');
    await svcSpy.syncFromNextcloud('manual');
    assert.equal((await db.getDocument(doc1.id))!.status, 'archived_missing_in_nextcloud');

    nc.addEntry('/Taxes/2026/moved.pdf', pdfBytes, { etag: '"etag-reappear"' });
    const res3 = await svcSpy.syncFromNextcloud('manual');
    assert.equal(res3.status, 'success');
    const doc3 = await db.getDocument(doc1.id);
    assert.ok(doc3 !== null);
    assert.equal(doc3.status, 'active');
  });

  it('same path content change replaces active document', async () => {
    const pdfV1 = makeTextPdfBytes('Statement Version 1');
    const pdfV2 = makeTextPdfBytes('Statement Version 2');
    nc.addEntry('/Taxes/2025/stmt.pdf', pdfV1, { etag: '"v1"' });
    await svc.syncFromNextcloud('manual');
    const docV1 = await db.getDocumentByNextcloudPath('/Taxes/2025/stmt.pdf');
    assert.ok(docV1 !== null);

    nc.addEntry('/Taxes/2025/stmt.pdf', pdfV2, { etag: '"v2"' });
    const res2 = await svc.syncFromNextcloud('manual');
    assert.equal(res2.updated, 1);
    assert.equal(res2.added, 0);
    const docV2 = await db.getDocumentByNextcloudPath('/Taxes/2025/stmt.pdf');
    assert.ok(docV2 !== null);
    assert.notEqual(docV2.id, docV1.id);
    assert.equal(docV2.status, 'active');
    const oldDoc = await db.getDocument(docV1.id);
    assert.ok(oldDoc !== null);
    assert.equal(oldDoc.status, 'archived_missing_in_nextcloud');
  });

  it('upload collision disambiguates and never overwrites', async () => {
    const pdf1 = makeTextPdfBytes('Upload One');
    const pdf2 = makeTextPdfBytes('Upload Two');
    const pdf3 = makeTextPdfBytes('Upload Three');

    const doc1 = await svc.uploadFromUi('stmt.pdf', pdf1, 2026);
    assert.equal(doc1.nextcloud_path, '/Taxes/2026/uploads/stmt.pdf');

    const sha2 = crypto.createHash('sha256').update(pdf2).digest('hex');
    const doc2 = await svc.uploadFromUi('stmt.pdf', pdf2, 2026);
    const expectedName2 = `stmt_${sha2.slice(0, 8)}.pdf`;
    assert.equal(doc2.original_filename, expectedName2);
    assert.equal(doc2.nextcloud_path, `/Taxes/2026/uploads/${expectedName2}`);
    assert.deepEqual(nc.entries.get('/Taxes/2026/uploads/stmt.pdf')!.data, pdf1);
    assert.deepEqual(nc.entries.get(`/Taxes/2026/uploads/${expectedName2}`)!.data, pdf2);

    const remoteOnly = makeTextPdfBytes('Remote Unsynced');
    nc.addEntry('/Taxes/2026/uploads/remote.pdf', remoteOnly);
    const sha3 = crypto.createHash('sha256').update(pdf3).digest('hex');
    const doc3 = await svc.uploadFromUi('remote.pdf', pdf3, 2026);
    const expectedName3 = `remote_${sha3.slice(0, 8)}.pdf`;
    assert.equal(doc3.original_filename, expectedName3);
    assert.equal(doc3.nextcloud_path, `/Taxes/2026/uploads/${expectedName3}`);
    assert.deepEqual(nc.entries.get('/Taxes/2026/uploads/remote.pdf')!.data, remoteOnly);
    assert.deepEqual(nc.entries.get(`/Taxes/2026/uploads/${expectedName3}`)!.data, pdf3);
  });

  it('upload rejects corrupt pdf before nextcloud put but allows scanned and encrypted', async () => {
    const corrupt = Buffer.from('%PDF-1.4\ncorrupt-xref-payload', 'utf8');
    await assert.rejects(
      () => svc.uploadFromUi('corrupt.pdf', corrupt, 2026),
      /Invalid or corrupt PDF/,
    );
    assert.deepEqual(nc.uploadCalls, []);
    assert.deepEqual(await db.listDocuments({ includeArchived: true }), []);

    const scanned = await svc.uploadFromUi('scan.pdf', makeBlankPdfBytes(), 2026);
    assert.equal(scanned.extraction_status, 'scanned_no_text');

    const encrypted = await svc.uploadFromUi('locked.pdf', makeEncryptedPdfBytes(), 2026);
    assert.equal(encrypted.extraction_status, 'encrypted_pdf');
  });

  it('upsert receives pending before save_extraction and evicted cache updates', async () => {
    const seenUpsertStatuses: string[] = [];
    const origUpsert = db.upsertDocument.bind(db);
    db.upsertDocument = async (docInput) => {
      seenUpsertStatuses.push(String(docInput.extraction_status));
      return origUpsert(docInput);
    };

    const pdfBytes = makeTextPdfBytes('Atomic Extraction Test');
    nc.addEntry('/Taxes/2026/atomic.pdf', pdfBytes, { etag: '"etag-a1"' });
    const res = await svc.syncFromNextcloud('manual');
    assert.equal(res.added, 1);
    assert.deepEqual(seenUpsertStatuses, ['pending']);

    db.upsertDocument = origUpsert;

    const doc = await db.getDocumentByNextcloudPath('/Taxes/2026/atomic.pdf');
    assert.ok(doc !== null);
    assert.equal(doc.extraction_status, 'extracted');
    const oldCache = doc.cache_filename;

    await fs.unlink(cache.resolvePath(oldCache));
    nc.moveEntry('/Taxes/2026/atomic.pdf', '/Taxes/2026/atomic_moved.pdf');
    const res2 = await svc.syncFromNextcloud('manual');
    assert.equal(res2.updated, 1);
    const refreshed = await db.getDocument(doc.id);
    assert.ok(refreshed !== null);
    assert.notEqual(refreshed.cache_filename, oldCache);
    assert.deepEqual(await cache.read(refreshed.cache_filename), pdfBytes);
  });

  it('sanitize redacts base64 password spanning 400 chars', () => {
    const b64Pw = Buffer.from(secret, 'utf8').toString('base64');
    const prefix = 'z'.repeat(400 - 12);
    const sanitized = svc.sanitize(`${prefix}${b64Pw} end`);
    assert.equal(sanitized.includes(b64Pw.slice(0, 6)), false);
    assert.ok(sanitized.includes('[REDACTED]'));
    assert.equal(sanitized, `${prefix}[REDACTED] end`.slice(0, 400));
  });

  it('detects semantic duplicates for re-saved PDFs and preserves exact SHA-256 dedup', async () => {
    const parseService = new ParseService(db, new ParserRegistry());
    const svcWithParse = new SyncService(db, nc, cache, {
      nextcloudAppPasswordForRedaction: secret,
      parseService,
    });

    const payslipLines = [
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
      'Summary',
      'Current Gross Pay 5,000.00 Net Pay 3,367.50',
    ];

    const pdf1 = makeMultilinePdfBytes(payslipLines);
    const pdf2Resaved = makeMultilinePdfBytes([
      ...payslipLines,
      'Printed Copy Timestamp: 2026-02-20',
    ]);
    assert.notEqual(
      crypto.createHash('sha256').update(pdf1).digest('hex'),
      crypto.createHash('sha256').update(pdf2Resaved).digest('hex'),
    );

    const first = await svcWithParse.uploadFromUi('payslip_feb.pdf', pdf1, 2026);
    assert.equal(first.duplicate, false);
    assert.equal(first.semantic_duplicate_of, null);

    // Exact SHA-256 re-upload still returns duplicate: true
    const exactDup = await svcWithParse.uploadFromUi('payslip_feb_exact.pdf', pdf1, 2026);
    assert.equal(exactDup.duplicate, true);
    assert.equal(exactDup.id, first.id);

    // Re-saved PDF with different SHA-256 is flagged via semantic_duplicate_of
    const resaved = await svcWithParse.uploadFromUi('payslip_feb_resaved.pdf', pdf2Resaved, 2026);
    assert.equal(resaved.duplicate, false);
    assert.notEqual(resaved.id, first.id);
    assert.equal(resaved.semantic_duplicate_of, first.id);

    const dupReport = await parseService.detectDuplicateDocuments({ taxYear: 2026 });
    assert.equal(dupReport.total_groups, 1);
    assert.equal(dupReport.total_duplicate_documents, 1);
    assert.equal(dupReport.groups[0]!.match_type, 'semantic_record');
    assert.equal(dupReport.groups[0]!.canonical.id, first.id);
    assert.equal(dupReport.groups[0]!.duplicates[0]!.id, resaved.id);
  });

  it('does NOT flag distinct same-period ad-hoc bonus or RSU checks as duplicates', async () => {
    const parseService = new ParseService(db, new ParserRegistry());
    const svcWithParse = new SyncService(db, nc, cache, {
      nextcloudAppPasswordForRedaction: secret,
      parseService,
    });

    const regularCheck = makeMultilinePdfBytes([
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
      'Summary',
      'Current Gross Pay 5,000.00 Net Pay 4,100.00',
    ]);

    const bonusCheckSamePeriod = makeMultilinePdfBytes([
      'Company: Acme Corp',
      'Name: Primary Earner',
      'Pay Period Begin: 02/01/2026',
      'Pay Period End: 02/15/2026',
      'Check Date: 02/18/2026',
      'Earnings',
      'Description Dates Hours Rate Amount YTD',
      'Bonus Pay 02/01/2026 - 02/15/2026 0 0.00 8,000.00 8,000.00',
      'Employee Taxes',
      'Description Amount YTD',
      'Federal Withholding 1,760.00 4,460.00',
      'Summary',
      'Current Gross Pay 8,000.00 Net Pay 6,240.00',
    ]);

    const doc1 = await svcWithParse.uploadFromUi('regular_feb15.pdf', regularCheck, 2026);
    const doc2 = await svcWithParse.uploadFromUi('bonus_feb18.pdf', bonusCheckSamePeriod, 2026);

    assert.equal(doc1.semantic_duplicate_of, null);
    assert.equal(doc2.semantic_duplicate_of, null);

    const dupReport = await parseService.detectDuplicateDocuments({ taxYear: 2026 });
    assert.equal(dupReport.total_groups, 0);
    assert.equal(dupReport.total_duplicate_documents, 0);
  });

  it('does NOT flag scanned or empty PDFs as duplicates', async () => {
    const parseService = new ParseService(db, new ParserRegistry());
    const svcWithParse = new SyncService(db, nc, cache, {
      nextcloudAppPasswordForRedaction: secret,
      parseService,
    });

    assert.equal(
      computeTextFingerprint([{ page_number: 1, raw_text: '   too short   ', tables_json: [] }]),
      null,
    );

    const scan1 = await svcWithParse.uploadFromUi('scan_one.pdf', makeBlankPdfBytes(1), 2026);
    const scan2 = await svcWithParse.uploadFromUi('scan_two.pdf', makeBlankPdfBytes(2), 2026);

    assert.equal(scan1.text_char_count, 0);
    assert.equal(scan2.text_char_count, 0);
    assert.equal(scan1.semantic_duplicate_of, null);
    assert.equal(scan2.semantic_duplicate_of, null);

    const dupReport = await parseService.detectDuplicateDocuments({ taxYear: 2026 });
    assert.equal(dupReport.total_groups, 0);
    assert.equal(dupReport.total_duplicate_documents, 0);
  });

  it('does NOT flag an original Shareworks statement as a duplicate of a blocked wash-sale-adjusted statement', async () => {
    const parseService = new ParseService(db, new ParserRegistry());
    const svcWithParse = new SyncService(db, nc, cache, {
      nextcloudAppPasswordForRedaction: secret,
      parseService,
    });

    const commonLines = [
      'Alice Example Account Summary',
      'Summary Period: 01-Jan-2026 to 20-Dec-2026',
      'Account Number: 12-3456-10',
      'RSU - Activity',
      'Share Units - Release (REF001)',
      'Grant Name: RSU Grant - 03/19/2022 Settlement Date: 21-Jan-2026',
      'Grant Date: 19-Mar-2022 Release Method: Sell enough shares to cover taxes, receive',
      'Release Price: $80.00 USD Number of Restricted Awards Released: 16',
      'Sale Price: $79.5000 USD Number of Restricted Awards Sold: 10',
      'Quantity Released: 16 Number of Restricted Awards Disbursed: 6',
      'Release Date: 16-Jan-2026 Gross Release Value: $1,280.00 USD',
      'Total Value: $795.00 USD',
    ];
    // Same text PDF uploaded first with wash-sale-adjusted filename (blocked by filename),
    // then re-saved with different SHA-256 and uploaded as original statement_2.pdf
    const blockedPdf = makeMultilinePdfBytes(commonLines);
    const origPdf = Buffer.concat([blockedPdf, Buffer.from('% original copy\n', 'latin1')]);

    const blockedDoc = await svcWithParse.uploadFromUi(
      'Shareworks_2026_Wash_Sale_Adjusted.pdf',
      blockedPdf,
      2026,
    );
    assert.equal(blockedDoc.parse_status, 'error');
    assert.equal(blockedDoc.parse_metadata_json?.blocked_wash_sale_adjusted, true);

    const origDoc = await svcWithParse.uploadFromUi('statement_2.pdf', origPdf, 2026);
    assert.equal(origDoc.parse_status, 'parsed');
    assert.equal(origDoc.semantic_duplicate_of, null);

    const dupReport = await parseService.detectDuplicateDocuments({ taxYear: 2026 });
    assert.equal(dupReport.total_groups, 0);
    assert.equal(dupReport.total_duplicate_documents, 0);
  });

  it('Nextcloud re-sync does NOT un-archive documents marked archived_duplicate', async () => {
    const parseService = new ParseService(db, new ParserRegistry());
    const svcWithParse = new SyncService(db, nc, cache, {
      nextcloudAppPasswordForRedaction: secret,
      parseService,
    });

    const text =
      'Annual Brokerage Consolidated Tax Statement 2026 Account Ending 9876 Total Dividends 1,234.56';
    const pdf1 = makeTextPdfBytes(text);
    const pdf2 = Buffer.concat([pdf1, Buffer.from('% resaved copy\n', 'latin1')]);

    nc.addEntry('/Taxes/2026/stmt_a.pdf', pdf1, { etag: '"e-a1"' });
    nc.addEntry('/Taxes/2026/stmt_b.pdf', pdf2, { etag: '"e-b1"' });

    const initialSync = await svcWithParse.syncFromNextcloud('manual');
    assert.equal(initialSync.added, 2);

    const docA = await db.getDocumentByNextcloudPath('/Taxes/2026/stmt_a.pdf');
    const docB = await db.getDocumentByNextcloudPath('/Taxes/2026/stmt_b.pdf');
    assert.ok(docA && docB);

    await db.resolveDuplicateDocuments({
      canonicalDocumentId: docA.id,
      duplicateDocumentIds: [docB.id],
      action: 'archive',
      userId: null,
      reason: 'Archived duplicate in test',
    });
    assert.equal((await db.getDocument(docB.id))!.status, 'archived_duplicate');

    // Re-sync with unchanged etag: must remain archived_duplicate and not download
    nc.downloadCalls.length = 0;
    const resyncSameEtag = await svcWithParse.syncFromNextcloud('manual');
    assert.equal(resyncSameEtag.status, 'success');
    assert.equal(resyncSameEtag.unchanged, 2);
    assert.equal(nc.downloadCalls.length, 0);
    assert.equal((await db.getDocument(docB.id))!.status, 'archived_duplicate');

    // Re-sync after etag changes (or file moved) for same SHA-256: must still stay archived_duplicate
    nc.moveEntry('/Taxes/2026/stmt_b.pdf', '/Taxes/2026/stmt_b_moved.pdf');
    const resyncChangedEtag = await svcWithParse.syncFromNextcloud('manual');
    assert.equal(resyncChangedEtag.status, 'success');
    assert.equal(resyncChangedEtag.deduplicated, 1);
    const refreshedB = await db.getDocument(docB.id);
    assert.ok(refreshedB !== null);
    assert.equal(refreshedB.status, 'archived_duplicate');
    assert.equal(refreshedB.duplicate_of_document_id, docA.id);
  });

  it('Nextcloud re-sync does NOT un-archive documents marked archived_user', async () => {
    const parseService = new ParseService(db, new ParserRegistry());
    const svcWithParse = new SyncService(db, nc, cache, {
      nextcloudAppPasswordForRedaction: secret,
      parseService,
    });

    const pdf = makeTextPdfBytes('Monthly Payslip January 2026 Gross Pay $5,000.00');
    nc.addEntry('/Taxes/2026/pay_jan.pdf', pdf, { etag: '"e-u1"' });

    const initialSync = await svcWithParse.syncFromNextcloud('manual');
    assert.equal(initialSync.added, 1);

    const doc = await db.getDocumentByNextcloudPath('/Taxes/2026/pay_jan.pdf');
    assert.ok(doc);

    await db.archiveDocument(doc.id, { reason: 'Archived manually by user' });
    assert.equal((await db.getDocument(doc.id))!.status, 'archived_user');

    // Re-sync with unchanged ETag: must remain archived_user and skip download
    nc.downloadCalls.length = 0;
    const resyncSame = await svcWithParse.syncFromNextcloud('manual');
    assert.equal(resyncSame.status, 'success');
    assert.equal(resyncSame.unchanged, 1);
    assert.equal(nc.downloadCalls.length, 0);
    assert.equal((await db.getDocument(doc.id))!.status, 'archived_user');

    // Re-sync after file is moved/ETag changed for same SHA-256: must still stay archived_user
    nc.moveEntry('/Taxes/2026/pay_jan.pdf', '/Taxes/2026/pay_jan_renamed.pdf');
    const resyncMoved = await svcWithParse.syncFromNextcloud('manual');
    assert.equal(resyncMoved.status, 'success');
    assert.equal(resyncMoved.deduplicated, 1);
    const afterMove = await db.getDocument(doc.id);
    assert.ok(afterMove);
    assert.equal(afterMove.status, 'archived_user');
    assert.equal(afterMove.nextcloud_path, '/Taxes/2026/pay_jan_renamed.pdf');
  });
});
