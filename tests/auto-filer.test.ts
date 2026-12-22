import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type {
  AppConfig,
  ParsedDocumentResult,
  ParseServicePort,
  RemotePdfEntry,
} from '../shared/contracts.js';
import type { DocumentPageRecord, DocumentRecord, OwnerRole } from '../shared/types.js';
import { AccountRegistry } from '../src/account-registry.js';
import { AutoFiler, CATEGORY_FOLDERS, OWNER_FOLDERS } from '../src/auto-filer.js';
import {
  NextcloudConflictError,
  NextcloudError,
  NextcloudWebDavClient,
  inferTaxYearFromPath,
} from '../src/nextcloud-client.js';
import { ParseService } from '../src/parse-service.js';
import { createParsedDocumentResult, createParsedLineItem } from '../src/parsers/base.js';
import { ParserRegistry } from '../src/parsers/registry.js';
import { OllamaTier2Parser } from '../src/parsers/tier2-ollama.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { SyncService } from '../src/sync-service.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { makeMultilinePdfBytes, makeTextPdfBytes } from './helpers/pdf-fixtures.js';

class Phase2FakeNextcloudClient {
  public taxPath: string;
  public username: string;
  public entries = new Map<string, { entry: RemotePdfEntry; data: Buffer }>();
  public downloadCalls: string[] = [];
  public uploadCalls: string[] = [];
  public moveCalls: Array<[string, string]> = [];
  public conflictPaths = new Set<string>();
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

  async testConnection() {
    return {
      reachable: true,
      status: 'ok',
      http_status: 207,
      tax_path: this.taxPath,
    };
  }

  async listPdfs(): Promise<RemotePdfEntry[]> {
    return Array.from(this.entries.values()).map((v) => structuredClone(v.entry));
  }

  async downloadPdf(fullPath: string): Promise<Buffer> {
    this.downloadCalls.push(fullPath);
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
    this.moveCalls.push([sourceFullPath, destRelativeSubpath]);
    const destFullPath =
      this.taxPath === '/' ? `/${destRelativeSubpath}` : `${this.taxPath}/${destRelativeSubpath}`;
    if (this.conflictPaths.has(destFullPath) || this.entries.has(destFullPath)) {
      throw new NextcloudConflictError(
        `Nextcloud MOVE failed with HTTP 412 for ${destRelativeSubpath}`,
      );
    }
    if (!this.entries.has(sourceFullPath)) {
      throw new NextcloudError(`Source not found: ${sourceFullPath}`);
    }
    return this.moveEntry(sourceFullPath, destFullPath);
  }
}

class MoveMockWebDavServer {
  public requests: Array<[string, string, Record<string, string | string[] | undefined>, Buffer]> =
    [];
  public pdfBlobs = new Map<string, Buffer>();
  public existingDirs = new Set<string>();
  public forceStatus: number | null = null;
  public forceBody: Buffer = Buffer.alloc(0);
  public baseUrl = '';
  private server: http.Server | null = null;

  async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const reqMethod = req.method ?? 'GET';
      const reqPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
      this.requests.push([reqMethod, reqPath, req.headers, body]);

      if (this.forceStatus !== null) {
        res.writeHead(this.forceStatus);
        res.end(this.forceBody);
        return;
      }

      if (reqMethod === 'MKCOL') {
        if (this.existingDirs.has(reqPath)) {
          res.writeHead(405);
          res.end();
          return;
        }
        this.existingDirs.add(reqPath);
        res.writeHead(201);
        res.end();
        return;
      }

      if (reqMethod === 'MOVE') {
        const destHeader = String(req.headers['destination'] ?? '');
        const overwrite = String(req.headers['overwrite'] ?? 'T');
        const destPath = decodeURIComponent(new URL(destHeader).pathname);
        if (!this.pdfBlobs.has(reqPath)) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (overwrite === 'F' && this.pdfBlobs.has(destPath)) {
          res.writeHead(412);
          res.end();
          return;
        }
        const blob = this.pdfBlobs.get(reqPath)!;
        this.pdfBlobs.delete(reqPath);
        this.pdfBlobs.set(destPath, blob);
        res.writeHead(201, { ETag: '"moved-etag-1"' });
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.closeAllConnections?.();
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('NextcloudMoveTests', () => {
  let server: MoveMockWebDavServer;

  beforeEach(async () => {
    server = new MoveMockWebDavServer();
  });

  afterEach(async () => {
    await server.stop();
  });

  it('move_pdf enforces boundaries uses Overwrite F and never deletes', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4\n%move-test\n', 'utf8');
    const srcDav = '/remote.php/dav/files/alice/Taxes/2026/uploads/pay.pdf';
    server.pdfBlobs.set(srcDav, pdfBytes);
    server.existingDirs.add('/remote.php/dav/files/alice/Taxes');
    await server.start();

    const secretPw = 'secret-move-password-999';
    const client = new NextcloudWebDavClient(server.baseUrl, 'alice', secretPw, '/Taxes');
    assert.equal('deletePdf' in client, false);

    for (const badSrc of [
      '/Taxes-evil/x.pdf',
      '/Taxes/../etc/x.pdf',
      '/Taxes/2026\\x.pdf',
      '/Taxes/2026/x\x00.pdf',
      '/Other/x.pdf',
      '/Taxes',
      '/Taxes/2026/not_a_pdf.txt',
    ]) {
      await assert.rejects(() => client.movePdf(badSrc, '2026/Primary/Payslips/pay.pdf'));
    }

    for (const badDest of [
      '../evil.pdf',
      '/abs/evil.pdf',
      '%2e%2e/evil.pdf',
      '2026\\evil.pdf',
      '2026/evil\x00.pdf',
      '2026/not_a_pdf.txt',
      '',
    ]) {
      await assert.rejects(() => client.movePdf('/Taxes/2026/uploads/pay.pdf', badDest));
    }

    assert.equal(server.requests.length, 0);

    const moved = await client.movePdf(
      '/Taxes/2026/uploads/pay.pdf',
      '2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf',
    );
    assert.equal(moved.relativePath, '2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf');
    assert.equal(moved.fullPath, '/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf');
    assert.equal(moved.filename, 'Workday Payslip - 2026-02-28.pdf');
    assert.equal(moved.folderPath, '/2026/Primary/Payslips');
    assert.equal(moved.taxYear, 2026);
    assert.equal(moved.etag, '"moved-etag-1"');

    const methods = server.requests.map((r) => r[0]);
    assert.equal(methods.includes('DELETE'), false);
    assert.equal(methods[methods.length - 1], 'MOVE');
    const moveHeaders = server.requests[server.requests.length - 1]![2];
    assert.equal(moveHeaders['overwrite'], 'F');
    assert.ok(
      String(moveHeaders['destination'] ?? '').endsWith(
        '/remote.php/dav/files/alice/Taxes/2026/Primary/Payslips/Workday%20Payslip%20-%202026-02-28.pdf',
      ),
    );
    assert.equal(server.pdfBlobs.has(srcDav), false);
    assert.deepEqual(
      server.pdfBlobs.get(
        '/remote.php/dav/files/alice/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf',
      ),
      pdfBytes,
    );
  });

  it('move_pdf raises conflict on 412 and sanitizes errors', async () => {
    server.pdfBlobs.set(
      '/remote.php/dav/files/alice/Taxes/2026/a.pdf',
      Buffer.from('%PDF-1.4\n1\n'),
    );
    server.pdfBlobs.set(
      '/remote.php/dav/files/alice/Taxes/2026/b.pdf',
      Buffer.from('%PDF-1.4\n2\n'),
    );
    await server.start();

    const secretPw = 'super-secret-nc-pw-412';
    const client = new NextcloudWebDavClient(server.baseUrl, 'alice', secretPw, '/Taxes');
    await assert.rejects(
      () => client.movePdf('/Taxes/2026/a.pdf', '2026/b.pdf'),
      NextcloudConflictError,
    );

    server.forceStatus = 401;
    server.forceBody = Buffer.from(`Auth failed for ${secretPw}`, 'utf8');
    await assert.rejects(
      async () => {
        await client.movePdf('/Taxes/2026/a.pdf', '2026/c.pdf');
      },
      (err: unknown) => {
        assert.ok(err instanceof NextcloudError);
        assert.equal(err.message.includes(secretPw), false);
        return true;
      },
    );
  });
});

async function insertDoc(
  db: FakeDatabase,
  opts: {
    filename: string;
    nextcloudPath: string;
    pages: DocumentPageRecord[];
    taxYear?: number | null;
    extractionStatus?: 'extracted' | 'scanned_no_text' | 'encrypted_pdf' | 'error';
  },
): Promise<DocumentRecord> {
  const sha = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  const doc = await db.upsertDocument({
    sha256: sha,
    nextcloud_path: opts.nextcloudPath,
    nextcloud_etag: '"e1"',
    original_filename: opts.filename,
    cache_filename: `${crypto.randomUUID().replaceAll('-', '')}.pdf`,
    size_bytes: 1024,
    tax_year: opts.taxYear ?? null,
    folder_path: '/2026',
    source: 'nextcloud',
    status: 'active',
    extraction_status: opts.extractionStatus ?? 'extracted',
  });
  const totalChars = opts.pages.reduce((acc, p) => acc + p.raw_text.length, 0);
  await db.saveExtraction(
    doc.id,
    opts.pages,
    opts.extractionStatus ?? 'extracted',
    opts.pages.length,
    totalChars,
  );
  return (await db.getDocument(doc.id))!;
}

describe('ParseServiceTests', () => {
  it('parse document persists account line items rsu and preserves overrides', async () => {
    const db = new FakeDatabase();
    await db.upsertRsuGrant({
      grant_label: 'G-100',
      ticker: 'ACME',
      ny_allocation_pct: '25.0000',
      ca_allocation_pct: '75.0000',
      owner: 'user',
    });
    const registry = new ParserRegistry();
    const acctReg = new AccountRegistry(db);
    const svc = new ParseService(db, registry, null, acctReg);

    const swPages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text:
          'Morgan Stanley\n' +
          'www.shareworks.com\n' +
          'Plan Number: PLAN-001\n' +
          'Account number: CS****1001\n' +
          'For the Period January 1 - March 31, 2026\n' +
          'Opening Balance 0.000\n' +
          'Closing Balance 60.000\n' +
          'Share Price $80.00\n',
        tables_json: [],
      },
      {
        page_number: 2,
        raw_text:
          'Stock Option and Award Activity\n' +
          '02/16/2026 Release G-100 100.000 $8,000.00 $3,200.00 $4,800.00\n' +
          '02/18/2026 RST $80.00 -40.000\n' +
          '60.000\n',
        tables_json: [],
      },
      {
        page_number: 3,
        raw_text: 'Share Purchase and Holdings Summary\n02/16/2026 RSU 100.000 $82.0000\n',
        tables_json: [],
      },
    ];
    const doc = await insertDoc(db, {
      filename: 'sw_q1.pdf',
      nextcloudPath: '/Taxes/2026/sw_q1.pdf',
      pages: swPages,
      taxYear: 2026,
    });

    db.lineItems.set(999, {
      id: 999,
      document_id: doc.id,
      account_id: null,
      tax_year: 2026,
      page_number: 1,
      category: 'rsu_income',
      label: 'Manual Override',
      raw_line: 'manual',
      amount_cents: 12345,
      owner: 'user',
      jurisdiction: 'all',
      state_code: null,
      taxable_fed: true,
      taxable_ca: true,
      taxable_ny: false,
      taxable_fica: false,
      amount_scope: 'period',
      pay_period_start: null,
      pay_period_end: null,
      parser_tier: 'tier1',
      confidence_status: 'overridden',
      reconciliation_status: 'active',
      reconciliation_note: null,
      explanation: null,
      statement_date: null,
      source_metadata_json: {},
      original_amount_cents: null,
      original_category: null,
      created_at: '',
      updated_at: '',
    });

    const res = await svc.parseDocument(doc.id);
    assert.equal(res.parse_result_summary.parse_status, 'parsed');
    assert.equal(res.parse_result_summary.doc_category, 'rsu_statement');
    assert.equal(res.line_items_count, 2);
    assert.ok(res.document.account_id !== null);

    const docItems = await db.listLineItems({ documentId: doc.id });
    assert.equal(docItems.length, 3);
    assert.ok(docItems.some((li) => li.confidence_status === 'overridden'));

    const grants = await db.listRsuGrants();
    assert.equal(grants.length, 1);
    assert.equal(grants[0]!.grant_label, 'G-100');
    assert.equal(grants[0]!.ny_allocation_pct, '25.0000');

    const vests = await db.listRsuVests(grants[0]!.id);
    assert.equal(vests.length, 1);
    assert.equal(vests[0]!.status, 'vested');
    assert.equal(vests[0]!.actual_fmv_cents, 8200);
    assert.equal(vests[0]!.actual_gross_cents, 820000);
    assert.equal(vests[0]!.reconciled_document_id, doc.id);
  });

  it('parse prior year return seeds unconfirmed and respects confirmed', async () => {
    const db = new FakeDatabase();
    const svc = new ParseService(db, new ParserRegistry(), null, new AccountRegistry(db));
    const retPages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text:
          'Form 1040 U.S. Individual Income Tax Return 2025\n' +
          'Married filing jointly\n' +
          '11 Adjusted gross income $300,000.00\n' +
          '24 Total tax $55,000.00\n',
        tables_json: [],
      },
    ];
    const doc = await insertDoc(db, {
      filename: '2025_1040.pdf',
      nextcloudPath: '/Taxes/2025/2025_1040.pdf',
      pages: retPages,
      taxYear: 2025,
    });
    await svc.parseDocument(doc.id);
    const seeded = await db.getPriorYearReturn(2025);
    assert.ok(seeded !== null);
    assert.equal(seeded.confirmed, false);
    assert.equal(seeded.fed_agi_cents, 30000000);
    assert.equal(seeded.fed_total_tax_cents, 5500000);

    await db.upsertPriorYearReturn(2025, {
      filing_status: 'mfj',
      fed_agi_cents: 31000000,
      fed_total_tax_cents: 5800000,
      confirmed: true,
    });
    await svc.parseDocument(doc.id);
    const after = await db.getPriorYearReturn(2025);
    assert.ok(after !== null);
    assert.equal(after.confirmed, true);
    assert.equal(after.fed_agi_cents, 31000000);
  });

  it('parse document llm fallback and reconcile year', async () => {
    const db = new FakeDatabase();
    const cfg: AppConfig = {
      databaseHost: 'postgres',
      databasePort: 5432,
      databaseName: 'tax',
      databaseUser: 'w2fu_app',
      databasePassword: 'pw',
      databaseDsn: 'postgresql://w2fu_app:pw@postgres:5432/tax',
      nextcloudUrl: 'https://cloud.example.com',
      nextcloudUsername: 'u',
      nextcloudAppPassword: 'p',
      nextcloudTaxPath: '/Taxes',
      nextcloudSyncIntervalSeconds: 300,
      cacheDir: '/data/cache',
      listenHost: '127.0.0.1',
      listenPort: 8080,
      sessionTtlHours: 24,
      secureCookies: true,
      llmFallbackEnabled: false,
      ollamaBaseUrl: 'http://ollama:11434',
      llmFallbackModel: 'qwen2.5:7b',
      ollamaKeepAlive: '5m',
      autoFileOnSync: false,
      adminUsername: null,
      adminPassword: null,
      appOrigin: 'https://w2fu.example.com',
    };
    const ollama = new OllamaTier2Parser(cfg);
    let ollamaCallCount = 0;
    ollama.parse = async (): Promise<ParsedDocumentResult> => {
      ollamaCallCount += 1;
      return createParsedDocumentResult({
        parserName: 'tier2_ollama',
        parserVersion: '1.0',
        docCategory: 'bank_statement',
        docOwner: 'joint',
        taxYear: 2026,
        institution: 'Custom Bank',
        confidence: 0.6,
        parseStatus: 'needs_confirmation',
        lineItems: [
          createParsedLineItem({
            pageNumber: 1,
            category: 'interest_taxable',
            label: 'Interest Earned',
            rawLine: 'Interest Earned $42.00',
            amountCents: 4200,
            owner: 'joint',
            parserTier: 'tier2',
            confidenceStatus: 'needs_confirmation',
          }),
        ],
      });
    };
    const svc = new ParseService(db, new ParserRegistry(), ollama, new AccountRegistry(db));

    const unknownDoc = await insertDoc(db, {
      filename: 'custom_bank.pdf',
      nextcloudPath: '/Taxes/2026/custom_bank.pdf',
      pages: [{ page_number: 1, raw_text: 'Custom Bank Interest Earned $42.00', tables_json: [] }],
      taxYear: 2026,
    });

    const res1 = await svc.parseDocument(unknownDoc.id, { useLlm: false });
    assert.equal(res1.parse_result_summary.parse_status, 'unmatched');
    assert.equal(ollamaCallCount, 0);
    assert.deepEqual(await db.listAccounts(), []);

    const res2 = await svc.parseDocument(unknownDoc.id, { useLlm: true });
    assert.equal(res2.parse_result_summary.parse_status, 'needs_confirmation');
    assert.equal(ollamaCallCount, 1);
    assert.equal((await db.listAccounts()).length, 1);

    ollamaCallCount = 0;
    const summary = await svc.parseAllDocuments({ taxYear: 2026, force: false });
    assert.equal(summary.parsed, 0);
    assert.equal(summary.skipped, 1);

    const w2Doc = await insertDoc(db, {
      filename: 'w2.pdf',
      nextcloudPath: '/Taxes/2026/w2.pdf',
      pages: [
        {
          page_number: 1,
          raw_text:
            'Form W-2 Wage and Tax Statement 2026\n' +
            'Acme Corp\n' +
            'Alice Example\n' +
            '1 Wages, tips, other comp $200,000.00\n' +
            '2 Federal income tax withheld $40,000.00\n',
          tables_json: [],
        },
      ],
      taxYear: 2026,
    });
    await svc.parseDocument(w2Doc.id);
    const w2Items = await db.listLineItems({ documentId: w2Doc.id });
    assert.equal(w2Items.length, 2);
    assert.ok(w2Items.every((li) => li.reconciliation_status === 'active'));
  });
});

describe('AutoFilerTests', () => {
  let db: FakeDatabase;
  let nc: Phase2FakeNextcloudClient;
  let filer: AutoFiler;

  beforeEach(() => {
    db = new FakeDatabase();
    nc = new Phase2FakeNextcloudClient('/Taxes');
    filer = new AutoFiler(db, nc);
  });

  async function addDoc(opts: {
    fullPath: string;
    filename: string;
    parseStatus?:
      'parsed' | 'needs_confirmation' | 'unmatched' | 'unreadable_scan' | 'error' | 'pending';
    docOwner?: OwnerRole | null;
    docCategory?: string | null;
    taxYear?: number | null;
    suggestedFilename?: string | null;
    confidence?: number;
  }): Promise<DocumentRecord> {
    const pdf = makeTextPdfBytes(`doc ${opts.filename}`);
    nc.addEntry(opts.fullPath, pdf, { taxYear: opts.taxYear });
    const doc = await db.upsertDocument({
      sha256: crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''),
      nextcloud_path: opts.fullPath,
      nextcloud_etag: '"e1"',
      original_filename: opts.filename,
      cache_filename: `${crypto.randomUUID().replaceAll('-', '')}.pdf`,
      size_bytes: pdf.length,
      tax_year: opts.taxYear ?? null,
      folder_path: '/2026/uploads',
      source: 'nextcloud',
      status: 'active',
      extraction_status: 'extracted',
    });
    const docOwner = opts.docOwner === undefined ? 'user' : opts.docOwner;
    const docCategory = opts.docCategory === undefined ? 'payslip' : opts.docCategory;
    await db.saveDocumentParse(doc.id, {
      docOwner,
      docCategory,
      institution: docOwner === 'user' ? 'Acme Corp' : 'Unknown',
      parserName: 'test',
      parserVersion: '1.0',
      parseStatus: opts.parseStatus ?? 'parsed',
      parseMetadataJson: {
        confidence: opts.confidence ?? 0.98,
        suggested_filename: opts.suggestedFilename ?? null,
      },
      taxYear: opts.taxYear ?? null,
    });
    return (await db.getDocument(doc.id))!;
  }

  it('folder constants match spec', () => {
    assert.equal(OWNER_FOLDERS['user'], 'Primary');
    assert.equal(OWNER_FOLDERS['spouse'], 'Spouse');
    assert.equal(OWNER_FOLDERS['joint'], 'Joint');
    assert.equal(CATEGORY_FOLDERS['payslip'], 'Payslips');
    assert.equal(CATEGORY_FOLDERS['rsu_statement'], 'RSU - Shareworks');
    assert.equal(CATEGORY_FOLDERS['retirement_401k'], 'Brokerage');
    assert.equal(CATEGORY_FOLDERS['credit_card'], 'Credit Cards');
    assert.equal(CATEGORY_FOLDERS['form_1099_b'], '1099s');
    assert.equal(CATEGORY_FOLDERS['w2'], 'W-2');
    assert.equal(CATEGORY_FOLDERS['tax_return'], 'Tax Returns');
  });

  it('preview_moves classifies routes needs_review and detects noop', async () => {
    const dWorkday = await addDoc({
      fullPath: '/Taxes/2026/uploads/raw_workday.pdf',
      filename: 'raw_workday.pdf',
      docOwner: 'user',
      docCategory: 'payslip',
      taxYear: 2026,
      suggestedFilename: 'Workday Payslip - 2026-02-28.pdf',
    });
    const dSpouse = await addDoc({
      fullPath: '/Taxes/2026/uploads/cec.pdf',
      filename: 'cec.pdf',
      docOwner: 'spouse',
      docCategory: 'payslip',
      taxYear: 2026,
      suggestedFilename: 'Cal Employee Connect - 2026-01.pdf',
    });
    const dUnmatched = await addDoc({
      fullPath: '/Taxes/2026/uploads/mystery.pdf',
      filename: 'mystery.pdf',
      parseStatus: 'unmatched',
      docOwner: null,
      docCategory: 'unclassified',
      taxYear: null,
    });
    const dLowConf = await addDoc({
      fullPath: '/Taxes/2025/uploads/low.pdf',
      filename: 'low.pdf',
      parseStatus: 'needs_confirmation',
      docOwner: 'joint',
      docCategory: 'bank_statement',
      taxYear: 2025,
      confidence: 0.6,
    });
    const dNoop = await addDoc({
      fullPath: '/Taxes/2025/Joint/W-2/W-2 - Joint (2025).pdf',
      filename: 'W-2 - Joint (2025).pdf',
      docOwner: 'joint',
      docCategory: 'w2',
      taxYear: 2025,
      suggestedFilename: 'W-2 - Joint (2025).pdf',
    });

    const plan = await filer.previewMoves();
    assert.deepEqual(nc.moveCalls, []);
    const byId = new Map(plan.map((row) => [row.document_id, row]));

    assert.equal(byId.get(dWorkday.id)!.action, 'move');
    assert.equal(
      byId.get(dWorkday.id)!.target_relative_path,
      '2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf',
    );
    assert.equal(byId.get(dSpouse.id)!.action, 'move');
    assert.equal(
      byId.get(dSpouse.id)!.target_relative_path,
      '2026/Spouse/Payslips/Cal Employee Connect - 2026-01.pdf',
    );
    assert.equal(byId.get(dUnmatched.id)!.action, 'needs_review');
    assert.equal(
      byId.get(dUnmatched.id)!.target_relative_path,
      'Unassigned/Needs Review/mystery.pdf',
    );
    assert.equal(byId.get(dLowConf.id)!.action, 'needs_review');
    assert.equal(byId.get(dLowConf.id)!.target_relative_path, '2025/Needs Review/low.pdf');
    assert.equal(byId.get(dNoop.id)!.action, 'noop');
  });

  it('apply_moves handles collisions retries 412 and undoes move', async () => {
    const d1 = await addDoc({
      fullPath: '/Taxes/2026/uploads/a.pdf',
      filename: 'a.pdf',
      docOwner: 'user',
      docCategory: 'payslip',
      taxYear: 2026,
      suggestedFilename: 'Workday Payslip - 2026-02-28.pdf',
    });
    const d2 = await addDoc({
      fullPath: '/Taxes/2026/uploads/b.pdf',
      filename: 'b.pdf',
      docOwner: 'user',
      docCategory: 'payslip',
      taxYear: 2026,
      suggestedFilename: 'Workday Payslip - 2026-02-28.pdf',
    });
    nc.conflictPaths.add('/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28 (2).pdf');

    const res = await filer.applyMoves([d1.id, d2.id], { initiatedBy: 'admin' });
    assert.equal(res.moved_count, 2);
    assert.equal(res.error_count, 0);

    const d1After = await db.getDocument(d1.id);
    const d2After = await db.getDocument(d2.id);
    assert.ok(d1After !== null && d2After !== null);
    assert.equal(
      d1After.nextcloud_path,
      '/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf',
    );
    assert.equal(
      d2After.nextcloud_path,
      '/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28 (3).pdf',
    );

    const logs = await db.listMoveLogs();
    assert.equal(logs.length, 2);
    const moveD1 = logs.find((m) => m.document_id === d1.id)!;
    assert.equal(moveD1.status, 'moved');
    assert.equal(moveD1.initiated_by, 'admin');

    const undoRes = await filer.undoMove(moveD1.id, { initiatedBy: 'admin' });
    assert.equal(undoRes.restored_path, '/Taxes/2026/uploads/a.pdf');
    const d1Undone = await db.getDocument(d1.id);
    assert.ok(d1Undone !== null);
    assert.equal(d1Undone.nextcloud_path, '/Taxes/2026/uploads/a.pdf');
    assert.equal((await db.getMoveLog(moveD1.id))!.status, 'undone');

    await assert.rejects(() => filer.undoMove(moveD1.id, { initiatedBy: 'admin' }));

    nc.addEntry('/Taxes/2026/uploads/b.pdf', makeTextPdfBytes('occupant'));
    const moveD2 = logs.find((m) => m.document_id === d2.id)!;
    const undoD2 = await filer.undoMove(moveD2.id, { initiatedBy: 'admin' });
    assert.equal(undoD2.restored_path, '/Taxes/2026/uploads/b (2).pdf');
  });

  it('auto_file disabled leaves files in place and 401k maps to brokerage', async () => {
    const d401k = await addDoc({
      fullPath: '/Taxes/2026/uploads/401k.pdf',
      filename: '401k.pdf',
      docOwner: 'user',
      docCategory: 'retirement_401k',
      taxYear: 2026,
      suggestedFilename: 'Fidelity 401k - 2026 Q1 Statement.pdf',
    });
    const [rel, action] = filer.buildTargetRelativeSubpath(d401k);
    assert.equal(action, 'move');
    assert.equal(rel, '2026/Primary/Brokerage/Fidelity 401k - 2026 Q1 Statement.pdf');
    await assert.rejects(() => filer.undoMove(99999, { initiatedBy: 'admin' }), /not found/i);
  });
});

describe('SyncServiceAutoParseHookTests', () => {
  let tmpDir: string;
  let cache: SafePdfCache;
  let db: FakeDatabase;
  let nc: Phase2FakeNextcloudClient;
  let parseSvc: ParseService;
  let autoFiler: AutoFiler;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w2fu-autofiler-hook-'));
    cache = new SafePdfCache(tmpDir);
    db = new FakeDatabase();
    nc = new Phase2FakeNextcloudClient('/Taxes');
    parseSvc = new ParseService(db, new ParserRegistry(), null, new AccountRegistry(db));
    autoFiler = new AutoFiler(db, nc);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('sync and upload auto parse reconcile and auto file non fatally', async () => {
    const svc = new SyncService(db, nc, cache, {
      parseService: parseSvc,
      autoFiler,
      autoFileOnSync: true,
    });

    const w2Pdf = makeMultilinePdfBytes([
      'Form W-2 Wage and Tax Statement 2025',
      "Employer's name: Acme Corp",
      'Alice Example',
      '1 Wages, tips, other comp $150,000.00',
      '2 Federal income tax withheld $30,000.00',
    ]);
    nc.addEntry('/Taxes/2025/raw_w2.pdf', w2Pdf, { etag: '"w2-1"' });

    const syncRes = await svc.syncFromNextcloud('manual');
    assert.equal(syncRes.status, 'success');
    assert.equal(syncRes.added, 1);

    const docs = await db.listDocuments();
    assert.equal(docs.length, 1);
    const doc = docs[0]!;
    assert.equal(doc.status, 'active');
    assert.equal(doc.parse_status, 'parsed');
    assert.equal(doc.doc_category, 'w2');
    assert.equal(doc.nextcloud_path, '/Taxes/2025/Primary/W-2/W-2 - Acme Corp (2025).pdf');
    assert.ok((await db.listLineItems({ taxYear: 2025 })).length >= 1);

    const retPdf = makeTextPdfBytes(
      'Form 1040 U.S. Individual Income Tax Return 2024 ' +
        'Married filing jointly 11 Adjusted gross income $250,000.00 24 Total tax $40,000.00',
    );
    const uploaded = await svc.uploadFromUi('return.pdf', retPdf, 2024);
    assert.equal(uploaded.duplicate, false);
    assert.equal(uploaded.doc_category, 'tax_return');
    assert.equal(
      uploaded.nextcloud_path,
      '/Taxes/2024/Joint/Tax Returns/Tax Return - 2024 (1040).pdf',
    );

    const failingParse: ParseServicePort = {
      async parseDocument() {
        throw new Error('boom');
      },
      async parseAllDocuments() {
        throw new Error('boom');
      },
      async reconcileYear() {
        return { statusUpdates: new Map(), warnings: [], metrics: {} };
      },
      async detectDuplicateDocuments() {
        return { groups: [], total_groups: 0, total_duplicate_documents: 0 };
      },
    };
    const svcErr = new SyncService(db, nc, cache, {
      parseService: failingParse,
    });
    nc.addEntry('/Taxes/2026/other.pdf', makeTextPdfBytes('Other doc'), { etag: '"o1"' });
    const resErr = await svcErr.syncFromNextcloud('manual');
    assert.equal(resErr.status, 'success');
    assert.equal(resErr.added, 1);
  });
});
