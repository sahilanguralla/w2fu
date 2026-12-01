import { Router } from 'express';
import type { EnrichedRsuGrant, RsuVestRecord, VestStatus } from '../../shared/types.js';
import type { UpdateRsuGrantInput, UpdateRsuVestInput, UpsertRsuGrantInput } from '../types/db.js';
import { computeGrantAllocation } from '../rsu-schedule.js';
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
        ...(payload as Record<string, unknown>),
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

  return router;
}
