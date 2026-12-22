import Busboy from 'busboy';
import type { Request } from 'express';
import { Router } from 'express';
import type {
  DocumentStatus,
  DuplicateResolveAction,
  ResolveDuplicatesResponse,
} from '../../shared/types.js';
import { NextcloudConflictError, NextcloudError } from '../nextcloud-client.js';
import { MAX_PDF_BYTES, PdfValidationError } from '../pdf-inspector.js';
import { maskPii, maskPiiInTables } from '../security.js';
import {
  type AppContext,
  isInt,
  MAX_MULTIPART_FIELD_BYTES,
  MAX_MULTIPART_PARTS,
  parseUuid,
  readJsonBody,
  sanitizeDownloadFilename,
  sendJson,
  wrapAsync,
} from './context.js';

const ALLOWED_DOC_STATUSES = new Set<string>([
  'active',
  'archived_missing_in_nextcloud',
  'archived_duplicate',
]);

interface MultipartUploadResult {
  filename: string;
  fileBytes: Buffer;
  rawTaxYear: string;
}

class MultipartHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function parseMultipartUpload(req: Request): Promise<MultipartUploadResult> {
  return new Promise((resolve, reject) => {
    let bb: Busboy.Busboy;
    try {
      bb = Busboy({
        headers: req.headers,
        limits: {
          parts: MAX_MULTIPART_PARTS,
          fieldSize: MAX_MULTIPART_FIELD_BYTES * 16,
          fileSize: MAX_PDF_BYTES,
          files: 2,
        },
      });
    } catch {
      reject(new MultipartHttpError(400, 'Malformed multipart upload'));
      return;
    }

    let fileBytes: Buffer | null = null;
    let filename = '';
    let rawTaxYear: string | null = null;
    let partsSeen = 0;
    let rejected = false;

    const fail = (statusCode: number, msg: string) => {
      if (rejected) return;
      rejected = true;
      req.unpipe(bb);
      reject(new MultipartHttpError(statusCode, msg));
    };

    bb.on('field', (name, val, info) => {
      if (rejected) return;
      partsSeen += 1;
      if (partsSeen > MAX_MULTIPART_PARTS) {
        fail(400, 'Too many multipart fields');
        return;
      }
      if (name === 'tax_year') {
        if (info.valueTruncated || Buffer.byteLength(val, 'utf8') > MAX_MULTIPART_FIELD_BYTES) {
          fail(400, 'tax_year field too large');
          return;
        }
        rawTaxYear = val;
      } else if (info.valueTruncated) {
        fail(400, 'Unexpected form field too large');
      }
    });

    bb.on('file', (name, stream, info) => {
      if (rejected) {
        stream.resume();
        return;
      }
      partsSeen += 1;
      if (partsSeen > MAX_MULTIPART_PARTS) {
        stream.resume();
        fail(400, 'Too many multipart fields');
        return;
      }

      if (name !== 'file') {
        let len = 0;
        stream.on('data', (chunk: Buffer) => {
          len += chunk.length;
          if (len > MAX_MULTIPART_FIELD_BYTES * 16) {
            stream.resume();
            fail(400, 'Unexpected form field too large');
          }
        });
        return;
      }

      if (fileBytes !== null) {
        stream.resume();
        fail(400, 'Multiple file parts are not allowed');
        return;
      }

      filename = info.filename || '';
      const chunks: Buffer[] = [];
      let total = 0;

      stream.on('data', (chunk: Buffer) => {
        if (rejected) return;
        total += chunk.length;
        if (total > MAX_PDF_BYTES) {
          stream.resume();
          fail(413, `PDF exceeds maximum allowed size of ${MAX_PDF_BYTES} bytes`);
          return;
        }
        chunks.push(chunk);
      });

      stream.on('limit', () => {
        stream.resume();
        fail(413, `PDF exceeds maximum allowed size of ${MAX_PDF_BYTES} bytes`);
      });

      stream.on('end', () => {
        if (rejected) return;
        if (stream.truncated) {
          fail(413, `PDF exceeds maximum allowed size of ${MAX_PDF_BYTES} bytes`);
          return;
        }
        fileBytes = Buffer.concat(chunks);
      });
    });

    bb.on('partsLimit', () => fail(400, 'Too many multipart fields'));
    bb.on('filesLimit', () => fail(400, 'Multiple file parts are not allowed'));
    bb.on('fieldsLimit', () => fail(400, 'Too many multipart fields'));
    bb.on('error', () => fail(400, 'Malformed multipart upload'));

    bb.on('finish', () => {
      if (rejected) return;
      if (fileBytes === null || !filename || !filename.trim()) {
        fail(400, 'Missing PDF file upload');
        return;
      }
      if (rawTaxYear === null || !rawTaxYear.trim()) {
        fail(400, 'tax_year is required');
        return;
      }
      resolve({ filename, fileBytes, rawTaxYear });
    });

    req.pipe(bb);
  });
}

export function createDocumentsRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    '/api/config/nextcloud',
    wrapAsync(async (req, res) => {
      const payload: Record<string, unknown> = {
        nextcloud_url: ctx.config.nextcloudUrl,
        nextcloud_tax_path: ctx.config.nextcloudTaxPath,
        sync_interval_seconds: ctx.config.nextcloudSyncIntervalSeconds,
        llm_fallback_enabled: ctx.config.llmFallbackEnabled,
        llm_fallback_model: ctx.config.llmFallbackModel,
        latest_sync_run: await ctx.db.getLatestSyncRun(),
      };
      if (req.query.check === '1') {
        payload.connection = await ctx.nextcloudClient.testConnection();
      }
      sendJson(res, payload);
    }),
  );

  router.post(
    '/api/sync',
    wrapAsync(async (_req, res) => {
      const result = await ctx.syncService.syncFromNextcloud('manual');
      const status = result.status === 'error' ? 502 : 200;
      sendJson(res, result, status);
    }),
  );

  router.post(
    '/api/documents/upload',
    wrapAsync(async (req, res) => {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.startsWith('multipart/')) {
        sendJson(res, { error: 'Expected multipart/form-data request' }, 400);
        return;
      }

      let upload: MultipartUploadResult;
      try {
        upload = await parseMultipartUpload(req);
      } catch (err) {
        if (err instanceof MultipartHttpError) {
          sendJson(res, { error: err.message }, err.statusCode);
          return;
        }
        sendJson(res, { error: 'Malformed multipart upload' }, 400);
        return;
      }

      const trimmedYear = upload.rawTaxYear.trim();
      if (!/^-?\d+$/.test(trimmedYear)) {
        sendJson(res, { error: 'tax_year must be a valid integer' }, 400);
        return;
      }
      const taxYear = Number(trimmedYear);
      if (taxYear < 2000 || taxYear > 2099) {
        sendJson(res, { error: 'tax_year must be between 2000 and 2099' }, 400);
        return;
      }

      try {
        const doc = await ctx.syncService.uploadFromUi(upload.filename, upload.fileBytes, taxYear);
        sendJson(res, doc, 200);
      } catch (err) {
        if (err instanceof PdfValidationError) {
          const status = err.message.toLowerCase().includes('exceeds maximum') ? 413 : 400;
          sendJson(res, { error: err.message }, status);
          return;
        }
        if (err instanceof NextcloudConflictError) {
          sendJson(res, { error: err.message }, 409);
          return;
        }
        if (err instanceof NextcloudError) {
          sendJson(res, { error: err.message }, 502);
          return;
        }
        if (err instanceof Error && err.name === 'RangeError') {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        if (err instanceof Error && /tax_year|PDF|Invalid/i.test(err.message)) {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        throw err;
      }
    }),
  );

  router.get(
    '/api/documents',
    wrapAsync(async (req, res) => {
      const rawYear = typeof req.query.tax_year === 'string' ? req.query.tax_year.trim() : '';
      let taxYear: number | null = null;
      if (rawYear) {
        if (!/^-?\d+$/.test(rawYear)) {
          sendJson(res, { error: 'Invalid tax_year parameter' }, 400);
          return;
        }
        taxYear = Number(rawYear);
        if (taxYear < 2000 || taxYear > 2099) {
          sendJson(res, { error: 'tax_year must be between 2000 and 2099' }, 400);
          return;
        }
      }

      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      let statusFilter: DocumentStatus | null = null;
      if (rawStatus) {
        if (!ALLOWED_DOC_STATUSES.has(rawStatus)) {
          sendJson(res, { error: 'Invalid status parameter' }, 400);
          return;
        }
        statusFilter = rawStatus as DocumentStatus;
      }

      const rawArchived =
        typeof req.query.include_archived === 'string'
          ? req.query.include_archived.trim().toLowerCase()
          : '';
      let includeArchived = false;
      if (rawArchived) {
        if (rawArchived === '1' || rawArchived === 'true' || rawArchived === 'yes') {
          includeArchived = true;
        } else if (rawArchived === '0' || rawArchived === 'false' || rawArchived === 'no') {
          includeArchived = false;
        } else {
          sendJson(res, { error: 'Invalid include_archived parameter' }, 400);
          return;
        }
      }

      const docs = await ctx.db.listDocuments({
        taxYear,
        status: statusFilter,
        includeArchived,
      });
      sendJson(res, { documents: docs });
    }),
  );

  router.post(
    '/api/documents/parse-all',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res, { allowEmpty: true });
      if (payload === null) return;

      const rawYear = payload.tax_year;
      let taxYear: number | null = null;
      if (rawYear !== undefined && rawYear !== null) {
        if (!isInt(rawYear) || rawYear < 2000 || rawYear > 2099) {
          sendJson(res, { error: 'tax_year must be between 2000 and 2099' }, 400);
          return;
        }
        taxYear = rawYear;
      }

      const result = await ctx.parseService.parseAllDocuments({
        taxYear,
        force: Boolean(payload.force ?? false),
        useLlm: Boolean(payload.use_llm ?? false),
      });
      sendJson(res, result);
    }),
  );

  router.get(
    '/api/documents/duplicates',
    wrapAsync(async (req, res) => {
      const rawYear = typeof req.query.tax_year === 'string' ? req.query.tax_year.trim() : '';
      let taxYear: number | null = null;
      if (rawYear) {
        if (!/^-?\d+$/.test(rawYear)) {
          sendJson(res, { error: 'Invalid tax_year parameter' }, 400);
          return;
        }
        taxYear = Number(rawYear);
        if (taxYear < 2000 || taxYear > 2099) {
          sendJson(res, { error: 'tax_year must be between 2000 and 2099' }, 400);
          return;
        }
      }

      const report = await ctx.parseService.detectDuplicateDocuments({ taxYear });
      sendJson(res, report);
    }),
  );

  router.post(
    '/api/documents/duplicates/resolve',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const canonicalDocumentId =
        typeof payload.canonical_document_id === 'string'
          ? parseUuid(payload.canonical_document_id)
          : null;
      if (!canonicalDocumentId) {
        sendJson(res, { error: 'Invalid canonical_document_id' }, 400);
        return;
      }

      if (
        !Array.isArray(payload.duplicate_document_ids) ||
        payload.duplicate_document_ids.length === 0
      ) {
        sendJson(res, { error: 'duplicate_document_ids must be a non-empty array of UUIDs' }, 400);
        return;
      }

      const duplicateDocumentIds: string[] = [];
      const seenDupIds = new Set<string>();
      for (const rawId of payload.duplicate_document_ids) {
        const parsed = typeof rawId === 'string' ? parseUuid(rawId) : null;
        if (!parsed) {
          sendJson(res, { error: 'duplicate_document_ids contains an invalid UUID' }, 400);
          return;
        }
        if (parsed === canonicalDocumentId) {
          sendJson(
            res,
            { error: 'duplicate_document_ids cannot include canonical_document_id' },
            400,
          );
          return;
        }
        if (seenDupIds.has(parsed)) {
          sendJson(res, { error: 'duplicate_document_ids must contain unique UUIDs' }, 400);
          return;
        }
        seenDupIds.add(parsed);
        duplicateDocumentIds.push(parsed);
      }

      if (payload.action !== 'archive' && payload.action !== 'remove') {
        sendJson(res, { error: "action must be 'archive' or 'remove'" }, 400);
        return;
      }
      const action: DuplicateResolveAction = payload.action;

      let reason: string | undefined;
      if (payload.reason !== undefined && payload.reason !== null) {
        if (typeof payload.reason !== 'string') {
          sendJson(res, { error: 'reason must be a string' }, 400);
          return;
        }
        if (payload.reason.length > 500) {
          sendJson(res, { error: 'reason must be at most 500 characters' }, 400);
          return;
        }
        reason = payload.reason;
      }

      const dupReport = await ctx.parseService.detectDuplicateDocuments({});
      const matchingGroup = dupReport.groups.find((group) => {
        const memberIds = new Set([group.canonical.id, ...group.duplicates.map((d) => d.id)]);
        return memberIds.has(canonicalDocumentId);
      });
      if (!matchingGroup) {
        sendJson(
          res,
          { error: 'canonical_document_id does not belong to a verified duplicate group' },
          409,
        );
        return;
      }

      const groupMemberIds = new Set([
        matchingGroup.canonical.id,
        ...matchingGroup.duplicates.map((d) => d.id),
      ]);
      const hasUnverified = duplicateDocumentIds.some((id) => !groupMemberIds.has(id));
      if (hasUnverified) {
        sendJson(
          res,
          {
            error:
              'One or more duplicate_document_ids are not verified duplicates of canonical_document_id',
          },
          409,
        );
        return;
      }

      const resolved = await ctx.db.resolveDuplicateDocuments({
        canonicalDocumentId,
        duplicateDocumentIds,
        action,
        userId: req.session?.user_id ?? null,
        reason,
      });

      const reconciledYears: number[] = [];
      for (const yr of resolved.affectedTaxYears) {
        await ctx.parseService.reconcileYear(yr);
        reconciledYears.push(yr);
      }

      const response: ResolveDuplicatesResponse = {
        action,
        canonical_document_id: canonicalDocumentId,
        processed_document_ids: resolved.processedDocumentIds,
        preserved_overrides_count: resolved.preservedOverridesCount,
        reconciled_years: reconciledYears,
      };
      sendJson(res, response);
    }),
  );

  router.get(
    '/api/documents/:doc_id',
    wrapAsync(async (req, res) => {
      const docId = parseUuid(req.params.doc_id);
      if (!docId) {
        sendJson(res, { error: 'Invalid document ID' }, 400);
        return;
      }
      const doc = await ctx.db.getDocument(docId);
      if (!doc) {
        sendJson(res, { error: 'Document not found' }, 404);
        return;
      }

      const pages = await ctx.db.getDocumentPages(docId);
      const masked = req.query.reveal !== '1';
      const renderedPages = pages.map((page) => ({
        ...page,
        raw_text: masked ? maskPii(String(page.raw_text || '')) : String(page.raw_text || ''),
        tables_json: masked ? maskPiiInTables(page.tables_json || []) : page.tables_json || [],
      }));
      sendJson(res, { document: doc, pages: renderedPages, masked });
    }),
  );

  router.get(
    '/api/documents/:doc_id/download',
    wrapAsync(async (req, res) => {
      const docId = parseUuid(req.params.doc_id);
      if (!docId) {
        sendJson(res, { error: 'Invalid document ID' }, 400);
        return;
      }
      const doc = await ctx.db.getDocument(docId);
      if (!doc) {
        sendJson(res, { error: 'Document not found' }, 404);
        return;
      }

      let pdfBytes: Buffer;
      try {
        pdfBytes = await ctx.pdfCache.read(doc.cache_filename);
      } catch {
        sendJson(res, { error: 'Cached PDF not found' }, 404);
        return;
      }

      const safeFilename = sanitizeDownloadFilename(doc.original_filename || 'document.pdf');
      res.status(200);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.send(pdfBytes);
    }),
  );

  router.post(
    '/api/documents/:doc_id/reextract',
    wrapAsync(async (req, res) => {
      const docId = parseUuid(req.params.doc_id);
      if (!docId) {
        sendJson(res, { error: 'Invalid document ID' }, 400);
        return;
      }

      try {
        const updated = await ctx.syncService.reextractDocument(docId);
        sendJson(res, { document: updated });
      } catch (err) {
        if (err instanceof PdfValidationError) {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        if (err instanceof Error && err.message.startsWith('Document not found')) {
          sendJson(res, { error: 'Document not found' }, 404);
          return;
        }
        sendJson(res, { error: 'Cached PDF not found' }, 404);
      }
    }),
  );

  router.post(
    '/api/documents/:doc_id/tax-year',
    wrapAsync(async (req, res) => {
      const docId = parseUuid(req.params.doc_id);
      if (!docId) {
        sendJson(res, { error: 'Invalid document ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      if (!Object.prototype.hasOwnProperty.call(payload, 'tax_year')) {
        sendJson(res, { error: 'tax_year is required' }, 400);
        return;
      }
      const taxYear = payload.tax_year;
      if (taxYear !== null && (!isInt(taxYear) || taxYear < 2000 || taxYear > 2099)) {
        sendJson(res, { error: 'tax_year must be an integer between 2000 and 2099' }, 400);
        return;
      }

      const updatedOk = await ctx.db.updateDocumentTaxYear(docId, taxYear);
      if (!updatedOk) {
        sendJson(res, { error: 'Document not found' }, 404);
        return;
      }
      const updatedDoc = await ctx.db.getDocument(docId);
      sendJson(res, { document: updatedDoc });
    }),
  );

  router.post(
    '/api/documents/:doc_id/parse',
    wrapAsync(async (req, res) => {
      const docId = parseUuid(req.params.doc_id);
      if (!docId) {
        sendJson(res, { error: 'Invalid document ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res, { allowEmpty: true });
      if (payload === null) return;

      const useLlm = Boolean(payload.use_llm ?? false);
      try {
        const result = await ctx.parseService.parseDocument(docId, { useLlm });
        sendJson(res, result);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Document not found')) {
          sendJson(res, { error: 'Document not found' }, 404);
          return;
        }
        throw err;
      }
    }),
  );

  router.get(
    '/api/documents/:doc_id/line-items',
    wrapAsync(async (req, res) => {
      const docId = parseUuid(req.params.doc_id);
      if (!docId) {
        sendJson(res, { error: 'Invalid document ID' }, 400);
        return;
      }
      const doc = await ctx.db.getDocument(docId);
      if (!doc) {
        sendJson(res, { error: 'Document not found' }, 404);
        return;
      }
      const masked = req.query.reveal !== '1';
      const items = await ctx.db.listLineItems({ documentId: docId, activeDocsOnly: false });
      const rendered = items.map((item) => ({
        ...item,
        raw_line: masked ? maskPii(String(item.raw_line || '')) : String(item.raw_line || ''),
      }));
      sendJson(res, { document: doc, line_items: rendered, masked });
    }),
  );

  return router;
}
