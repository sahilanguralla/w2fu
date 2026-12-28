import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AutoFilerPort,
  NextcloudClientPort,
  ParseServicePort,
  PdfInspectionResult,
  RemotePdfEntry,
  SafePdfCachePort,
  SyncServicePort,
  DocumentRecord,
  DocumentSource,
  DocumentUploadResponse,
  ExtractionStatus,
  SyncRunResult,
} from '@w2fu/shared';
import type { DatabasePort } from './types/db.js';
import { normalizeNextcloudPath } from './config.js';
import { NextcloudConflictError, NextcloudError, sanitizeErrorText } from './nextcloud-client.js';
import { PdfValidationError, inspectPdfBytes, validatePdfBytes } from './pdf-inspector.js';

const SAFE_STEM_RE = /[^A-Za-z0-9._-]+/g;
const COMPLETED_EXTRACTION_STATUSES = new Set<ExtractionStatus>([
  'extracted',
  'scanned_no_text',
  'encrypted_pdf',
]);

function sanitizeUploadFilename(rawBase: string, sha256: string): string {
  const parsed = path.posix.parse(rawBase);
  const stem = parsed.name;
  let safeStem = stem.replace(SAFE_STEM_RE, '_').replace(/^[._-]+|[._-]+$/g, '');
  if (!safeStem) {
    safeStem = `upload_${sha256.slice(0, 12)}`;
  }
  return `${safeStem.slice(0, 120)}.pdf`;
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }
  return String(err);
}

/** Orchestrates Nextcloud WebDAV sync, UI PDF uploads, and PDF re-extraction. */
export class SyncService implements SyncServicePort {
  readonly db: DatabasePort;

  readonly nextcloudClient: NextcloudClientPort;

  readonly pdfCache: SafePdfCachePort;

  readonly parseService: ParseServicePort | null;

  readonly autoFiler: AutoFilerPort | null;

  readonly autoFileOnSync: boolean;

  private readonly appPassword: string;

  private readonly inspectPdfFn: typeof inspectPdfBytes;

  private readonly validatePdfFn: typeof validatePdfBytes;

  private syncLock: Promise<void> = Promise.resolve();

  constructor(
    db: DatabasePort,
    nextcloudClient: NextcloudClientPort,
    pdfCache: SafePdfCachePort,
    opts?: {
      nextcloudAppPasswordForRedaction?: string;
      parseService?: ParseServicePort | null;
      autoFiler?: AutoFilerPort | null;
      autoFileOnSync?: boolean;
      inspectPdfFn?: typeof inspectPdfBytes;
      validatePdfFn?: typeof validatePdfBytes;
    },
  ) {
    this.db = db;
    this.nextcloudClient = nextcloudClient;
    this.pdfCache = pdfCache;
    this.appPassword = opts?.nextcloudAppPasswordForRedaction ?? '';
    this.parseService = opts?.parseService ?? null;
    this.autoFiler = opts?.autoFiler ?? null;
    this.autoFileOnSync = Boolean(opts?.autoFileOnSync ?? false);
    this.inspectPdfFn = opts?.inspectPdfFn ?? inspectPdfBytes;
    this.validatePdfFn = opts?.validatePdfFn ?? validatePdfBytes;
  }

  private withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.syncLock;
    let release!: () => void;
    this.syncLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(() => fn()).finally(() => release());
  }

  sanitize(message: string): string {
    const username =
      typeof this.nextcloudClient.username === 'string' ? this.nextcloudClient.username : '';
    return sanitizeErrorText(message, {
      appPassword: this.appPassword,
      username,
    });
  }

  private buildRemoteFullPath(relativeSubpath: string): string {
    const rawTaxPath = this.nextcloudClient.taxPath;
    const taxPath = normalizeNextcloudPath(
      typeof rawTaxPath === 'string' && rawTaxPath.trim() ? rawTaxPath : '/',
    );
    if (taxPath === '/') {
      return `/${relativeSubpath}`;
    }
    return `${taxPath}/${relativeSubpath}`;
  }

  private async cacheFileExists(cacheFilename: string | null | undefined): Promise<boolean> {
    if (!cacheFilename) return false;
    try {
      const resolved = this.pdfCache.resolvePath(cacheFilename);
      const st = await fs.stat(resolved);
      return st.isFile();
    } catch {
      return false;
    }
  }

  private async resolveCacheFilename(
    existingDoc: DocumentRecord | null,
    data: Buffer,
  ): Promise<string> {
    if (existingDoc !== null && (await this.cacheFileExists(existingDoc.cache_filename))) {
      return existingDoc.cache_filename;
    }
    return this.pdfCache.store(data);
  }

  private async saveInspection(
    docId: string,
    inspection: PdfInspectionResult,
  ): Promise<string | null> {
    const errMsg = inspection.errorMessage ? this.sanitize(inspection.errorMessage) : null;
    await this.db.saveExtraction(
      docId,
      inspection.pages,
      inspection.extractionStatus,
      inspection.pageCount,
      inspection.textCharCount,
      errMsg,
    );
    return errMsg;
  }

  private async upsertAndSaveInspection(opts: {
    sha256: string;
    nextcloudPath: string;
    nextcloudEtag: string;
    originalFilename: string;
    cacheFilename: string;
    taxYear: number | null;
    folderPath: string;
    source: DocumentSource;
    inspection: PdfInspectionResult;
  }): Promise<DocumentRecord> {
    const doc = await this.db.upsertDocument({
      sha256: opts.sha256,
      nextcloud_path: opts.nextcloudPath,
      nextcloud_etag: opts.nextcloudEtag,
      original_filename: opts.originalFilename,
      cache_filename: opts.cacheFilename,
      size_bytes: opts.inspection.sizeBytes,
      tax_year: opts.taxYear,
      folder_path: opts.folderPath,
      source: opts.source,
      status: 'active',
      extraction_status: 'pending',
      page_count: 0,
      text_char_count: 0,
      extraction_error: null,
      last_synced_at: new Date(),
    });
    await this.saveInspection(doc.id, opts.inspection);
    return (await this.db.getDocument(doc.id)) ?? doc;
  }

  private async autoParseDocument(
    docId: string,
    fallbackTaxYear: number | null,
  ): Promise<[boolean, number | null]> {
    if (this.parseService === null) {
      return [false, fallbackTaxYear];
    }
    try {
      const res = await this.parseService.parseDocument(docId, { reconcileYear: false });
      const resolvedYear =
        res.parse_result_summary?.tax_year !== null &&
        res.parse_result_summary?.tax_year !== undefined
          ? res.parse_result_summary.tax_year
          : fallbackTaxYear;
      return [true, resolvedYear];
    } catch (err) {
      console.warn(
        `Non-fatal auto-parse failed for document ${docId}: ${this.sanitize(formatError(err))}`,
      );
      return [false, fallbackTaxYear];
    }
  }

  private async processRemoteEntry(
    entry: RemotePdfEntry,
    stats: {
      discovered: number;
      added: number;
      updated: number;
      unchanged: number;
      deduplicated: number;
      archived: number;
      errors: number;
    },
    opts?: {
      parsedDocIds?: string[];
      affectedYears?: Set<number>;
    },
  ): Promise<void> {
    const existingByPath = await this.db.getDocumentByNextcloudPath(entry.fullPath);
    if (
      existingByPath !== null &&
      (existingByPath.status === 'active' ||
        existingByPath.status === 'archived_duplicate' ||
        existingByPath.status === 'archived_user') &&
      Boolean(entry.etag) &&
      existingByPath.nextcloud_etag === entry.etag
    ) {
      stats.unchanged += 1;
      return;
    }

    const rawBytes = await this.nextcloudClient.downloadPdf(entry.fullPath);
    const sha256 = await this.validatePdfFn(rawBytes, entry.filename);

    const existingBySha = await this.db.getDocumentBySha256(sha256);
    const cacheFilename = await this.resolveCacheFilename(existingBySha, rawBytes);

    if (
      existingBySha !== null &&
      (existingBySha.status === 'archived_duplicate' || existingBySha.status === 'archived_user')
    ) {
      await this.db.upsertDocument({
        sha256,
        nextcloud_path: entry.fullPath,
        nextcloud_etag: entry.etag,
        original_filename: entry.filename,
        cache_filename: cacheFilename,
        size_bytes: rawBytes.length,
        tax_year: entry.taxYear,
        folder_path: entry.folderPath,
        source: existingBySha.source ?? 'nextcloud',
        status: existingBySha.status,
        extraction_status: existingBySha.extraction_status ?? 'pending',
        page_count: existingBySha.page_count ?? 0,
        text_char_count: existingBySha.text_char_count ?? 0,
        extraction_error: existingBySha.extraction_error,
        last_synced_at: new Date(),
      });
      stats.deduplicated += 1;
      return;
    }

    if (existingBySha !== null) {
      const needsExtraction = !COMPLETED_EXTRACTION_STATUSES.has(existingBySha.extraction_status);
      const inspection = needsExtraction ? await this.inspectPdfFn(rawBytes, entry.filename) : null;

      const doc = await this.db.upsertDocument({
        sha256,
        nextcloud_path: entry.fullPath,
        nextcloud_etag: entry.etag,
        original_filename: entry.filename,
        cache_filename: cacheFilename,
        size_bytes: rawBytes.length,
        tax_year: entry.taxYear,
        folder_path: entry.folderPath,
        source: existingBySha.source ?? 'nextcloud',
        status: 'active',
        extraction_status:
          inspection !== null ? 'pending' : (existingBySha.extraction_status ?? 'pending'),
        page_count: inspection !== null ? 0 : (existingBySha.page_count ?? 0),
        text_char_count: inspection !== null ? 0 : (existingBySha.text_char_count ?? 0),
        extraction_error: inspection !== null ? null : existingBySha.extraction_error,
        last_synced_at: new Date(),
      });

      if (inspection !== null) {
        await this.saveInspection(doc.id, inspection);
        if (inspection.extractionStatus === 'error') {
          stats.errors += 1;
        }
      }

      if (this.parseService !== null && (inspection !== null || doc.parse_status === 'pending')) {
        const [parsedOk, resolvedYr] = await this.autoParseDocument(doc.id, doc.tax_year);
        if (parsedOk) {
          opts?.parsedDocIds?.push(doc.id);
          if (resolvedYr !== null) {
            opts?.affectedYears?.add(resolvedYr);
          }
        }
      }
      stats.deduplicated += 1;
      stats.updated += 1;
      return;
    }

    const inspection = await this.inspectPdfFn(rawBytes, entry.filename);
    const doc = await this.upsertAndSaveInspection({
      sha256,
      nextcloudPath: entry.fullPath,
      nextcloudEtag: entry.etag,
      originalFilename: entry.filename,
      cacheFilename,
      taxYear: entry.taxYear,
      folderPath: entry.folderPath,
      source: 'nextcloud',
      inspection,
    });
    if (inspection.extractionStatus === 'error') {
      stats.errors += 1;
    }
    if (this.parseService !== null) {
      const [parsedOk, resolvedYr] = await this.autoParseDocument(doc.id, doc.tax_year);
      if (parsedOk) {
        opts?.parsedDocIds?.push(doc.id);
        if (resolvedYr !== null) {
          opts?.affectedYears?.add(resolvedYr);
        }
      }
    }
    if (existingByPath !== null) {
      stats.updated += 1;
    } else {
      stats.added += 1;
    }
  }

  async syncFromNextcloud(trigger = 'manual'): Promise<SyncRunResult> {
    return this.withSyncLock(async () => {
      const runId = await this.db.createSyncRun(trigger);
      const stats = {
        discovered: 0,
        added: 0,
        updated: 0,
        unchanged: 0,
        deduplicated: 0,
        archived: 0,
        errors: 0,
      };

      let entries: RemotePdfEntry[];
      try {
        entries = await this.nextcloudClient.listPdfs();
      } catch (err) {
        const sanitizedError = this.sanitize(formatError(err));
        await this.db.finishSyncRun(runId, 'error', stats, sanitizedError);
        return {
          run_id: runId,
          status: 'error',
          error: sanitizedError,
          ...stats,
        };
      }

      stats.discovered = entries.length;
      const presentPaths = new Set(entries.map((entry) => entry.fullPath));
      const parsedDocIds: string[] = [];
      const affectedYears = new Set<number>();

      for (const entry of entries) {
        try {
          await this.processRemoteEntry(entry, stats, { parsedDocIds, affectedYears });
        } catch (err) {
          stats.errors += 1;
          console.warn(
            `Failed syncing Nextcloud PDF ${entry.fullPath}: ${this.sanitize(formatError(err))}`,
          );
        }
      }

      stats.archived = await this.db.markMissingDocuments(presentPaths);

      if (this.parseService !== null) {
        for (const yr of Array.from(affectedYears).sort((a, b) => a - b)) {
          try {
            await this.parseService.reconcileYear(yr);
          } catch (err) {
            console.warn(
              `Non-fatal reconciliation failed for tax year ${yr}: ${this.sanitize(formatError(err))}`,
            );
          }
        }
      }

      if (this.autoFiler !== null && this.autoFileOnSync && parsedDocIds.length > 0) {
        try {
          await this.autoFiler.applyMoves(parsedDocIds, { initiatedBy: 'sync' });
        } catch (err) {
          console.warn(
            `Non-fatal auto-file failed during sync: ${this.sanitize(formatError(err))}`,
          );
        }
      }

      await this.db.finishSyncRun(runId, 'success', stats);
      return {
        run_id: runId,
        status: 'success',
        ...stats,
      };
    });
  }

  async uploadFromUi(
    filename: string,
    data: Buffer | Uint8Array,
    taxYear: number,
  ): Promise<DocumentUploadResponse> {
    if (
      typeof taxYear !== 'number' ||
      !Number.isInteger(taxYear) ||
      taxYear < 2000 ||
      taxYear > 2099
    ) {
      throw new Error('tax_year must be an integer between 2000 and 2099');
    }

    const rawBytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const rawBase =
      typeof filename === 'string'
        ? (filename.replace(/\\/g, '/').split('/').pop() ?? '').trim()
        : '';

    const sha256 = await this.validatePdfFn(rawBytes, rawBase);
    const safeFilename = sanitizeUploadFilename(rawBase, sha256);

    const existing = await this.db.getDocumentBySha256(sha256);
    if (existing !== null && existing.status === 'active') {
      return { ...existing, duplicate: true };
    }

    const inspection = await this.inspectPdfFn(rawBytes, safeFilename);
    if (inspection.extractionStatus === 'error') {
      throw new PdfValidationError('Invalid or corrupt PDF structure');
    }

    const stem = safeFilename.toLowerCase().endsWith('.pdf')
      ? safeFilename.slice(0, -4)
      : safeFilename;
    let relativeSubpath = `${taxYear}/uploads/${safeFilename}`;
    const candidateFullPath = this.buildRemoteFullPath(relativeSubpath);
    const occupying = await this.db.getDocumentByNextcloudPath(candidateFullPath);
    if (occupying !== null && occupying.status === 'active' && occupying.sha256 !== sha256) {
      relativeSubpath = `${taxYear}/uploads/${stem}_${sha256.slice(0, 8)}.pdf`;
    }

    let remoteEntry: RemotePdfEntry;
    try {
      remoteEntry = await this.nextcloudClient.uploadPdf(relativeSubpath, rawBytes, {
        ifNoneMatch: true,
      });
    } catch (exc) {
      if (exc instanceof NextcloudConflictError) {
        const disambiguatedSubpath = `${taxYear}/uploads/${stem}_${sha256.slice(0, 8)}.pdf`;
        if (disambiguatedSubpath === relativeSubpath) {
          throw new NextcloudConflictError(this.sanitize(exc.message));
        }
        try {
          remoteEntry = await this.nextcloudClient.uploadPdf(disambiguatedSubpath, rawBytes, {
            ifNoneMatch: true,
          });
        } catch (exc2) {
          if (exc2 instanceof NextcloudConflictError) {
            throw new NextcloudConflictError(this.sanitize(exc2.message));
          }
          if (exc2 instanceof NextcloudError) {
            throw new NextcloudError(this.sanitize(exc2.message));
          }
          throw exc2;
        }
      } else if (exc instanceof NextcloudError) {
        throw new NextcloudError(this.sanitize(exc.message));
      } else {
        throw exc;
      }
    }

    const cacheFilename = await this.resolveCacheFilename(existing, rawBytes);
    let doc = await this.upsertAndSaveInspection({
      sha256,
      nextcloudPath: remoteEntry.fullPath,
      nextcloudEtag: remoteEntry.etag,
      originalFilename: remoteEntry.filename,
      cacheFilename,
      taxYear,
      folderPath: remoteEntry.folderPath,
      source: 'ui_upload',
      inspection,
    });

    let semanticDuplicateOf: string | null = null;
    if (this.parseService !== null) {
      const [parsedOk, resolvedYr] = await this.autoParseDocument(doc.id, doc.tax_year ?? taxYear);
      if (parsedOk && resolvedYr !== null) {
        try {
          await this.parseService.reconcileYear(resolvedYr);
        } catch (err) {
          console.warn(
            `Non-fatal reconciliation failed after upload for tax year ${resolvedYr}: ${this.sanitize(formatError(err))}`,
          );
        }
      }
      doc = (await this.db.getDocument(doc.id)) ?? doc;
      if (parsedOk) {
        try {
          const dupReport = await this.parseService.detectDuplicateDocuments({
            taxYear: doc.tax_year ?? taxYear,
          });
          const currentDocId = doc.id;
          for (const group of dupReport.groups) {
            const members = [group.canonical, ...group.duplicates];
            if (members.some((m) => m.id === currentDocId)) {
              const other =
                group.canonical.id !== currentDocId
                  ? group.canonical
                  : (group.duplicates.find((d) => d.id !== currentDocId) ?? null);
              if (other) {
                semanticDuplicateOf = other.id;
              }
              break;
            }
          }
        } catch (err) {
          console.warn(
            `Non-fatal duplicate detection failed after upload for document ${doc.id}: ${this.sanitize(formatError(err))}`,
          );
        }
      }
    }

    if (this.autoFiler !== null && this.autoFileOnSync) {
      try {
        await this.autoFiler.applyMoves([doc.id], { initiatedBy: 'upload' });
        doc = (await this.db.getDocument(doc.id)) ?? doc;
      } catch (err) {
        console.warn(`Non-fatal auto-file failed after upload: ${this.sanitize(formatError(err))}`);
      }
    }

    return { ...doc, duplicate: false, semantic_duplicate_of: semanticDuplicateOf };
  }

  async reextractDocument(docId: string): Promise<DocumentRecord> {
    const doc = await this.db.getDocument(docId);
    if (doc === null) {
      throw new Error(`Document not found: ${docId}`);
    }
    const rawBytes = await this.pdfCache.read(doc.cache_filename);
    const inspection = await this.inspectPdfFn(rawBytes, doc.original_filename);
    await this.saveInspection(doc.id, inspection);
    const updated = await this.db.getDocument(doc.id);
    if (!updated) {
      throw new Error(`Document not found after reextract: ${docId}`);
    }
    return updated;
  }

  async runBackgroundLoop(intervalSeconds: number, signal: AbortSignal): Promise<void> {
    if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0) {
      throw new Error('interval_seconds must be a positive integer');
    }

    while (!signal.aborted) {
      try {
        await this.syncFromNextcloud('scheduled');
      } catch (err) {
        if (signal.aborted) break;
        console.warn(`Background Nextcloud sync error: ${this.sanitize(formatError(err))}`);
      }

      if (signal.aborted) break;

      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, intervalSeconds * 1000);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}
