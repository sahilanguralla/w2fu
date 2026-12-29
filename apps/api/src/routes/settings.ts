import { Router } from 'express';
import type { DocumentRecord, OwnerRole, RsuGrantRecord, TaxWrapper } from '@w2fu/shared';
import {
  ALL_STATE_CODES,
  DEFAULT_HOUSEHOLD_SETTINGS,
  normalizeStateCode,
  resolveActiveStates,
  STATE_CATALOG,
  validateHouseholdSettingsPayload,
} from '../state-registry.js';
import { type AppContext, parsePosInt, readJsonBody, sendJson, wrapAsync } from './context.js';

const ALLOWED_OWNERS = new Set<string>(['user', 'spouse', 'joint']);
const ALLOWED_WRAPPERS = new Set<string>([
  'taxable',
  'hsa',
  'tax_deferred_401k_ira',
  'roth',
  '529',
  'credit_card',
  'real_estate',
  'loan_mortgage',
  'other_asset',
  'other_liability',
]);

function collectRepoDetectedStates(docs: DocumentRecord[], grants: RsuGrantRecord[]): string[] {
  const detected = new Set<string>();
  for (const d of docs) {
    const dmeta = d.parse_metadata_json;
    if (dmeta && typeof dmeta === 'object' && !Array.isArray(dmeta)) {
      const rawStates = dmeta.detected_states;
      if (Array.isArray(rawStates)) {
        for (const stRaw of rawStates) {
          const norm = normalizeStateCode(stRaw);
          if (norm) detected.add(norm);
        }
      }
    }
  }
  for (const g of grants) {
    if ((g.ny_workdays ?? 0) > 0 || Number(g.ny_allocation_pct || 0) > 0) {
      detected.add('NY');
    }
    const allocs = g.state_allocations_json;
    if (allocs && typeof allocs === 'object' && !Array.isArray(allocs)) {
      for (const [rawSt, pct] of Object.entries(allocs)) {
        if (Number(pct || 0) > 0) {
          const norm = normalizeStateCode(rawSt);
          if (norm) detected.add(norm);
        }
      }
    }
  }
  return Array.from(detected).sort();
}

export function createSettingsRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    '/api/accounts',
    wrapAsync(async (_req, res) => {
      const accounts = await ctx.db.listAccounts({ activeOnly: false });
      sendJson(res, { accounts });
    }),
  );

  router.post(
    '/api/accounts',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const institution = String(payload.institution ?? '').trim();
      const accountLabel = String(payload.account_label ?? '').trim();
      const owner = String(payload.owner ?? 'joint').trim();
      const taxWrapper = String(payload.tax_wrapper ?? 'taxable').trim();

      if (!institution || !accountLabel) {
        sendJson(res, { error: 'institution and account_label are required' }, 400);
        return;
      }
      if (!ALLOWED_OWNERS.has(owner) || !ALLOWED_WRAPPERS.has(taxWrapper)) {
        sendJson(res, { error: 'Invalid owner or tax_wrapper' }, 400);
        return;
      }

      const assumptions = payload.assumptions_json ?? {};
      if (!assumptions || typeof assumptions !== 'object' || Array.isArray(assumptions)) {
        sendJson(res, { error: 'assumptions_json must be an object' }, 400);
        return;
      }

      const acct = await ctx.db.upsertAccount({
        institution,
        account_label: accountLabel,
        account_last4: String(payload.account_last4 ?? '')
          .trim()
          .slice(0, 12),
        owner: owner as OwnerRole,
        tax_wrapper: taxWrapper as TaxWrapper,
        plan_number: String(payload.plan_number ?? '')
          .trim()
          .slice(0, 24),
        assumptions_json: assumptions as Record<string, unknown>,
      });
      sendJson(res, { account: acct });
    }),
  );

  router.post(
    '/api/accounts/:account_id/update',
    wrapAsync(async (req, res) => {
      const accountId = parsePosInt(req.params.account_id);
      if (accountId === null) {
        sendJson(res, { error: 'Invalid account ID' }, 400);
        return;
      }
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const { owner } = payload;
      if (owner !== undefined && owner !== null && !ALLOWED_OWNERS.has(String(owner))) {
        sendJson(res, { error: 'Invalid owner' }, 400);
        return;
      }
      const taxWrapper = payload.tax_wrapper;
      if (
        taxWrapper !== undefined &&
        taxWrapper !== null &&
        !ALLOWED_WRAPPERS.has(String(taxWrapper))
      ) {
        sendJson(res, { error: 'Invalid tax_wrapper' }, 400);
        return;
      }
      const assumptions = payload.assumptions_json;
      if (
        assumptions !== undefined &&
        assumptions !== null &&
        (typeof assumptions !== 'object' || Array.isArray(assumptions))
      ) {
        sendJson(res, { error: 'assumptions_json must be an object' }, 400);
        return;
      }

      const updated = await ctx.db.updateAccount(accountId, {
        account_label: typeof payload.account_label === 'string' ? payload.account_label : null,
        owner: (owner as OwnerRole | null | undefined) ?? null,
        tax_wrapper: (taxWrapper as TaxWrapper | null | undefined) ?? null,
        assumptions_json: (assumptions as Record<string, unknown> | null | undefined) ?? null,
        is_active: typeof payload.is_active === 'boolean' ? payload.is_active : null,
      });
      if (!updated) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }
      sendJson(res, { account: updated });
    }),
  );

  router.get(
    '/api/label-mappings',
    wrapAsync(async (req, res) => {
      const instRaw = typeof req.query.institution === 'string' ? req.query.institution.trim() : '';
      const mappings = await ctx.db.listLabelMappings(instRaw || null);
      sendJson(res, { label_mappings: mappings });
    }),
  );

  router.post(
    '/api/label-mappings',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const inst = String(payload.institution ?? '').trim();
      const rawLabel = String(payload.raw_label ?? '').trim();
      const mappedCat = String(payload.mapped_category ?? '').trim();
      if (!inst || !rawLabel || !mappedCat) {
        sendJson(res, { error: 'institution, raw_label, and mapped_category are required' }, 400);
        return;
      }

      const mapping = await ctx.db.upsertLabelMapping({
        institution: inst,
        raw_label: rawLabel,
        mapped_category: mappedCat,
        taxable_fed: Boolean(payload.taxable_fed ?? true),
        taxable_ca: Boolean(payload.taxable_ca ?? true),
        taxable_ny: Boolean(payload.taxable_ny ?? false),
        taxable_fica: Boolean(payload.taxable_fica ?? false),
        explanation: String(payload.explanation ?? ''),
      });
      sendJson(res, { label_mapping: mapping });
    }),
  );

  router.get(
    '/api/settings/household',
    wrapAsync(async (_req, res) => {
      const settings =
        typeof ctx.db.getHouseholdSettings === 'function'
          ? await ctx.db.getHouseholdSettings()
          : structuredClone(DEFAULT_HOUSEHOLD_SETTINGS);
      const docs = await ctx.db.listDocuments({ includeArchived: false });
      const grants = typeof ctx.db.listRsuGrants === 'function' ? await ctx.db.listRsuGrants() : [];
      const detected = collectRepoDetectedStates(docs, grants);
      const resolution = resolveActiveStates({
        detectedStates: detected,
        stateSettings: settings.state_settings,
      });
      sendJson(res, {
        settings,
        state_catalog: ALL_STATE_CODES.map((k) => STATE_CATALOG[k]),
        ...resolution,
      });
    }),
  );

  router.post(
    '/api/settings/household',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const rawSettings = payload.settings ?? payload;
      let validated;
      try {
        validated = validateHouseholdSettingsPayload(rawSettings);
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid household settings' },
          400,
        );
        return;
      }

      const saved =
        typeof ctx.db.saveHouseholdSettings === 'function'
          ? await ctx.db.saveHouseholdSettings(validated)
          : validated;
      const docs = await ctx.db.listDocuments({ includeArchived: false });
      const grants = typeof ctx.db.listRsuGrants === 'function' ? await ctx.db.listRsuGrants() : [];
      const detected = collectRepoDetectedStates(docs, grants);
      const resolution = resolveActiveStates({
        detectedStates: detected,
        stateSettings: saved.state_settings,
      });
      sendJson(res, {
        settings: saved,
        state_catalog: ALL_STATE_CODES.map((k) => STATE_CATALOG[k]),
        ...resolution,
      });
    }),
  );

  return router;
}
