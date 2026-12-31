import type { NextFunction, Request, Response } from 'express';
import type {
  AppConfig,
  AutoFilerPort,
  NextcloudClientPort,
  ParseServicePort,
  SafePdfCachePort,
  StockPriceServicePort,
  SyncServicePort,
  WealthAnalyticsServicePort,
  WealthProjectionServicePort,
  WealthSyncServicePort,
} from '@w2fu/shared';
import type { ActiveSessionRecord, DatabasePort } from '../types/db.js';
import { redactUrlCredentials } from '../crypto-secrets.js';
import { Decimal, type DecimalValue } from '../decimal.js';
import { maskPii, SlidingWindowRateLimiter } from '../security.js';
import { TaxSummaryService } from '../tax-summary-service.js';
import type { SpendsService } from '../spends/spends-service.js';

export const MAX_JSON_BODY_BYTES = 64 * 1024;
export const MAX_MULTIPART_FIELD_BYTES = 4096;
export const MAX_MULTIPART_PARTS = 10;
export const MAX_SESSION_TOKEN_CHARS = 512;

export interface AppContext {
  config: AppConfig;
  db: DatabasePort;
  syncService: SyncServicePort;
  parseService: ParseServicePort;
  autoFiler: AutoFilerPort;
  taxSummaryService: TaxSummaryService;
  stockPriceService: StockPriceServicePort;
  wealthSyncService: WealthSyncServicePort;
  wealthAnalyticsService: WealthAnalyticsServicePort;
  wealthProjectionService?: WealthProjectionServicePort;
  spendsService?: SpendsService;
  pdfCache: SafePdfCachePort;
  nextcloudClient: NextcloudClientPort;
  staticRoot: string;
  apiLimiter: SlidingWindowRateLimiter;
  loginLimiter: SlidingWindowRateLimiter;
  loginIpLimiter: SlidingWindowRateLimiter;
  logError: (msg: string) => void;
}

export interface AuthedRequest extends Request {
  session?: ActiveSessionRecord;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_DOWNLOAD_STEM_RE = /[^A-Za-z0-9._-]+/g;

export function isApiPath(reqPath: string): boolean {
  return reqPath === '/api' || reqPath.startsWith('/api/');
}

export function sendJson(
  res: Response,
  payload: unknown,
  status = 200,
  headers?: Record<string, string>,
): void {
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      res.setHeader(k, v);
    }
  }
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(payload));
}

export function parseUuid(rawId: string | string[] | undefined): string | null {
  if (typeof rawId !== 'string' || !UUID_RE.test(rawId)) return null;
  return rawId.toLowerCase();
}

export function parsePosInt(raw: string | string[] | undefined): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const val = Number(raw);
  return Number.isSafeInteger(val) && val > 0 ? val : null;
}

export function parseTaxYearParam(raw: string | string[] | undefined): number | null {
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) return null;
  const val = Number(raw);
  return Number.isInteger(val) && val >= 2000 && val <= 2099 ? val : null;
}

export function parseTaxEngineYearParam(raw: string | string[] | undefined): number | null {
  const year = parseTaxYearParam(raw);
  return year !== null && year >= 2025 ? year : null;
}

export function isInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val);
}

export function parseOptionalDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new Error('Date must be an ISO YYYY-MM-DD string');
  }
  const trimmed = raw.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new Error('Invalid ISO date format');
  }
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error('Invalid calendar date');
  }
  return trimmed;
}

export function parseDecimalStr(raw: unknown): DecimalValue | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'boolean') {
    throw new Error('Numeric value cannot be boolean');
  }
  if (typeof raw === 'number' && !Number.isFinite(raw)) {
    throw new Error('Numeric value must be finite');
  }
  return new Decimal(String(raw));
}

export function sanitizeDownloadFilename(rawName: string): string {
  const normalized = String(rawName).replaceAll('\\', '/');
  const base = (normalized.split('/').pop() ?? '').trim();
  const stem = base.toLowerCase().endsWith('.pdf') ? base.slice(0, -4) : base;
  let safeStem = stem.replace(SAFE_DOWNLOAD_STEM_RE, '_').replace(/^[._-]+|[._-]+$/g, '');
  if (!safeStem) safeStem = 'document';
  return `${safeStem.slice(0, 100)}.pdf`;
}

function quotePlus(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, '+');
}

export function sanitizeLogMessage(message: string, config: AppConfig): string {
  let sanitized = redactUrlCredentials(String(message).replace(/\s+/g, ' ').trim());
  const candidates = new Set<string>();
  if (config.databaseDsn) {
    candidates.add(config.databaseDsn);
  }
  for (const secret of [
    config.databasePassword,
    config.nextcloudAppPassword,
    config.adminPassword ?? '',
    config.wealthEncryptionKey ?? '',
    config.snaptradeConsumerKey ?? '',
  ]) {
    if (secret) {
      candidates.add(secret);
      candidates.add(encodeURIComponent(secret));
      candidates.add(quotePlus(secret));
      candidates.add(Buffer.from(secret, 'utf8').toString('base64'));
    }
  }
  if (config.nextcloudUsername && config.nextcloudAppPassword) {
    const basicRaw = `${config.nextcloudUsername}:${config.nextcloudAppPassword}`;
    candidates.add(Buffer.from(basicRaw, 'utf8').toString('base64'));
  }

  const sorted = Array.from(candidates)
    .filter((c) => c.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const variant of sorted) {
    sanitized = sanitized.replaceAll(variant, '[REDACTED]');
  }
  return maskPii(sanitized).slice(0, 300);
}

export function isDatabaseError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const rec = current as { name?: string; code?: unknown; severity?: unknown; cause?: unknown };
    if (
      rec.name === 'DatabaseError' ||
      rec.name === 'OperationalError' ||
      (typeof rec.code === 'string' && /^[0-9A-Z]{5}$/.test(rec.code)) ||
      typeof rec.severity === 'string'
    ) {
      return true;
    }
    current = rec.cause;
  }
  return false;
}

export function readJsonBody(
  req: Request,
  res: Response,
  opts: { maxBytes?: number; allowEmpty?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  const maxBytes = opts.maxBytes ?? MAX_JSON_BODY_BYTES;
  const allowEmpty = opts.allowEmpty ?? false;

  return new Promise((resolve) => {
    const rawCl = req.headers['content-length'];
    if (rawCl !== undefined) {
      const clStr = Array.isArray(rawCl) ? rawCl[0] : rawCl;
      if (!clStr || !/^\d+$/.test(clStr.trim())) {
        sendJson(res, { error: 'Invalid Content-Length' }, 400);
        resolve(null);
        return;
      }
      if (Number(clStr.trim()) > maxBytes) {
        sendJson(res, { error: 'Request body too large' }, 413);
        resolve(null);
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (val: Record<string, unknown> | null) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        sendJson(res, { error: 'Request body too large' }, 413);
        req.destroy();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      const buf = Buffer.concat(chunks);
      const text = buf.toString('utf8');
      if (allowEmpty && text.trim() === '') {
        finish({});
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        sendJson(res, { error: 'Invalid JSON payload' }, 400);
        finish(null);
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, { error: 'JSON payload must be an object' }, 400);
        finish(null);
        return;
      }
      finish(parsed as Record<string, unknown>);
    });

    req.on('error', () => {
      if (!settled) {
        sendJson(res, { error: 'Invalid JSON payload' }, 400);
        finish(null);
      }
    });
  });
}

export type AsyncRouteHandler = (
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
) => Promise<void>;

export function wrapAsync(fn: AsyncRouteHandler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void fn(req as AuthedRequest, res, next).catch(next);
  };
}
