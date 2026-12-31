import Busboy from 'busboy';
import type { Request } from 'express';
import { Router } from 'express';
import type {
  EnrichedRsuGrant,
  GrantOwnerRole,
  RefreshRsuPricesResponse,
  RsuGrantRecord,
  RsuPricesResponse,
  RsuVestingPdfConfirmResponse,
  RsuVestingPdfPreviewResponse,
  RsuVestRecord,
  SingleRsuQuoteResponse,
  StockQuoteRecord,
  VestStatus,
} from '@w2fu/shared';
import type { UpdateRsuGrantInput, UpdateRsuVestInput, UpsertRsuGrantInput } from '../types/db.js';
import { Decimal, ZERO } from '../decimal.js';
import { parseShareworksVestingPages } from '../parsers/shareworks-vesting.js';
import { inspectPdfBytes, MAX_PDF_BYTES, PdfValidationError } from '../pdf-inspector.js';
import { computeGrantAllocation } from '../rsu-schedule.js';
import {
  normalizeTicker,
  STOCK_PRICE_DISABLED_ERROR,
  StockPriceDisabledError,
  StockPriceUpstreamError,
  StockPriceValidationError,
} from '../stock-price-service.js';
import {
  type AppContext,
  isInt,
  MAX_MULTIPART_FIELD_BYTES,
  MAX_MULTIPART_PARTS,
  parseDecimalStr,
  parseOptionalDate,
  parsePosInt,
  parseUuid,
  readJsonBody,
  sendJson,
  wrapAsync,
} from './context.js';

const ALLOWED_VEST_STATUSES = new Set<string>(['vested', 'projected']);
const MAX_IMPORT_GRANTS = 50;
const MAX_IMPORT_VESTS_PER_GRANT = 200;
const MAX_CONFIRM_BODY_BYTES = 256 * 1024;
const SAFE_TICKER_RE = /^[A-Za-z0-9._-]{1,20}$/;

class VestingMultipartHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function parseSinglePdfMultipart(req: Request): Promise<{ filename: string; fileBytes: Buffer }> {
  return new Promise((resolve, reject) => {
    let bb: Busboy.Busboy;
    try {
      bb = Busboy({
        headers: req.headers,
        limits: {
          parts: MAX_MULTIPART_PARTS,
          fieldSize: MAX_MULTIPART_FIELD_BYTES,
          fileSize: MAX_PDF_BYTES,
          files: 1,
        },
      });
    } catch {
      reject(new VestingMultipartHttpError(400, 'Malformed multipart upload'));
      return;
    }

    let fileBytes: Buffer | null = null;
    let filename = '';
    let partsSeen = 0;
    let rejected = false;

    const fail = (statusCode: number, msg: string) => {
      if (rejected) return;
      rejected = true;
      req.unpipe(bb);
      reject(new VestingMultipartHttpError(statusCode, msg));
    };

    bb.on('field', (_name, _val, info) => {
      if (rejected) return;
      partsSeen += 1;
      if (partsSeen > MAX_MULTIPART_PARTS) {
        fail(400, 'Too many multipart fields');
        return;
      }
      if (info.valueTruncated) {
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
        stream.resume();
        fail(400, 'Expected file field named "file"');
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
      resolve({ filename, fileBytes });
    });

    req.pipe(bb);
  });
}

async function enrichVestingPreview(
  ctx: AppContext,
  preview: RsuVestingPdfPreviewResponse,
): Promise<RsuVestingPdfPreviewResponse> {
  if (preview.grants.length === 0) {
    return preview;
  }

  const existingGrants = await ctx.db.listRsuGrants();
  const existingByLabel = new Map<string, RsuGrantRecord>(
    existingGrants.map((g) => [g.grant_label.trim().toLowerCase(), g]),
  );

  const tickersSet = new Set<string>();
  for (const g of preview.grants) {
    const existing = existingByLabel.get(g.grant_label.trim().toLowerCase());
    const rawTicker = (g.ticker || existing?.ticker || '').trim();
    if (!rawTicker) continue;
    try {
      tickersSet.add(normalizeTicker(rawTicker));
    } catch {
      // Ignore non-standard tickers
    }
  }

  let quotes: Record<string, StockQuoteRecord> = {};
  if (ctx.stockPriceService.enabled && tickersSet.size > 0) {
    quotes = await ctx.stockPriceService.getCachedQuotes(Array.from(tickersSet)).catch(() => ({}));
  }

  const enrichedGrants = preview.grants.map((g) => {
    const existing = existingByLabel.get(g.grant_label.trim().toLowerCase());
    const resolvedTicker = g.ticker || existing?.ticker || '';
    let livePriceCents: number | null = null;
    if (resolvedTicker) {
      try {
        const normalized = normalizeTicker(resolvedTicker);
        livePriceCents = quotes[normalized]?.price_cents ?? null;
      } catch {
        livePriceCents = null;
      }
    }
    const impliedPriceCents =
      g.implied_price_cents !== null
        ? g.implied_price_cents
        : (existing?.assumed_share_price_cents ?? null);

    return {
      ...g,
      existing_grant_id: existing ? existing.id : null,
      owner: existing ? existing.owner : g.owner,
      ticker: resolvedTicker,
      grant_date: g.grant_date ?? existing?.grant_date ?? null,
      implied_price_cents: impliedPriceCents,
      live_price_cents: livePriceCents,
    };
  });

  return {
    ...preview,
    grants: enrichedGrants,
  };
}

export function createRsuRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    '/api/rsu/grants',
    wrapAsync(async (_req, res) => {
      const grants = await ctx.db.listRsuGrants();
      const vests = await ctx.db.listRsuVests();
      const vestsByGrant = new Map<number, RsuVestRecord[]>();
      for (const v of vests) {
        const arr = vestsByGrant.get(v.grant_id) ?? [];
        arr.push(v);
        vestsByGrant.set(v.grant_id, arr);
      }
      const enriched: EnrichedRsuGrant[] = grants.map((g) => {
        const [caPct, nyPct] = computeGrantAllocation(g);
        return {
          ...g,
          effective_ca_pct: caPct.toString(),
          effective_ny_pct: nyPct.toString(),
          vests: vestsByGrant.get(g.id) ?? [],
        };
      });
      sendJson(res, { grants: enriched });
    }),
  );

  router.post(
    '/api/rsu/grants',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const grantLabel = String(payload.grant_label ?? '').trim();
      if (!grantLabel) {
        sendJson(res, { error: 'grant_label is required' }, 400);
        return;
      }
      const owner = String(payload.owner ?? 'user').trim();
      if (owner !== 'user' && owner !== 'spouse') {
        sendJson(res, { error: 'owner must be user or spouse' }, 400);
        return;
      }

      let grantDt: string | null;
      try {
        computeGrantAllocation(payload);
        grantDt = parseOptionalDate(payload.grant_date);
      } catch (err) {
        sendJson(res, { error: err instanceof Error ? err.message : 'Invalid grant payload' }, 400);
        return;
      }

      if (
        'state_allocations_json' in payload &&
        (payload.state_allocations_json === null ||
          typeof payload.state_allocations_json !== 'object' ||
          Array.isArray(payload.state_allocations_json))
      ) {
        sendJson(res, { error: 'state_allocations_json must be an object' }, 400);
        return;
      }

      const grantInput: UpsertRsuGrantInput = {
        ...(payload as unknown as UpsertRsuGrantInput),
        grant_label: grantLabel,
        owner,
        grant_date: grantDt,
      };
      const grant = await ctx.db.upsertRsuGrant(grantInput);
      sendJson(res, { grant });
    }),
  );

  router.post(
    '/api/rsu/grants/:grant_id/update',
    wrapAsync(async (req, res) => {
      const grantId = parsePosInt(req.params.grant_id);
      if (grantId === null) {
        sendJson(res, { error: 'Invalid grant ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const existing = await ctx.db.getRsuGrant(grantId);
      if (!existing) {
        sendJson(res, { error: 'RSU grant not found' }, 404);
        return;
      }

      const merged = { ...existing, ...payload };
      const updateData: UpdateRsuGrantInput = { ...(payload as unknown as UpdateRsuGrantInput) };
      try {
        computeGrantAllocation(merged);
        if ('grant_date' in payload) {
          updateData.grant_date = parseOptionalDate(payload.grant_date);
        }
      } catch (err) {
        sendJson(res, { error: err instanceof Error ? err.message : 'Invalid grant update' }, 400);
        return;
      }

      const updated = await ctx.db.updateRsuGrant(grantId, updateData);
      sendJson(res, { grant: updated });
    }),
  );

  router.post(
    '/api/rsu/grants/:grant_id/vests',
    wrapAsync(async (req, res) => {
      const grantId = parsePosInt(req.params.grant_id);
      if (grantId === null) {
        sendJson(res, { error: 'Invalid grant ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      let vestDate: string | null;
      let sharesStr: string;
      try {
        vestDate = parseOptionalDate(payload.vest_date);
        const sharesDec = parseDecimalStr(payload.shares);
        if (vestDate === null || sharesDec === null || sharesDec.lt(0)) {
          sendJson(res, { error: 'vest_date and non-negative shares are required' }, 400);
          return;
        }
        sharesStr = sharesDec.toString();
      } catch {
        sendJson(res, { error: 'Invalid vest_date or shares' }, 400);
        return;
      }

      const status = String(payload.status ?? 'projected').trim();
      if (!ALLOWED_VEST_STATUSES.has(status)) {
        sendJson(res, { error: 'Invalid vest status' }, 400);
        return;
      }

      const grant = await ctx.db.getRsuGrant(grantId);
      if (!grant) {
        sendJson(res, { error: 'RSU grant not found' }, 404);
        return;
      }

      const vest = await ctx.db.upsertRsuVest({
        ...payload,
        grant_id: grantId,
        vest_date: vestDate,
        shares: sharesStr,
        status: status as VestStatus,
      });
      sendJson(res, { vest });
    }),
  );

  router.post(
    '/api/rsu/vests/:vest_id/update',
    wrapAsync(async (req, res) => {
      const vestId = parsePosInt(req.params.vest_id);
      if (vestId === null) {
        sendJson(res, { error: 'Invalid vest ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      if ('status' in payload && !ALLOWED_VEST_STATUSES.has(String(payload.status))) {
        sendJson(res, { error: 'Invalid vest status' }, 400);
        return;
      }

      const updateData: UpdateRsuVestInput = { ...(payload as unknown as UpdateRsuVestInput) };
      try {
        if ('vest_date' in payload) {
          updateData.vest_date = parseOptionalDate(payload.vest_date);
        }
        if ('shares' in payload) {
          const s = parseDecimalStr(payload.shares);
          if (s === null || s.lt(0)) {
            throw new Error('shares');
          }
          updateData.shares = s.toString();
        }
        for (const intKey of [
          'actual_fmv_cents',
          'actual_gross_cents',
          'sale_price_cents',
          'total_taxes_cents',
        ] as const) {
          const val = payload[intKey];
          if (val !== undefined && val !== null) {
            if (!isInt(val) || val < 0) {
              throw new Error(intKey);
            }
          }
        }
      } catch {
        sendJson(res, { error: 'Invalid vest update field' }, 400);
        return;
      }

      const updated = await ctx.db.updateRsuVest(vestId, updateData);
      if (!updated) {
        sendJson(res, { error: 'RSU vest not found' }, 404);
        return;
      }
      sendJson(res, { vest: updated });
    }),
  );

  router.post(
    '/api/rsu/vests/:vest_id/delete',
    wrapAsync(async (req, res) => {
      const vestId = parsePosInt(req.params.vest_id);
      if (vestId === null) {
        sendJson(res, { error: 'Invalid vest ID' }, 400);
        return;
      }
      const deleted = await ctx.db.deleteRsuVest(vestId);
      if (!deleted) {
        sendJson(res, { error: 'RSU vest not found' }, 404);
        return;
      }
      sendJson(res, { status: 'ok' });
    }),
  );

  router.get(
    '/api/rsu/prices',
    wrapAsync(async (_req, res) => {
      const grants = await ctx.db.listRsuGrants();
      const uniqueTickers = new Set<string>();
      for (const grant of grants) {
        const raw = String(grant.ticker ?? '').trim();
        if (!raw) continue;
        try {
          uniqueTickers.add(normalizeTicker(raw));
        } catch {
          // Ignore non-standard or freeform tickers on existing grants.
        }
      }
      const tickers = Array.from(uniqueTickers);
      const quotes = tickers.length > 0 ? await ctx.stockPriceService.getCachedQuotes(tickers) : {};
      const body: RsuPricesResponse = {
        stock_price_enabled: ctx.stockPriceService.enabled,
        quotes,
      };
      sendJson(res, body);
    }),
  );

  router.post(
    '/api/rsu/prices/refresh',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res, { allowEmpty: true });
      if (payload === null) return;

      if (!ctx.stockPriceService.enabled) {
        sendJson(res, { error: STOCK_PRICE_DISABLED_ERROR }, 503);
        return;
      }

      let grantId: number | null = null;
      if (payload.grant_id !== undefined && payload.grant_id !== null) {
        if (!isInt(payload.grant_id) || payload.grant_id <= 0) {
          sendJson(res, { error: 'Invalid grant_id' }, 400);
          return;
        }
        grantId = payload.grant_id;
      }

      let explicitTickers: string[] | null = null;
      if (payload.tickers !== undefined && payload.tickers !== null) {
        if (
          !Array.isArray(payload.tickers) ||
          payload.tickers.length > 50 ||
          !payload.tickers.every((t) => typeof t === 'string')
        ) {
          sendJson(res, { error: 'tickers must be an array of up to 50 strings' }, 400);
          return;
        }
        explicitTickers = payload.tickers;
      }

      let applyToGrants = true;
      if (payload.apply_to_grants !== undefined) {
        if (typeof payload.apply_to_grants !== 'boolean') {
          sendJson(res, { error: 'apply_to_grants must be a boolean' }, 400);
          return;
        }
        applyToGrants = payload.apply_to_grants;
      }

      let forceRefresh = true;
      if (payload.force_refresh !== undefined) {
        if (typeof payload.force_refresh !== 'boolean') {
          sendJson(res, { error: 'force_refresh must be a boolean' }, 400);
          return;
        }
        forceRefresh = payload.force_refresh;
      }

      let targetGrants: RsuGrantRecord[];
      if (grantId !== null) {
        const grant = await ctx.db.getRsuGrant(grantId);
        if (!grant) {
          sendJson(res, { error: 'RSU grant not found' }, 404);
          return;
        }
        targetGrants = [grant];
      } else {
        targetGrants = await ctx.db.listRsuGrants();
      }

      const tickersToFetch =
        explicitTickers !== null
          ? explicitTickers.map((t) => t.trim()).filter((t) => t.length > 0)
          : Array.from(
              new Set(
                targetGrants.map((g) => String(g.ticker ?? '').trim()).filter((t) => t.length > 0),
              ),
            );

      if (tickersToFetch.length === 0) {
        const emptyResponse: RefreshRsuPricesResponse = {
          stock_price_enabled: true,
          quotes: {},
          updated_grant_ids: [],
          errors: [],
        };
        sendJson(res, emptyResponse);
        return;
      }

      let result: {
        quotes: RefreshRsuPricesResponse['quotes'];
        errors: RefreshRsuPricesResponse['errors'];
      };
      try {
        result = await ctx.stockPriceService.refreshQuotes(tickersToFetch, { forceRefresh });
      } catch (err) {
        if (err instanceof StockPriceDisabledError) {
          sendJson(res, { error: err.message }, 503);
          return;
        }
        sendJson(res, { error: 'Unable to refresh stock prices' }, 502);
        return;
      }

      const updatedGrantIds: number[] = [];
      if (applyToGrants) {
        for (const grant of targetGrants) {
          const rawTicker = String(grant.ticker ?? '').trim();
          if (!rawTicker) continue;
          let normalized: string;
          try {
            normalized = normalizeTicker(rawTicker);
          } catch {
            continue;
          }
          const quote = result.quotes[normalized];
          if (!quote) continue;
          const updated = await ctx.db.updateRsuGrant(grant.id, {
            assumed_share_price_cents: quote.price_cents,
          });
          if (updated) {
            updatedGrantIds.push(grant.id);
          }
        }
      }

      const responseBody: RefreshRsuPricesResponse = {
        stock_price_enabled: true,
        quotes: result.quotes,
        updated_grant_ids: updatedGrantIds,
        errors: result.errors,
      };
      sendJson(res, responseBody);
    }),
  );

  router.post(
    '/api/rsu/prices/quote',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      if (!ctx.stockPriceService.enabled) {
        sendJson(res, { error: STOCK_PRICE_DISABLED_ERROR }, 503);
        return;
      }

      let symbol: string;
      let asOfDate: string | null;
      try {
        symbol = normalizeTicker(payload.ticker);
        asOfDate = parseOptionalDate(payload.date);
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid stock quote request' },
          400,
        );
        return;
      }

      let forceRefresh = false;
      if (payload.force_refresh !== undefined) {
        if (typeof payload.force_refresh !== 'boolean') {
          sendJson(res, { error: 'force_refresh must be a boolean' }, 400);
          return;
        }
        forceRefresh = payload.force_refresh;
      }

      try {
        const quote = await ctx.stockPriceService.fetchQuote(symbol, {
          date: asOfDate,
          forceRefresh,
        });
        const responseBody: SingleRsuQuoteResponse = {
          stock_price_enabled: true,
          quote,
        };
        sendJson(res, responseBody);
      } catch (err) {
        if (err instanceof StockPriceValidationError) {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        if (err instanceof StockPriceDisabledError) {
          sendJson(res, { error: err.message }, 503);
          return;
        }
        if (err instanceof StockPriceUpstreamError) {
          sendJson(res, { error: err.message }, 502);
          return;
        }
        sendJson(res, { error: 'Unable to fetch stock quote' }, 502);
      }
    }),
  );

  router.post(
    '/api/rsu/import-vesting-pdf/preview',
    wrapAsync(async (req, res) => {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.startsWith('multipart/')) {
        sendJson(res, { error: 'Expected multipart/form-data request' }, 400);
        return;
      }

      let upload: { filename: string; fileBytes: Buffer };
      try {
        upload = await parseSinglePdfMultipart(req);
      } catch (err) {
        if (err instanceof VestingMultipartHttpError) {
          sendJson(res, { error: err.message }, err.statusCode);
          return;
        }
        sendJson(res, { error: 'Malformed multipart upload' }, 400);
        return;
      }

      let inspection: Awaited<ReturnType<typeof inspectPdfBytes>>;
      try {
        inspection = await inspectPdfBytes(upload.fileBytes, upload.filename);
      } catch (err) {
        if (err instanceof PdfValidationError) {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        sendJson(res, { error: 'Invalid PDF file' }, 400);
        return;
      }

      if (inspection.extractionStatus === 'encrypted_pdf') {
        sendJson(
          res,
          { error: 'Password-protected PDFs cannot be parsed. Upload an unlocked PDF.' },
          400,
        );
        return;
      }
      if (inspection.extractionStatus === 'scanned_no_text') {
        sendJson(
          res,
          { error: 'No selectable text was found in this PDF (likely a scanned image).' },
          400,
        );
        return;
      }
      if (inspection.extractionStatus !== 'extracted') {
        sendJson(res, { error: 'Unable to extract text from PDF.' }, 400);
        return;
      }

      const asOfDate = new Date().toISOString().slice(0, 10);
      const householdSettings = await ctx.db.getHouseholdSettings();
      const rawPreview = parseShareworksVestingPages(inspection.pages, upload.filename, {
        asOfDate,
        householdSettings,
      });
      const enriched = await enrichVestingPreview(ctx, rawPreview);
      sendJson(res, enriched);
    }),
  );

  router.post(
    '/api/rsu/import-vesting-pdf/preview-document',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const docId = parseUuid(
        typeof payload.document_id === 'string' ? payload.document_id : undefined,
      );
      if (docId === null) {
        sendJson(res, { error: 'Valid document_id UUID is required' }, 400);
        return;
      }

      const doc = await ctx.db.getDocument(docId);
      if (!doc) {
        sendJson(res, { error: 'Document not found' }, 404);
        return;
      }

      const pages = await ctx.db.getDocumentPages(docId);
      if (pages.length === 0) {
        sendJson(res, { error: 'Document has no extracted pages' }, 400);
        return;
      }

      const asOfDate = new Date().toISOString().slice(0, 10);
      const householdSettings = await ctx.db.getHouseholdSettings();
      const rawPreview = parseShareworksVestingPages(pages, doc.original_filename, {
        asOfDate,
        householdSettings,
      });
      const enriched = await enrichVestingPreview(ctx, rawPreview);
      sendJson(res, enriched);
    }),
  );

  router.post(
    '/api/rsu/import-vesting-pdf/confirm',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res, { maxBytes: MAX_CONFIRM_BODY_BYTES });
      if (payload === null) return;

      if (!Array.isArray(payload.grants) || payload.grants.length === 0) {
        sendJson(res, { error: 'grants must be a non-empty array' }, 400);
        return;
      }
      if (payload.grants.length > MAX_IMPORT_GRANTS) {
        sendJson(res, { error: `Maximum ${MAX_IMPORT_GRANTS} grants allowed per import` }, 400);
        return;
      }

      if (
        payload.replace_projected !== undefined &&
        typeof payload.replace_projected !== 'boolean'
      ) {
        sendJson(res, { error: 'replace_projected must be a boolean' }, 400);
        return;
      }
      const defaultReplaceProjected = payload.replace_projected !== false;

      interface ValidatedConfirmGrant {
        grant_label: string;
        grant_date: string | null;
        owner: GrantOwnerRole;
        ticker: string;
        assumed_share_price_cents: number | null | undefined;
        replace_projected: boolean;
        vests: { vest_date: string; shares: string; sharesDec: InstanceType<typeof Decimal> }[];
      }

      const validatedGrants: ValidatedConfirmGrant[] = [];

      for (let gi = 0; gi < payload.grants.length; gi += 1) {
        const rawGrant = payload.grants[gi];
        if (!rawGrant || typeof rawGrant !== 'object' || Array.isArray(rawGrant)) {
          sendJson(res, { error: `grants[${gi}] must be an object` }, 400);
          return;
        }
        const g = rawGrant as Record<string, unknown>;
        const grantLabel = String(g.grant_label ?? '').trim();
        if (!grantLabel || grantLabel.length > 120) {
          sendJson(res, { error: `grants[${gi}].grant_label is required (max 120 chars)` }, 400);
          return;
        }

        const ownerRaw = String(g.owner ?? 'user').trim();
        if (ownerRaw !== 'user' && ownerRaw !== 'spouse') {
          sendJson(res, { error: `grants[${gi}].owner must be user or spouse` }, 400);
          return;
        }

        let grantDate: string | null = null;
        try {
          grantDate = parseOptionalDate(g.grant_date);
        } catch {
          sendJson(res, { error: `grants[${gi}].grant_date must be a valid YYYY-MM-DD date` }, 400);
          return;
        }

        const tickerRaw =
          g.ticker === undefined || g.ticker === null ? '' : String(g.ticker).trim();
        if (tickerRaw && !SAFE_TICKER_RE.test(tickerRaw)) {
          sendJson(res, { error: `grants[${gi}].ticker contains invalid characters` }, 400);
          return;
        }

        let assumedSharePriceCents: number | null | undefined;
        if ('assumed_share_price_cents' in g) {
          const rawPrice = g.assumed_share_price_cents;
          if (rawPrice === null) {
            assumedSharePriceCents = null;
          } else if (isInt(rawPrice) && rawPrice >= 0 && rawPrice <= 1_000_000_000) {
            assumedSharePriceCents = rawPrice;
          } else {
            sendJson(
              res,
              { error: `grants[${gi}].assumed_share_price_cents must be a non-negative integer` },
              400,
            );
            return;
          }
        }

        if (g.replace_projected !== undefined && typeof g.replace_projected !== 'boolean') {
          sendJson(res, { error: `grants[${gi}].replace_projected must be a boolean` }, 400);
          return;
        }
        const grantReplaceProjected =
          g.replace_projected !== undefined ? g.replace_projected : defaultReplaceProjected;

        if (!Array.isArray(g.vests) || g.vests.length === 0) {
          sendJson(res, { error: `grants[${gi}].vests must be a non-empty array` }, 400);
          return;
        }
        if (g.vests.length > MAX_IMPORT_VESTS_PER_GRANT) {
          sendJson(
            res,
            { error: `Maximum ${MAX_IMPORT_VESTS_PER_GRANT} vests allowed per grant` },
            400,
          );
          return;
        }

        const vestsByDate = new Map<string, InstanceType<typeof Decimal>>();
        for (let vi = 0; vi < g.vests.length; vi += 1) {
          const rawVest = g.vests[vi];
          if (!rawVest || typeof rawVest !== 'object' || Array.isArray(rawVest)) {
            sendJson(res, { error: `grants[${gi}].vests[${vi}] must be an object` }, 400);
            return;
          }
          const v = rawVest as Record<string, unknown>;
          let vestDate: string | null;
          let sharesDec: InstanceType<typeof Decimal> | null;
          try {
            vestDate = parseOptionalDate(v.vest_date);
            sharesDec = parseDecimalStr(v.shares);
          } catch {
            sendJson(
              res,
              { error: `grants[${gi}].vests[${vi}] has invalid vest_date or shares` },
              400,
            );
            return;
          }
          if (!vestDate || sharesDec === null || sharesDec.lte(ZERO)) {
            sendJson(
              res,
              {
                error: `grants[${gi}].vests[${vi}] requires valid vest_date and positive shares`,
              },
              400,
            );
            return;
          }
          const existingSum = vestsByDate.get(vestDate);
          vestsByDate.set(vestDate, existingSum ? existingSum.plus(sharesDec) : sharesDec);
        }

        const normalizedVests = Array.from(vestsByDate.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([vest_date, sharesDec]) => ({
            vest_date,
            shares: sharesDec.toString(),
            sharesDec,
          }));

        validatedGrants.push({
          grant_label: grantLabel,
          grant_date: grantDate,
          owner: ownerRaw,
          ticker: tickerRaw.toUpperCase(),
          assumed_share_price_cents: assumedSharePriceCents,
          replace_projected: grantReplaceProjected,
          vests: normalizedVests,
        });
      }

      const existingGrants = await ctx.db.listRsuGrants();
      const existingByLabel = new Map<string, RsuGrantRecord>(
        existingGrants.map((g) => [g.grant_label.trim().toLowerCase(), g]),
      );
      const serverAsOfDate = new Date().toISOString().slice(0, 10);

      let importedGrantsCount = 0;
      let importedVestsCount = 0;
      let skippedVestedCount = 0;
      let totalUnvestedShares = ZERO;

      for (const g of validatedGrants) {
        const existing = existingByLabel.get(g.grant_label.toLowerCase());
        const upsertInput: UpsertRsuGrantInput = {
          grant_label: existing ? existing.grant_label : g.grant_label,
          owner: g.owner,
          ticker: g.ticker || existing?.ticker || '',
          employer: existing?.employer || '',
          assumed_share_price_cents:
            g.assumed_share_price_cents !== undefined
              ? g.assumed_share_price_cents
              : (existing?.assumed_share_price_cents ?? null),
          ny_allocation_pct: existing ? existing.ny_allocation_pct : 0,
          ca_allocation_pct: existing ? existing.ca_allocation_pct : 100,
          ny_workdays: existing ? existing.ny_workdays : null,
          total_workdays: existing ? existing.total_workdays : null,
          grant_date: g.grant_date ?? existing?.grant_date ?? null,
          state_allocations_json: existing ? existing.state_allocations_json : {},
          notes: existing ? existing.notes : null,
        };

        const savedGrant = await ctx.db.upsertRsuGrant(upsertInput);
        existingByLabel.set(savedGrant.grant_label.trim().toLowerCase(), savedGrant);
        importedGrantsCount += 1;

        if (g.replace_projected) {
          await ctx.db.deleteProjectedRsuVests(savedGrant.id, serverAsOfDate);
        }

        for (const v of g.vests) {
          const upserted = await ctx.db.upsertProjectedRsuVest({
            grant_id: savedGrant.id,
            vest_date: v.vest_date,
            shares: v.shares,
          });
          if (upserted === null) {
            skippedVestedCount += 1;
          } else {
            importedVestsCount += 1;
            totalUnvestedShares = totalUnvestedShares.plus(v.sharesDec);
          }
        }
      }

      const responseBody: RsuVestingPdfConfirmResponse = {
        imported_grants_count: importedGrantsCount,
        imported_vests_count: importedVestsCount,
        skipped_vested_count: skippedVestedCount,
        total_unvested_shares: totalUnvestedShares.toString(),
      };
      sendJson(res, responseBody);
    }),
  );

  return router;
}
