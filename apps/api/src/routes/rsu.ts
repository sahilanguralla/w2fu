import { Router } from 'express';
import type {
  EnrichedRsuGrant,
  RefreshRsuPricesResponse,
  RsuGrantRecord,
  RsuPricesResponse,
  RsuVestRecord,
  SingleRsuQuoteResponse,
  VestStatus,
} from '@w2fu/shared';
import type { UpdateRsuGrantInput, UpdateRsuVestInput, UpsertRsuGrantInput } from '../types/db.js';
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
  parseDecimalStr,
  parseOptionalDate,
  parsePosInt,
  readJsonBody,
  sendJson,
  wrapAsync,
} from './context.js';

const ALLOWED_VEST_STATUSES = new Set<string>(['vested', 'projected']);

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

  return router;
}
