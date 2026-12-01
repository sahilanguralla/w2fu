import { Router } from 'express';
import { Decimal } from '../decimal.js';
import { ALL_STATE_CODES, normalizeStateCode } from '../state-registry.js';
import { getDefaultTaxConfig, validateTaxConfig } from '../tax-tables.js';
import {
  type AppContext,
  isInt,
  parseOptionalDate,
  parsePosInt,
  parseTaxEngineYearParam,
  parseTaxYearParam,
  readJsonBody,
  sendJson,
  wrapAsync,
} from './context.js';

const ALLOWED_JURISDICTIONS = new Set<string>([
  'federal',
  'california',
  'new_york',
  ...ALL_STATE_CODES,
]);

export function createTaxRouter(ctx: AppContext): Router {
  const router = Router();

  router.post(
    '/api/line-items/:item_id/override',
    wrapAsync(async (req, res) => {
      const itemId = parsePosInt(req.params.item_id);
      if (itemId === null) {
        sendJson(res, { error: 'Invalid line item ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const amountCents = payload.amount_cents;
      if (amountCents !== undefined && amountCents !== null && !isInt(amountCents)) {
        sendJson(res, { error: 'amount_cents must be an integer' }, 400);
        return;
      }

      const category = payload.category;
      if (
        category !== undefined &&
        category !== null &&
        (typeof category !== 'string' || !category.trim())
      ) {
        sendJson(res, { error: 'category must be a non-empty string' }, 400);
        return;
      }

      for (const boolKey of [
        'taxable_fed',
        'taxable_ca',
        'taxable_ny',
        'taxable_fica',
        'exclude',
      ] as const) {
        const v = payload[boolKey];
        if (v !== undefined && v !== null && typeof v !== 'boolean') {
          sendJson(res, { error: `${boolKey} must be a boolean` }, 400);
          return;
        }
      }

      const reason = payload.reason ?? '';
      if (typeof reason !== 'string') {
        sendJson(res, { error: 'reason must be a string' }, 400);
        return;
      }

      let updated = await ctx.db.overrideLineItem(itemId, {
        userId: req.session?.user_id ?? null,
        amountCents: amountCents as number | null | undefined,
        category: category as string | null | undefined,
        taxableFed: payload.taxable_fed as boolean | null | undefined,
        taxableCa: payload.taxable_ca as boolean | null | undefined,
        taxableNy: payload.taxable_ny as boolean | null | undefined,
        taxableFica: payload.taxable_fica as boolean | null | undefined,
        exclude: payload.exclude as boolean | null | undefined,
        reason,
      });

      if (!updated) {
        sendJson(res, { error: 'Line item not found' }, 404);
        return;
      }

      if (updated.tax_year) {
        await ctx.parseService.reconcileYear(updated.tax_year);
        updated = (await ctx.db.getLineItem(itemId)) ?? updated;
      }
      sendJson(res, { line_item: updated });
    }),
  );

  router.post(
    '/api/line-items/:item_id/confirm',
    wrapAsync(async (req, res) => {
      const itemId = parsePosInt(req.params.item_id);
      if (itemId === null) {
        sendJson(res, { error: 'Invalid line item ID' }, 400);
        return;
      }
      const updated = await ctx.db.confirmLineItem(itemId, {
        userId: req.session?.user_id ?? null,
      });
      if (!updated) {
        sendJson(res, { error: 'Line item not found' }, 404);
        return;
      }
      sendJson(res, { line_item: updated });
    }),
  );

  router.get(
    '/api/line-items/:item_id/provenance',
    wrapAsync(async (req, res) => {
      const itemId = parsePosInt(req.params.item_id);
      if (itemId === null) {
        sendJson(res, { error: 'Invalid line item ID' }, 400);
        return;
      }
      const masked = req.query.reveal !== '1';
      const prov = await ctx.taxSummaryService.getLineItemProvenance(itemId, { masked });
      if (!prov) {
        sendJson(res, { error: 'Line item not found' }, 404);
        return;
      }
      sendJson(res, prov);
    }),
  );

  router.get(
    '/api/tax/:tax_year/summary',
    wrapAsync(async (req, res) => {
      const taxYear = parseTaxEngineYearParam(req.params.tax_year);
      if (taxYear === null) {
        sendJson(
          res,
          { error: 'Invalid or unsupported tax_year; tax engine supports 2025-2099' },
          400,
        );
        return;
      }

      const rawPrice =
        typeof req.query.scenario_price_cents === 'string'
          ? req.query.scenario_price_cents.trim()
          : '';
      let scenarioPrice: number | null = null;
      if (rawPrice) {
        if (!/^-?\d+$/.test(rawPrice)) {
          sendJson(res, { error: 'Invalid scenario_price_cents' }, 400);
          return;
        }
        scenarioPrice = Number(rawPrice);
        if (scenarioPrice < 0) {
          sendJson(res, { error: 'Invalid scenario_price_cents' }, 400);
          return;
        }
      }

      const rawSchedAi =
        typeof req.query.schedule_ai === 'string' ? req.query.schedule_ai.trim() : '';
      const scheduleAi = rawSchedAi === '1' || rawSchedAi === 'true';

      const rawIncludeProj =
        typeof req.query.include_projected_rsus === 'string'
          ? req.query.include_projected_rsus.trim()
          : '1';
      const includeProjected = rawIncludeProj !== '0' && rawIncludeProj !== 'false';

      const rawFedRate =
        typeof req.query.rsu_fed_rate === 'string' ? req.query.rsu_fed_rate.trim() : '';
      let rsuFedRate = new Decimal('0.22');
      if (rawFedRate) {
        try {
          rsuFedRate = new Decimal(rawFedRate);
          if (!rsuFedRate.isFinite() || rsuFedRate.lt(0) || rsuFedRate.gt('0.50')) {
            throw new Error('out of range');
          }
        } catch {
          sendJson(res, { error: 'Invalid rsu_fed_rate' }, 400);
          return;
        }
      }

      const summary = await ctx.taxSummaryService.getYearSummary(taxYear, {
        scenarioPriceCents: scenarioPrice,
        scheduleAi,
        rsuFedRate,
        includeProjectedRsus: includeProjected,
      });
      sendJson(res, summary);
    }),
  );

  router.get(
    '/api/tax/:tax_year/waterfall',
    wrapAsync(async (req, res) => {
      const taxYear = parseTaxEngineYearParam(req.params.tax_year);
      if (taxYear === null) {
        sendJson(
          res,
          { error: 'Invalid or unsupported tax_year; tax engine supports 2025-2099' },
          400,
        );
        return;
      }
      const waterfall = await ctx.taxSummaryService.getWaterfall(taxYear);
      sendJson(res, waterfall);
    }),
  );

  router.get(
    '/api/tax-configs/:tax_year',
    wrapAsync(async (req, res) => {
      const taxYear = parseTaxYearParam(req.params.tax_year);
      if (taxYear === null) {
        sendJson(res, { error: 'Invalid tax_year' }, 400);
        return;
      }
      const row = await ctx.db.getTaxConfig(taxYear);
      const cfg =
        row &&
        row.config_json &&
        typeof row.config_json === 'object' &&
        Object.keys(row.config_json).length > 0
          ? row.config_json
          : getDefaultTaxConfig(taxYear);
      sendJson(res, { tax_year: taxYear, config: cfg, is_default: row === null });
    }),
  );

  router.post(
    '/api/tax-configs/:tax_year',
    wrapAsync(async (req, res) => {
      const taxYear = parseTaxYearParam(req.params.tax_year);
      if (taxYear === null) {
        sendJson(res, { error: 'Invalid tax_year' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const rawCfg = payload.config ?? payload;
      if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
        sendJson(res, { error: 'config must be an object' }, 400);
        return;
      }

      let validated;
      try {
        validated = validateTaxConfig({
          ...(rawCfg as Record<string, unknown>),
          tax_year: taxYear,
        });
      } catch (err) {
        sendJson(res, { error: err instanceof Error ? err.message : 'Invalid tax config' }, 400);
        return;
      }
      const row = await ctx.db.upsertTaxConfig(taxYear, validated);
      sendJson(res, { tax_year: taxYear, config: row.config_json });
    }),
  );

  router.get(
    '/api/prior-year/:tax_year',
    wrapAsync(async (req, res) => {
      const taxYear = parseTaxYearParam(req.params.tax_year);
      if (taxYear === null) {
        sendJson(res, { error: 'Invalid tax_year' }, 400);
        return;
      }
      const row = await ctx.db.getPriorYearReturn(taxYear);
      sendJson(res, { tax_year: taxYear, prior_year_return: row });
    }),
  );

  router.post(
    '/api/prior-year/:tax_year',
    wrapAsync(async (req, res) => {
      const taxYear = parseTaxYearParam(req.params.tax_year);
      if (taxYear === null) {
        sendJson(res, { error: 'Invalid tax_year' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const intFields = [
        'fed_agi_cents',
        'fed_total_tax_cents',
        'ca_agi_cents',
        'ca_total_tax_cents',
        'ny_agi_cents',
        'ny_total_tax_cents',
        'fed_cap_loss_carryforward_cents',
        'ca_cap_loss_carryforward_cents',
      ];
      for (const fieldName of intFields) {
        if (fieldName in payload && !isInt(payload[fieldName])) {
          sendJson(res, { error: `${fieldName} must be an integer` }, 400);
          return;
        }
      }
      if (
        'state_returns_json' in payload &&
        (payload.state_returns_json === null ||
          typeof payload.state_returns_json !== 'object' ||
          Array.isArray(payload.state_returns_json))
      ) {
        sendJson(res, { error: 'state_returns_json must be an object' }, 400);
        return;
      }
      const row = await ctx.db.upsertPriorYearReturn(taxYear, payload);
      sendJson(res, { prior_year_return: row });
    }),
  );

  router.get(
    '/api/estimated-payments/:tax_year',
    wrapAsync(async (req, res) => {
      const taxYear = parseTaxYearParam(req.params.tax_year);
      if (taxYear === null) {
        sendJson(res, { error: 'Invalid tax_year' }, 400);
        return;
      }
      const payments = await ctx.db.listEstimatedPayments(taxYear);
      sendJson(res, { estimated_payments: payments });
    }),
  );

  router.post(
    '/api/estimated-payments',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const taxYear = payload.tax_year;
      if (!isInt(taxYear) || taxYear < 2000 || taxYear > 2099) {
        sendJson(res, { error: 'Invalid tax_year' }, 400);
        return;
      }

      const jurRaw = String(payload.jurisdiction ?? '').trim();
      let jurisdiction: string;
      if (jurRaw.toLowerCase() === 'federal') {
        jurisdiction = 'federal';
      } else if (jurRaw.toLowerCase() === 'california' || jurRaw.toLowerCase() === 'new_york') {
        jurisdiction = jurRaw.toLowerCase();
      } else {
        const stCode = normalizeStateCode(jurRaw);
        jurisdiction = stCode && ALL_STATE_CODES.includes(stCode) ? stCode : jurRaw;
      }
      if (!ALLOWED_JURISDICTIONS.has(jurisdiction)) {
        sendJson(res, { error: 'Invalid jurisdiction' }, 400);
        return;
      }

      const amountCents = payload.amount_cents;
      if (!isInt(amountCents) || amountCents < 0) {
        sendJson(res, { error: 'amount_cents must be a non-negative integer' }, 400);
        return;
      }

      let pmtDate: string | null;
      try {
        pmtDate = parseOptionalDate(payload.payment_date);
      } catch {
        sendJson(res, { error: 'Invalid payment_date' }, 400);
        return;
      }
      if (pmtDate === null) {
        sendJson(res, { error: 'payment_date is required' }, 400);
        return;
      }

      const quarter = payload.quarter;
      if (
        quarter !== undefined &&
        quarter !== null &&
        (!isInt(quarter) || quarter < 1 || quarter > 4)
      ) {
        sendJson(res, { error: 'quarter must be 1..4' }, 400);
        return;
      }

      const row = await ctx.db.createEstimatedPayment({
        taxYear,
        jurisdiction,
        paymentDate: pmtDate,
        amountCents,
        quarter: (quarter as number | null | undefined) ?? null,
        notes: typeof payload.notes === 'string' ? payload.notes : null,
      });
      sendJson(res, { estimated_payment: row });
    }),
  );

  router.post(
    '/api/estimated-payments/:payment_id/delete',
    wrapAsync(async (req, res) => {
      const paymentId = parsePosInt(req.params.payment_id);
      if (paymentId === null) {
        sendJson(res, { error: 'Invalid payment ID' }, 400);
        return;
      }
      const deleted = await ctx.db.deleteEstimatedPayment(paymentId);
      if (!deleted) {
        sendJson(res, { error: 'Estimated payment not found' }, 404);
        return;
      }
      sendJson(res, { status: 'ok' });
    }),
  );

  router.post(
    '/api/withholding/plan',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;
      try {
        const plan = await ctx.taxSummaryService.runWithholdingPlan(payload);
        sendJson(res, plan);
      } catch (err) {
        if (err instanceof Error) {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        throw err;
      }
    }),
  );

  return router;
}
