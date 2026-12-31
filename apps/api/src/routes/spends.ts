import type { Response } from 'express';
import { Router } from 'express';
import type {
  AppConfig,
  SpendPeriod,
  SpendRuleCondition,
  SpendRuleConditionsOp,
  WealthOwnerScope,
} from '@w2fu/shared';
import { SecretCryptoError } from '../crypto-secrets.js';
import {
  ActualBudgetUpstreamError,
  ActualBudgetValidationError,
} from '../spends/actual-budget-client.js';
import { SpendsServiceError } from '../spends/spends-service.js';
import {
  type AppContext,
  parseOptionalDate,
  parsePosInt,
  readJsonBody,
  sanitizeLogMessage,
  sendJson,
  wrapAsync,
} from './context.js';

const ALLOWED_OWNER_SCOPES = new Set<WealthOwnerScope>(['overall', 'user', 'spouse', 'joint']);
const ALLOWED_SPEND_PERIODS = new Set<SpendPeriod>(['1M', '3M', 'YTD', '1Y']);
const ALLOWED_CUSTOM_FIELDS = new Set<string>([
  'payee',
  'description',
  'notes',
  'payee_or_description',
  'mcc',
  'amount_cents',
  'amount',
]);
const ALLOWED_CUSTOM_OPS = new Set<string>([
  'contains',
  'doesNotContain',
  'is',
  'isNot',
  'starts_with',
  'gt',
  'gte',
  'lt',
  'lte',
]);
const MAX_SEARCH_LEN = 200;
const MAX_LABEL_LEN = 120;
const MAX_URL_LEN = 500;
const MAX_PASSWORD_LEN = 512;

function getSingleQueryString(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new SpendsServiceError(`${fieldName} must be a single string query parameter`, 400);
  }
  return raw;
}

function parseBoolQuery(raw: unknown, defaultVal: boolean, fieldName: string): boolean {
  const str = getSingleQueryString(raw, fieldName);
  if (str === undefined || str.trim() === '') return defaultVal;
  const lowered = str.trim().toLowerCase();
  if (lowered === '1' || lowered === 'true') return true;
  if (lowered === '0' || lowered === 'false') return false;
  throw new SpendsServiceError(`${fieldName} must be a boolean (0/1/true/false)`, 400);
}

function parseOwnerQuery(raw: unknown): WealthOwnerScope {
  const str = getSingleQueryString(raw, 'owner');
  if (str === undefined || str.trim() === '') return 'overall';
  const normalized = str.trim().toLowerCase() as WealthOwnerScope;
  if (!ALLOWED_OWNER_SCOPES.has(normalized)) {
    throw new SpendsServiceError('Invalid owner scope', 400);
  }
  return normalized;
}

function parsePeriodQuery(raw: unknown): SpendPeriod {
  const str = getSingleQueryString(raw, 'period');
  if (str === undefined || str.trim() === '') return '3M';
  const normalized = str.trim().toUpperCase() as SpendPeriod;
  if (!ALLOWED_SPEND_PERIODS.has(normalized)) {
    throw new SpendsServiceError('Invalid spend period (allowed: 1M, 3M, YTD, 1Y)', 400);
  }
  return normalized;
}

function parseCategoryFilterQuery(raw: unknown): number | 'uncategorized' | null {
  const str = getSingleQueryString(raw, 'category_id');
  if (str === undefined || str.trim() === '') return null;
  const trimmed = str.trim().toLowerCase();
  if (trimmed === 'uncategorized') return 'uncategorized';
  const id = parsePosInt(trimmed);
  if (id === null) {
    throw new SpendsServiceError('Invalid category_id filter', 400);
  }
  return id;
}

function parseLimitOffset(
  rawLimit: unknown,
  rawOffset: unknown,
): { limit: number; offset: number } {
  let limit = 50;
  let offset = 0;
  const limStr = getSingleQueryString(rawLimit, 'limit');
  if (limStr !== undefined && limStr.trim() !== '') {
    if (!/^\d+$/.test(limStr.trim())) {
      throw new SpendsServiceError('limit must be an integer between 1 and 200', 400);
    }
    const n = Number(limStr.trim());
    if (!Number.isSafeInteger(n) || n < 1 || n > 200) {
      throw new SpendsServiceError('limit must be an integer between 1 and 200', 400);
    }
    limit = n;
  }
  const offStr = getSingleQueryString(rawOffset, 'offset');
  if (offStr !== undefined && offStr.trim() !== '') {
    if (!/^\d+$/.test(offStr.trim())) {
      throw new SpendsServiceError('offset must be a non-negative integer', 400);
    }
    const n = Number(offStr.trim());
    if (!Number.isSafeInteger(n) || n < 0 || n > 100_000) {
      throw new SpendsServiceError('offset must be a non-negative integer', 400);
    }
    offset = n;
  }
  return { limit, offset };
}

function validateCustomConditions(raw: unknown): SpendRuleCondition[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) {
    throw new SpendsServiceError('conditions must be a non-empty array (max 10)', 400);
  }
  const out: SpendRuleCondition[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new SpendsServiceError('Each condition must be an object', 400);
    }
    const rec = item as Record<string, unknown>;
    const field = typeof rec.field === 'string' ? rec.field.trim() : '';
    const op = typeof rec.op === 'string' ? rec.op.trim() : '';
    if (!ALLOWED_CUSTOM_FIELDS.has(field)) {
      throw new SpendsServiceError(`Unsupported rule condition field: ${field}`, 400);
    }
    if (!ALLOWED_CUSTOM_OPS.has(op)) {
      throw new SpendsServiceError(`Unsupported rule condition operator: ${op}`, 400);
    }
    if (field === 'amount_cents' || field === 'amount') {
      const num = typeof rec.value === 'number' ? rec.value : Number(rec.value);
      if (!Number.isFinite(num)) {
        throw new SpendsServiceError('Amount condition value must be numeric', 400);
      }
      out.push({ field, op, value: Math.trunc(num) });
    } else {
      const val = typeof rec.value === 'string' ? rec.value.trim() : '';
      if (!val || val.length > 120) {
        throw new SpendsServiceError('Condition value must be a string (1..120 chars)', 400);
      }
      out.push({ field, op, value: val });
    }
  }
  return out;
}

function handleSpendsError(err: unknown, res: Response, config: AppConfig): boolean {
  if (err instanceof SpendsServiceError) {
    sendJson(res, { error: sanitizeLogMessage(err.message, config) }, err.statusCode);
    return true;
  }
  if (err instanceof ActualBudgetValidationError) {
    sendJson(res, { error: sanitizeLogMessage(err.message, config) }, 400);
    return true;
  }
  if (err instanceof ActualBudgetUpstreamError) {
    sendJson(res, { error: sanitizeLogMessage(err.message, config) }, 502);
    return true;
  }
  if (err instanceof SecretCryptoError) {
    sendJson(res, { error: sanitizeLogMessage(err.message, config) }, 503);
    return true;
  }
  return false;
}

export function createSpendsRouter(ctx: AppContext): Router {
  const router = Router();

  const requireSpendsService = () => {
    if (!ctx.spendsService) {
      throw new SpendsServiceError('Spends service is not configured', 503);
    }
    return ctx.spendsService;
  };

  // GET /api/spends/overview
  router.get(
    '/api/spends/overview',
    wrapAsync(async (req, res) => {
      try {
        const svc = requireSpendsService();
        const owner = parseOwnerQuery(req.query.owner);
        const includeHalfJoint = parseBoolQuery(
          req.query.include_half_joint,
          false,
          'include_half_joint',
        );
        const period = parsePeriodQuery(req.query.period);
        const rawAsOf = getSingleQueryString(req.query.as_of, 'as_of');
        let asOfDate: string | undefined;
        if (rawAsOf !== undefined && rawAsOf.trim() !== '') {
          try {
            asOfDate = parseOptionalDate(rawAsOf) ?? undefined;
          } catch (e) {
            throw new SpendsServiceError(
              e instanceof Error ? e.message : 'Invalid as_of date',
              400,
            );
          }
        }
        const overview = await svc.getOverview({
          owner,
          includeHalfJoint,
          period,
          asOfDate,
        });
        sendJson(res, overview);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // GET /api/spends/transactions
  router.get(
    '/api/spends/transactions',
    wrapAsync(async (req, res) => {
      try {
        const svc = requireSpendsService();
        const owner = parseOwnerQuery(req.query.owner);
        const includeHalfJoint = parseBoolQuery(
          req.query.include_half_joint,
          false,
          'include_half_joint',
        );
        const period = parsePeriodQuery(req.query.period);
        const categoryId = parseCategoryFilterQuery(req.query.category_id);
        const rawQ = getSingleQueryString(req.query.q, 'q') ?? '';
        if (rawQ.length > MAX_SEARCH_LEN) {
          throw new SpendsServiceError(`Search query must be <= ${MAX_SEARCH_LEN} chars`, 400);
        }
        const { limit, offset } = parseLimitOffset(req.query.limit, req.query.offset);
        const rawAsOf = getSingleQueryString(req.query.as_of, 'as_of');
        let asOfDate: string | undefined;
        if (rawAsOf !== undefined && rawAsOf.trim() !== '') {
          try {
            asOfDate = parseOptionalDate(rawAsOf) ?? undefined;
          } catch (e) {
            throw new SpendsServiceError(
              e instanceof Error ? e.message : 'Invalid as_of date',
              400,
            );
          }
        }
        const data = await svc.getTransactions({
          owner,
          includeHalfJoint,
          period,
          asOfDate,
          categoryId,
          q: rawQ,
          limit,
          offset,
        });
        sendJson(res, data);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // POST /api/spends/transactions/:id/category
  router.post(
    '/api/spends/transactions/:id/category',
    wrapAsync(async (req, res) => {
      const txId = parsePosInt(req.params.id);
      if (txId === null) {
        sendJson(res, { error: 'Invalid transaction ID' }, 400);
        return;
      }
      const body = await readJsonBody(req, res);
      if (!body) return;

      try {
        const svc = requireSpendsService();
        const resetToAuto = Boolean(body.reset_to_auto);
        let categoryId: number | null = null;
        if (!resetToAuto) {
          if (body.category_id === null || body.category_id === undefined) {
            categoryId = null;
          } else if (
            typeof body.category_id === 'number' &&
            Number.isSafeInteger(body.category_id) &&
            body.category_id > 0
          ) {
            categoryId = body.category_id;
          } else {
            throw new SpendsServiceError('category_id must be a positive integer or null', 400);
          }
        }

        let createRule: { matchText: string } | null = null;
        if (body.create_rule !== undefined && body.create_rule !== null) {
          if (typeof body.create_rule !== 'object' || Array.isArray(body.create_rule)) {
            throw new SpendsServiceError('create_rule must be an object', 400);
          }
          const rec = body.create_rule as Record<string, unknown>;
          if (typeof rec.match_text !== 'string' || !rec.match_text.trim()) {
            throw new SpendsServiceError('create_rule.match_text is required', 400);
          }
          createRule = { matchText: rec.match_text };
        }

        const result = await svc.updateTransactionCategory(txId, {
          categoryId,
          resetToAuto,
          createRule,
        });
        sendJson(res, result);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // GET /api/spends/categories
  router.get(
    '/api/spends/categories',
    wrapAsync(async (req, res) => {
      try {
        const svc = requireSpendsService();
        const includeHidden = parseBoolQuery(req.query.include_hidden, false, 'include_hidden');
        const includeIncome = parseBoolQuery(req.query.include_income, false, 'include_income');
        const data = await svc.listCategories({ includeHidden, includeIncome });
        sendJson(res, data);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // POST /api/spends/categories
  router.post(
    '/api/spends/categories',
    wrapAsync(async (req, res) => {
      const body = await readJsonBody(req, res);
      if (!body) return;

      try {
        const svc = requireSpendsService();
        if (typeof body.name !== 'string' || !body.name.trim()) {
          throw new SpendsServiceError('Category name is required', 400);
        }
        const groupName = typeof body.group_name === 'string' ? body.group_name : undefined;
        const color = typeof body.color === 'string' ? body.color : undefined;
        const category = await svc.createCategory({
          name: body.name,
          groupName,
          color,
        });
        sendJson(res, { category }, 201);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // GET /api/spends/rules
  router.get(
    '/api/spends/rules',
    wrapAsync(async (_req, res) => {
      try {
        const svc = requireSpendsService();
        const data = await svc.listRules();
        sendJson(res, data);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // POST /api/spends/rules
  router.post(
    '/api/spends/rules',
    wrapAsync(async (req, res) => {
      const body = await readJsonBody(req, res);
      if (!body) return;

      try {
        const svc = requireSpendsService();
        if (
          typeof body.target_category_id !== 'number' ||
          !Number.isSafeInteger(body.target_category_id) ||
          body.target_category_id <= 0
        ) {
          throw new SpendsServiceError('target_category_id must be a positive integer', 400);
        }
        let conditionsOp: SpendRuleConditionsOp = 'and';
        if (body.conditions_op !== undefined && body.conditions_op !== null) {
          if (body.conditions_op !== 'and' && body.conditions_op !== 'or') {
            throw new SpendsServiceError('conditions_op must be "and" or "or"', 400);
          }
          conditionsOp = body.conditions_op;
        }
        // Convenience shorthand: `{ match_text, target_category_id }` OR full `{ conditions, target_category_id }`
        let conditions: SpendRuleCondition[];
        if (typeof body.match_text === 'string' && body.match_text.trim()) {
          const text = body.match_text.trim();
          if (text.length < 2 || text.length > 120) {
            throw new SpendsServiceError('match_text must be between 2 and 120 characters', 400);
          }
          conditions = [{ field: 'payee_or_description', op: 'contains', value: text }];
        } else {
          conditions = validateCustomConditions(body.conditions);
        }

        const priority =
          typeof body.priority === 'number' && Number.isSafeInteger(body.priority)
            ? Math.max(0, Math.min(10_000, body.priority))
            : 100;
        const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
        const applyNow = body.apply_now === undefined ? true : Boolean(body.apply_now);

        const result = await svc.createCustomRule({
          conditionsOp,
          conditions,
          targetCategoryId: body.target_category_id,
          priority,
          enabled,
          applyNow,
        });
        sendJson(res, result, 201);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // POST /api/spends/rules/:id/delete
  router.post(
    '/api/spends/rules/:id/delete',
    wrapAsync(async (req, res) => {
      const ruleId = parsePosInt(req.params.id);
      if (ruleId === null) {
        sendJson(res, { error: 'Invalid rule ID' }, 400);
        return;
      }
      try {
        const svc = requireSpendsService();
        const result = await svc.deleteCustomRule(ruleId);
        sendJson(res, result);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // POST /api/spends/recategorize
  router.post(
    '/api/spends/recategorize',
    wrapAsync(async (_req, res) => {
      try {
        const svc = requireSpendsService();
        const result = await svc.recategorizeAllUnlocked();
        sendJson(res, result);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // GET /api/spends/actual/config
  router.get(
    '/api/spends/actual/config',
    wrapAsync(async (_req, res) => {
      try {
        const svc = requireSpendsService();
        const data = await svc.getActualConfig();
        sendJson(res, data);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // POST /api/spends/actual/config
  router.post(
    '/api/spends/actual/config',
    wrapAsync(async (req, res) => {
      const body = await readJsonBody(req, res);
      if (!body) return;

      try {
        const svc = requireSpendsService();
        if (
          typeof body.server_url !== 'string' ||
          body.server_url.trim().length === 0 ||
          body.server_url.length > MAX_URL_LEN
        ) {
          throw new SpendsServiceError('server_url is required', 400);
        }
        if (typeof body.budget_sync_id !== 'string' || body.budget_sync_id.trim().length === 0) {
          throw new SpendsServiceError('budget_sync_id is required', 400);
        }
        const label =
          typeof body.label === 'string' && body.label.trim()
            ? body.label.trim().slice(0, MAX_LABEL_LEN)
            : undefined;
        let serverPassword: string | undefined;
        if (body.server_password !== undefined && body.server_password !== null) {
          if (
            typeof body.server_password !== 'string' ||
            body.server_password.length > MAX_PASSWORD_LEN
          ) {
            throw new SpendsServiceError('Invalid server_password', 400);
          }
          serverPassword = body.server_password;
        }
        let encryptionPassword: string | null | undefined;
        if (body.encryption_password !== undefined) {
          if (body.encryption_password === null) {
            encryptionPassword = null;
          } else if (
            typeof body.encryption_password === 'string' &&
            body.encryption_password.length <= MAX_PASSWORD_LEN
          ) {
            encryptionPassword = body.encryption_password;
          } else {
            throw new SpendsServiceError('Invalid encryption_password', 400);
          }
        }

        const connection = await svc.saveActualConfig({
          label,
          serverUrl: body.server_url,
          serverPassword,
          budgetSyncId: body.budget_sync_id,
          encryptionPassword,
        });

        if (body.sync_now === true) {
          const syncResult = await svc.syncActualRules();
          sendJson(res, { connection: syncResult.connection, sync_result: syncResult });
          return;
        }

        sendJson(res, { connection });
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // POST /api/spends/actual/sync
  router.post(
    '/api/spends/actual/sync',
    wrapAsync(async (_req, res) => {
      try {
        const svc = requireSpendsService();
        const result = await svc.syncActualRules();
        sendJson(res, result);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  // POST /api/spends/actual/delete
  router.post(
    '/api/spends/actual/delete',
    wrapAsync(async (_req, res) => {
      try {
        const svc = requireSpendsService();
        const result = await svc.deleteActualConnection();
        sendJson(res, result);
      } catch (err) {
        if (!handleSpendsError(err, res, ctx.config)) throw err;
      }
    }),
  );

  return router;
}
