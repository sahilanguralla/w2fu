import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type {
  AccountKind,
  AccountSubtype,
  DocumentRecord,
  OwnerRole,
  RsuBalanceMode,
  RsuGrantRecord,
  SourcePriority,
  TaxWrapper,
} from '@w2fu/shared';
import {
  ALLOWED_ACCOUNT_KINDS,
  ALLOWED_ACCOUNT_SUBTYPES,
  ALLOWED_OWNERS,
  ALLOWED_RSU_BALANCE_MODES,
  ALLOWED_WRAPPERS,
  applyPostAccountUpdateEffects,
  buildAccountManagementSummaries,
  inferDefaultAccountKind,
  inferDefaultAccountSubtype,
  normalizeSignedBalanceCents,
  parseAccountCurrency,
  parseBoundedAccountText,
  resolveLockstepPriority,
  stripReservedAccountAssumptions,
} from '../account-management.js';
import {
  ALL_STATE_CODES,
  DEFAULT_HOUSEHOLD_SETTINGS,
  normalizeStateCode,
  resolveActiveStates,
  STATE_CATALOG,
  validateHouseholdSettingsPayload,
} from '../state-registry.js';
import { AccountRestoreConflictError } from '../types/db.js';
import { detectAddonCardSuggestions } from '../wealth/addon-card-dedup.js';
import {
  type AppContext,
  parseOptionalDate,
  parsePosInt,
  readJsonBody,
  sendJson,
  wrapAsync,
} from './context.js';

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
    wrapAsync(async (req, res) => {
      const includeArchived =
        req.query.include_archived === '1' || req.query.include_archived === 'true';
      const withSummaries = req.query.with_summaries === '1' || req.query.with_summaries === 'true';
      const accounts = await ctx.db.listAccounts({
        activeOnly: true,
        includeArchived,
      });
      if (withSummaries) {
        const summariesById = await buildAccountManagementSummaries(ctx.db, accounts);
        const addonCardSuggestions = await detectAddonCardSuggestions(ctx.db, accounts);
        sendJson(res, {
          accounts,
          summaries_by_id: summariesById,
          addon_card_suggestions: addonCardSuggestions,
        });
        return;
      }
      sendJson(res, { accounts });
    }),
  );

  router.post(
    '/api/accounts',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const hasWealthPayload =
        payload.source_kind === 'manual' ||
        'account_kind' in payload ||
        'account_subtype' in payload ||
        'currency' in payload ||
        'include_in_net_worth' in payload ||
        'initial_balance_cents' in payload ||
        'balance_date' in payload;

      let institution: string;
      let accountLabel: string;
      let accountLast4: string;
      let planNumber: string;
      try {
        institution = parseBoundedAccountText(payload.institution, 'institution', 120, {
          required: true,
        });
        accountLabel = parseBoundedAccountText(payload.account_label, 'account_label', 160, {
          required: true,
        });
        accountLast4 = parseBoundedAccountText(payload.account_last4, 'account_last4', 12);
        planNumber = parseBoundedAccountText(payload.plan_number, 'plan_number', 24);
      } catch (err) {
        sendJson(res, { error: err instanceof Error ? err.message : 'Invalid account input' }, 400);
        return;
      }

      const ownerRaw = String(payload.owner ?? 'joint').trim();
      const taxWrapperRaw = String(payload.tax_wrapper ?? 'taxable').trim();
      if (
        !ALLOWED_OWNERS.has(ownerRaw as OwnerRole) ||
        !ALLOWED_WRAPPERS.has(taxWrapperRaw as TaxWrapper)
      ) {
        sendJson(res, { error: 'Invalid owner or tax_wrapper' }, 400);
        return;
      }
      const owner = ownerRaw as OwnerRole;
      const taxWrapper = taxWrapperRaw as TaxWrapper;

      const rawAssumptions = payload.assumptions_json ?? {};
      if (!rawAssumptions || typeof rawAssumptions !== 'object' || Array.isArray(rawAssumptions)) {
        sendJson(res, { error: 'assumptions_json must be an object' }, 400);
        return;
      }
      const assumptions = stripReservedAccountAssumptions(
        rawAssumptions as Record<string, unknown>,
      );

      if (!hasWealthPayload) {
        const acct = await ctx.db.upsertAccount({
          institution,
          account_label: accountLabel,
          account_last4: accountLast4,
          owner,
          tax_wrapper: taxWrapper,
          plan_number: planNumber,
          assumptions_json: assumptions,
        });
        sendJson(res, { account: acct });
        return;
      }

      let accountKind: AccountKind;
      let accountSubtype: AccountSubtype;
      let rsuBalanceMode: RsuBalanceMode = 'full_balance';
      let currency: string;
      let includeInNetWorth = true;
      let initialBalanceCents: number | null = null;
      let balanceDate: string | null = null;

      try {
        if (payload.account_kind !== undefined && payload.account_kind !== null) {
          const kindStr = String(payload.account_kind).trim();
          if (!ALLOWED_ACCOUNT_KINDS.has(kindStr as AccountKind)) {
            throw new Error('account_kind must be asset or liability');
          }
          accountKind = kindStr as AccountKind;
        } else {
          accountKind = inferDefaultAccountKind(taxWrapper);
        }

        if (payload.account_subtype !== undefined && payload.account_subtype !== null) {
          const subtypeStr = String(payload.account_subtype).trim();
          if (!ALLOWED_ACCOUNT_SUBTYPES.has(subtypeStr as AccountSubtype)) {
            throw new Error('Invalid account_subtype');
          }
          accountSubtype = subtypeStr as AccountSubtype;
        } else {
          accountSubtype = inferDefaultAccountSubtype(taxWrapper);
        }

        if (payload.rsu_balance_mode !== undefined && payload.rsu_balance_mode !== null) {
          const modeStr = String(payload.rsu_balance_mode).trim();
          if (!ALLOWED_RSU_BALANCE_MODES.has(modeStr as RsuBalanceMode)) {
            throw new Error('Invalid rsu_balance_mode');
          }
          rsuBalanceMode = modeStr as RsuBalanceMode;
        } else if (accountSubtype === 'rsu_vesting') {
          rsuBalanceMode = 'exclude_unvested';
        }

        currency = parseAccountCurrency(payload.currency, 'USD');

        if (payload.include_in_net_worth !== undefined && payload.include_in_net_worth !== null) {
          if (typeof payload.include_in_net_worth !== 'boolean') {
            throw new Error('include_in_net_worth must be a boolean');
          }
          includeInNetWorth = payload.include_in_net_worth;
        }

        if (payload.initial_balance_cents !== undefined && payload.initial_balance_cents !== null) {
          if (
            typeof payload.initial_balance_cents !== 'number' ||
            !Number.isSafeInteger(payload.initial_balance_cents)
          ) {
            throw new Error('initial_balance_cents must be an integer');
          }
          initialBalanceCents = normalizeSignedBalanceCents(
            payload.initial_balance_cents,
            accountKind,
          );
        }

        balanceDate =
          parseOptionalDate(payload.balance_date) ??
          (initialBalanceCents !== null ? new Date().toISOString().slice(0, 10) : null);
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid account payload' },
          400,
        );
        return;
      }

      // Collision check on non-empty last4 or plan_number: reject active or user-archived
      // collisions with 409, while bypassing merged duplicate stubs via synthetic disambiguator.
      let disambiguator = '';
      if (!accountLast4 && !planNumber) {
        disambiguator = `manual:${randomUUID()}`;
      } else {
        const allExisting = await ctx.db.listAccounts({ activeOnly: false });
        const instLower = institution.toLowerCase();
        const matches = allExisting.filter(
          (acc) =>
            acc.institution.trim().toLowerCase() === instLower &&
            acc.account_last4 === accountLast4 &&
            acc.owner === owner &&
            acc.plan_number === planNumber,
        );
        const activeMatch = matches.find((acc) => acc.is_active);
        if (activeMatch) {
          sendJson(
            res,
            { error: 'An active account with that institution, last 4, and owner already exists' },
            409,
          );
          return;
        }
        const archivedMatch = matches.find(
          (acc) =>
            !acc.is_active &&
            acc.assumptions_json?.archived_reason === 'user' &&
            (acc.assumptions_json?.merged_into_account_id === undefined ||
              acc.assumptions_json?.merged_into_account_id === null),
        );
        if (archivedMatch) {
          sendJson(
            res,
            {
              error:
                'A removed account with that institution and last 4 exists. Enable "Show removed" to restore it.',
            },
            409,
          );
          return;
        }
        if (matches.some((acc) => (acc.disambiguator ?? '') === '')) {
          disambiguator = `manual:${randomUUID()}`;
        }
      }

      const defaultPriority: SourcePriority =
        initialBalanceCents !== null ? 'manual_only' : 'snaptrade_first';

      const acct = await ctx.db.upsertAccount({
        institution,
        account_label: accountLabel,
        account_last4: accountLast4,
        owner,
        tax_wrapper: taxWrapper,
        plan_number: planNumber,
        disambiguator,
        assumptions_json: assumptions,
        account_kind: accountKind,
        account_subtype: accountSubtype,
        rsu_balance_mode: rsuBalanceMode,
        source_kind: 'manual',
        include_in_net_worth: includeInNetWorth,
        currency,
        balance_source_priority: defaultPriority,
        holdings_source_priority: defaultPriority,
        transactions_source_priority: defaultPriority,
        is_active: true,
      });

      let snapshot = null;
      if (initialBalanceCents !== null && balanceDate !== null) {
        snapshot = await ctx.db.upsertWealthBalanceSnapshot({
          account_id: acct.id,
          snapshot_date: balanceDate,
          balance_cents: initialBalanceCents,
          available_balance_cents: null,
          source: 'manual',
        });
      }

      sendJson(res, { account: acct, snapshot });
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

      const existing = await ctx.db.getAccount(accountId);
      if (!existing) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }

      let accountLabel: string | null = null;
      let owner: OwnerRole | null = null;
      let taxWrapper: TaxWrapper | null = null;
      let planNumber: string | null = null;
      let accountKind: AccountKind | null = null;
      let accountSubtype: AccountSubtype | null = null;
      let rsuBalanceMode: RsuBalanceMode | null = null;
      let includeInNetWorth: boolean | null = null;
      let nextAssumptions: Record<string, unknown> | null = null;
      let lockstepPriority: SourcePriority | null = null;
      let parentAccountId: number | null | undefined;

      if (payload.is_active === true && !existing.is_active) {
        const prevMeta =
          existing.assumptions_json && typeof existing.assumptions_json === 'object'
            ? existing.assumptions_json
            : {};
        if (
          (prevMeta.merged_into_account_id !== undefined &&
            prevMeta.merged_into_account_id !== null) ||
          prevMeta.archived_reason !== 'user'
        ) {
          sendJson(res, { error: 'Merged or legacy inactive accounts cannot be reactivated' }, 409);
          return;
        }
      }

      try {
        if ('parent_account_id' in payload) {
          if (
            payload.parent_account_id !== null &&
            (!Number.isSafeInteger(payload.parent_account_id) ||
              Number(payload.parent_account_id) <= 0)
          )
            throw new Error('parent_account_id must be a positive integer or null');
          parentAccountId = payload.parent_account_id as number | null;
        }
        if (payload.account_label !== undefined && payload.account_label !== null) {
          accountLabel = parseBoundedAccountText(payload.account_label, 'account_label', 160, {
            required: true,
          });
        }
        if (payload.owner !== undefined && payload.owner !== null) {
          const ownerStr = String(payload.owner).trim();
          if (!ALLOWED_OWNERS.has(ownerStr as OwnerRole)) {
            throw new Error('Invalid owner');
          }
          owner = ownerStr as OwnerRole;
        }
        if (payload.tax_wrapper !== undefined && payload.tax_wrapper !== null) {
          const wrapperStr = String(payload.tax_wrapper).trim();
          if (!ALLOWED_WRAPPERS.has(wrapperStr as TaxWrapper)) {
            throw new Error('Invalid tax_wrapper');
          }
          taxWrapper = wrapperStr as TaxWrapper;
        }
        if (payload.plan_number !== undefined && payload.plan_number !== null) {
          planNumber = parseBoundedAccountText(payload.plan_number, 'plan_number', 24);
        }
        if (payload.account_kind !== undefined && payload.account_kind !== null) {
          const kindStr = String(payload.account_kind).trim();
          if (!ALLOWED_ACCOUNT_KINDS.has(kindStr as AccountKind)) {
            throw new Error('Invalid account_kind');
          }
          accountKind = kindStr as AccountKind;
        }
        if (payload.account_subtype !== undefined && payload.account_subtype !== null) {
          const subtypeStr = String(payload.account_subtype).trim();
          if (!ALLOWED_ACCOUNT_SUBTYPES.has(subtypeStr as AccountSubtype)) {
            throw new Error('Invalid account_subtype');
          }
          accountSubtype = subtypeStr as AccountSubtype;
        }
        if (payload.rsu_balance_mode !== undefined && payload.rsu_balance_mode !== null) {
          const modeStr = String(payload.rsu_balance_mode).trim();
          if (!ALLOWED_RSU_BALANCE_MODES.has(modeStr as RsuBalanceMode)) {
            throw new Error('Invalid rsu_balance_mode');
          }
          rsuBalanceMode = modeStr as RsuBalanceMode;
        }
        if (payload.include_in_net_worth !== undefined && payload.include_in_net_worth !== null) {
          if (typeof payload.include_in_net_worth !== 'boolean') {
            throw new Error('include_in_net_worth must be a boolean');
          }
          includeInNetWorth = payload.include_in_net_worth;
        }
        if (rsuBalanceMode === 'exclude_unvested' && includeInNetWorth === null) {
          includeInNetWorth = false;
        }
        if (payload.assumptions_json !== undefined && payload.assumptions_json !== null) {
          if (
            typeof payload.assumptions_json !== 'object' ||
            Array.isArray(payload.assumptions_json)
          ) {
            throw new Error('assumptions_json must be an object');
          }
          const incoming = stripReservedAccountAssumptions(
            payload.assumptions_json as Record<string, unknown>,
          );
          const prev =
            existing.assumptions_json && typeof existing.assumptions_json === 'object'
              ? existing.assumptions_json
              : {};
          // Preserve internal archive/merge metadata keys across user edits
          nextAssumptions = {
            ...incoming,
            ...(prev.archived_at !== undefined ? { archived_at: prev.archived_at } : {}),
            ...(prev.archived_reason !== undefined
              ? { archived_reason: prev.archived_reason }
              : {}),
            ...(prev.merged_into_account_id !== undefined
              ? { merged_into_account_id: prev.merged_into_account_id }
              : {}),
          };
        }
        lockstepPriority = resolveLockstepPriority(payload);
      } catch (err) {
        sendJson(
          res,
          { error: err instanceof Error ? err.message : 'Invalid account update payload' },
          400,
        );
        return;
      }

      let updated;
      try {
        updated = await ctx.db.updateAccount(accountId, {
          account_label: accountLabel,
          owner,
          tax_wrapper: taxWrapper,
          plan_number: planNumber,
          assumptions_json: nextAssumptions,
          is_active: typeof payload.is_active === 'boolean' ? payload.is_active : null,
          account_kind: accountKind,
          account_subtype: accountSubtype,
          rsu_balance_mode: rsuBalanceMode,
          include_in_net_worth: includeInNetWorth,
          balance_source_priority: lockstepPriority,
          holdings_source_priority: lockstepPriority,
          transactions_source_priority: lockstepPriority,
          parent_account_id: parentAccountId,
        });
      } catch (err) {
        const pgCode = (err as { code?: string } | null)?.code;
        if (pgCode === '23505') {
          sendJson(
            res,
            { error: 'An account with that institution, last-4, owner, and plan already exists' },
            409,
          );
          return;
        }
        if (
          err instanceof Error &&
          /primary credit card|Primary card|add-on cards/.test(err.message)
        ) {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        throw err;
      }

      if (!updated) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }

      await applyPostAccountUpdateEffects(ctx.db, existing, updated);
      sendJson(res, { account: updated });
    }),
  );

  router.post(
    '/api/accounts/:account_id/archive',
    wrapAsync(async (req, res) => {
      const accountId = parsePosInt(req.params.account_id);
      if (accountId === null) {
        sendJson(res, { error: 'Invalid account ID' }, 400);
        return;
      }
      const result = await ctx.db.archiveAccount(accountId);
      if (!result) {
        sendJson(res, { error: 'Account not found' }, 404);
        return;
      }
      sendJson(res, result);
    }),
  );

  router.post(
    '/api/accounts/:account_id/restore',
    wrapAsync(async (req, res) => {
      const accountId = parsePosInt(req.params.account_id);
      if (accountId === null) {
        sendJson(res, { error: 'Invalid account ID' }, 400);
        return;
      }
      try {
        const result = await ctx.db.restoreAccount(accountId);
        if (!result) {
          sendJson(res, { error: 'Account not found' }, 404);
          return;
        }
        sendJson(res, result);
      } catch (err) {
        if (err instanceof AccountRestoreConflictError) {
          sendJson(res, { error: err.message }, 409);
          return;
        }
        throw err;
      }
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
