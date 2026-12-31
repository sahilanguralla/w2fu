import { mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import type {
  SpendRuleAction,
  SpendRuleCondition,
  SpendRuleConditionsOp,
  SpendRuleStage,
} from '@w2fu/shared';

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_URL_LEN = 500;
const MAX_SYNC_ID_LEN = 128;

export class ActualBudgetValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActualBudgetValidationError';
  }
}

export class ActualBudgetUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActualBudgetUpstreamError';
  }
}

export interface ActualUrlValidationOptions {
  allowHttp?: boolean;
  allowedHosts?: readonly string[];
}

export interface ActualCategoryGroupSnapshot {
  id: string;
  name: string;
  is_income: boolean;
  hidden: boolean;
}

export interface ActualCategorySnapshot {
  id: string;
  name: string;
  group_id: string;
  group_name: string;
  is_income: boolean;
  hidden: boolean;
}

export interface ActualPayeeSnapshot {
  id: string;
  name: string;
  transfer_acct: string | null;
}

export interface ActualRuleSnapshot {
  id: string;
  stage: SpendRuleStage;
  conditions_op: SpendRuleConditionsOp;
  conditions: SpendRuleCondition[];
  actions: SpendRuleAction[];
}

export interface ActualBudgetRulesSnapshot {
  categoryGroups: ActualCategoryGroupSnapshot[];
  categories: ActualCategorySnapshot[];
  payees: ActualPayeeSnapshot[];
  rules: ActualRuleSnapshot[];
}

export interface ActualBudgetFetchInput {
  connectionId: number;
  serverUrl: string;
  serverPassword: string;
  budgetSyncId: string;
  encryptionPassword?: string | null;
}

export interface ActualBudgetClientLike {
  validateServerUrl(rawUrl: string): string;
  fetchRulesSnapshot(input: ActualBudgetFetchInput): Promise<ActualBudgetRulesSnapshot>;
}

function isLinkLocalMetadataIp(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!bare) return false;
  if (bare === 'metadata.google.internal' || bare === 'metadata') {
    return true;
  }
  const ipVersion = isIP(bare);
  if (ipVersion === 4) {
    const parts = bare.split('.').map(Number);
    // Block 169.254.0.0/16 (cloud metadata / link-local) and 0.0.0.0
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 0) return true;
  } else if (ipVersion === 6) {
    // Block IPv6 link-local fe80::/10 and IPv4-mapped 169.254.x.x (::ffff:169.254.x.x or ::ffff:a9fe:xxxx)
    if (
      bare.startsWith('fe8') ||
      bare.startsWith('fe9') ||
      bare.startsWith('fea') ||
      bare.startsWith('feb')
    ) {
      return true;
    }
    if (bare.includes('169.254.') || bare.includes('a9fe:')) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly validate an Actual Budget server URL against scheme, credential embedding,
 * control characters, cloud metadata IPs, and optional host allowlists.
 */
export function validateActualServerUrl(
  rawUrl: string,
  opts: ActualUrlValidationOptions = {},
): string {
  if (typeof rawUrl !== 'string') {
    throw new ActualBudgetValidationError('Actual Budget server URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN) {
    throw new ActualBudgetValidationError('Actual Budget server URL is required');
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new ActualBudgetValidationError('Actual Budget server URL contains invalid characters');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ActualBudgetValidationError('Actual Budget server URL is not a valid URL');
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  const allowHttp = Boolean(opts.allowHttp);
  if (scheme !== 'https' && !(allowHttp && scheme === 'http')) {
    throw new ActualBudgetValidationError(
      allowHttp
        ? 'Actual Budget server URL must use https:// or http://'
        : 'Actual Budget server URL must use https:// (set ACTUAL_ALLOW_HTTP=true for plain HTTP)',
    );
  }

  if (!parsed.hostname) {
    throw new ActualBudgetValidationError('Actual Budget server URL must include a valid host');
  }

  if (parsed.username || parsed.password) {
    throw new ActualBudgetValidationError('Actual Budget server URL must not embed credentials');
  }

  if (isLinkLocalMetadataIp(parsed.hostname)) {
    throw new ActualBudgetValidationError(
      'Actual Budget server URL host is blocked for security reasons',
    );
  }

  const allowedHosts = (opts.allowedHosts ?? [])
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);
  if (allowedHosts.length > 0) {
    const hostWithPort = parsed.host.toLowerCase();
    const hostnameOnly = parsed.hostname.toLowerCase();
    if (!allowedHosts.includes(hostWithPort) && !allowedHosts.includes(hostnameOnly)) {
      throw new ActualBudgetValidationError(
        `Actual Budget server host "${parsed.host}" is not in ACTUAL_ALLOWED_HOSTS`,
      );
    }
  }

  return trimmed.replace(/\/+$/, '');
}

export function validateActualSyncId(rawSyncId: string): string {
  if (typeof rawSyncId !== 'string') {
    throw new ActualBudgetValidationError('Budget Sync ID must be a string');
  }
  const trimmed = rawSyncId.trim();
  if (!trimmed || trimmed.length > MAX_SYNC_ID_LEN || CONTROL_CHAR_RE.test(trimmed)) {
    throw new ActualBudgetValidationError('Budget Sync ID is invalid');
  }
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new ActualBudgetValidationError('Budget Sync ID contains invalid characters');
  }
  return trimmed;
}

/**
 * Resolve a strictly contained local cache directory for an Actual Budget connection
 * inside `<cacheDir>/actual-budget/<connectionId>`.
 */
export function resolveActualCacheDir(cacheDir: string, connectionId: number): string {
  if (!Number.isSafeInteger(connectionId) || connectionId <= 0) {
    throw new ActualBudgetValidationError('Invalid Actual Budget connection ID');
  }
  const baseDir = path.resolve(cacheDir, 'actual-budget');
  const targetDir = path.resolve(baseDir, String(connectionId));
  const requiredPrefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!targetDir.startsWith(requiredPrefix)) {
    throw new ActualBudgetValidationError('Actual Budget cache path escapes base cache directory');
  }
  return targetDir;
}

function normalizeActualStage(raw: unknown): SpendRuleStage {
  if (raw === 'pre' || raw === 'post') return raw;
  return 'main';
}

function normalizeConditionsOp(raw: unknown): SpendRuleConditionsOp {
  return raw === 'or' ? 'or' : 'and';
}

function normalizeConditions(raw: unknown): SpendRuleCondition[] {
  if (!Array.isArray(raw)) return [];
  const out: SpendRuleCondition[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.field !== 'string' || typeof rec.op !== 'string') continue;
    out.push({
      field: rec.field,
      op: rec.op,
      value: rec.value,
      ...(rec.options && typeof rec.options === 'object'
        ? { options: rec.options as Record<string, unknown> }
        : {}),
    });
  }
  return out;
}

function normalizeActions(raw: unknown): SpendRuleAction[] {
  if (!Array.isArray(raw)) return [];
  const out: SpendRuleAction[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.op !== 'string') continue;
    out.push({
      op: rec.op,
      ...(typeof rec.field === 'string' ? { field: rec.field } : {}),
      ...('value' in rec ? { value: rec.value } : {}),
      ...(rec.options && typeof rec.options === 'object'
        ? { options: rec.options as Record<string, unknown> }
        : {}),
    });
  }
  return out;
}

interface ActualApiModuleLike {
  init(config: { dataDir: string; serverURL: string; password: string }): Promise<unknown>;
  downloadBudget(syncId: string, opts?: { password?: string }): Promise<void>;
  getCategoryGroups(options?: { hidden?: boolean }): Promise<unknown[]>;
  getCategories(options?: { hidden?: boolean }): Promise<unknown[]>;
  getPayees(): Promise<unknown[]>;
  getRules(): Promise<unknown[]>;
  shutdown(): Promise<void>;
}

export interface ActualBudgetClientOptions {
  cacheDir: string;
  allowHttp?: boolean;
  allowedHosts?: readonly string[];
  loadApiModule?: () => Promise<ActualApiModuleLike>;
}

/**
 * Strictly read-only client for pulling category groups, categories, payees, and rules
 * from a self-hosted Actual Budget server via `@actual-app/api`.
 *
 * All sessions are serialized behind an in-process mutex because `@actual-app/api` holds
 * a single module-level engine instance. Never invokes any Actual write/mutation method.
 */
export class ActualBudgetClient implements ActualBudgetClientLike {
  private readonly cacheDir: string;

  private readonly allowHttp: boolean;

  private readonly allowedHosts: readonly string[];

  private readonly loadApiModule: () => Promise<ActualApiModuleLike>;

  private mutexTail: Promise<void> = Promise.resolve();

  constructor(opts: ActualBudgetClientOptions) {
    this.cacheDir = opts.cacheDir;
    this.allowHttp = Boolean(opts.allowHttp);
    this.allowedHosts = opts.allowedHosts ? [...opts.allowedHosts] : [];
    this.loadApiModule = opts.loadApiModule ?? (async () => import('@actual-app/api'));
  }

  validateServerUrl(rawUrl: string): string {
    return validateActualServerUrl(rawUrl, {
      allowHttp: this.allowHttp,
      allowedHosts: this.allowedHosts,
    });
  }

  private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutexTail;
    let release!: () => void;
    this.mutexTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async fetchRulesSnapshot(input: ActualBudgetFetchInput): Promise<ActualBudgetRulesSnapshot> {
    const serverUrl = this.validateServerUrl(input.serverUrl);
    const budgetSyncId = validateActualSyncId(input.budgetSyncId);
    if (!input.serverPassword || typeof input.serverPassword !== 'string') {
      throw new ActualBudgetValidationError('Actual Budget server password is required');
    }

    const dataDir = resolveActualCacheDir(this.cacheDir, input.connectionId);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    return this.runSerialized(async () => {
      const api = await this.loadApiModule();
      let initialized = false;
      try {
        await api.init({
          dataDir,
          serverURL: serverUrl,
          password: input.serverPassword,
        });
        initialized = true;

        const downloadOpts =
          input.encryptionPassword && input.encryptionPassword.trim().length > 0
            ? { password: input.encryptionPassword }
            : undefined;
        await api.downloadBudget(budgetSyncId, downloadOpts);

        const [rawGroups, rawCategories, rawPayees, rawRules] = await Promise.all([
          api.getCategoryGroups(),
          api.getCategories(),
          api.getPayees(),
          api.getRules(),
        ]);

        const groupById = new Map<string, ActualCategoryGroupSnapshot>();
        const categoryGroups: ActualCategoryGroupSnapshot[] = [];
        for (const item of Array.isArray(rawGroups) ? rawGroups : []) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const id = typeof rec.id === 'string' ? rec.id.trim() : '';
          const name = typeof rec.name === 'string' ? rec.name.trim() : '';
          if (!id || !name) continue;
          const group: ActualCategoryGroupSnapshot = {
            id,
            name,
            is_income: Boolean(rec.is_income),
            hidden: Boolean(rec.hidden),
          };
          groupById.set(id, group);
          categoryGroups.push(group);
        }

        const categories: ActualCategorySnapshot[] = [];
        for (const item of Array.isArray(rawCategories) ? rawCategories : []) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const id = typeof rec.id === 'string' ? rec.id.trim() : '';
          const name = typeof rec.name === 'string' ? rec.name.trim() : '';
          if (!id || !name) continue;
          const groupId = typeof rec.group_id === 'string' ? rec.group_id.trim() : '';
          const grp = groupById.get(groupId);
          categories.push({
            id,
            name,
            group_id: groupId,
            group_name: grp?.name || 'General',
            is_income: Boolean(rec.is_income ?? grp?.is_income ?? false),
            hidden: Boolean(rec.hidden ?? grp?.hidden ?? false),
          });
        }

        const payees: ActualPayeeSnapshot[] = [];
        for (const item of Array.isArray(rawPayees) ? rawPayees : []) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const id = typeof rec.id === 'string' ? rec.id.trim() : '';
          const name = typeof rec.name === 'string' ? rec.name.trim() : '';
          const transferAcct =
            typeof rec.transfer_acct === 'string' && rec.transfer_acct.trim()
              ? rec.transfer_acct.trim()
              : null;
          if (!id || !name || transferAcct) continue;
          payees.push({
            id,
            name,
            transfer_acct: null,
          });
        }

        const rules: ActualRuleSnapshot[] = [];
        for (const item of Array.isArray(rawRules) ? rawRules : []) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const id = typeof rec.id === 'string' ? rec.id.trim() : '';
          if (!id) continue;
          rules.push({
            id,
            stage: normalizeActualStage(rec.stage),
            conditions_op: normalizeConditionsOp(rec.conditionsOp ?? rec.conditions_op),
            conditions: normalizeConditions(rec.conditions),
            actions: normalizeActions(rec.actions),
          });
        }

        return { categoryGroups, categories, payees, rules };
      } catch (err) {
        if (err instanceof ActualBudgetValidationError) {
          throw err;
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = rawMsg
          .replaceAll(input.serverPassword, '[REDACTED]')
          .replaceAll(input.encryptionPassword ?? '', '[REDACTED]')
          .slice(0, 260);
        throw new ActualBudgetUpstreamError(`Actual Budget sync failed: ${safeMsg}`);
      } finally {
        if (initialized) {
          await api.shutdown().catch(() => {});
        }
      }
    });
  }
}
