import type {
  StockHistoricalPoint,
  StockHistoricalSeriesRecord,
  StockPeriodReturnRecord,
  StockPriceServicePort,
  StockQuoteRecord,
} from '@w2fu/shared';
import { Decimal } from './decimal.js';
import type { DatabasePort } from './types/db.js';

export const STOCK_PRICE_DISABLED_ERROR = 'Stock price lookup is disabled by configuration';

const TICKER_RE = /^[A-Z]{1,5}(?:[.-][A-Z]{1,2})?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const YAHOO_CHART_HOSTS = [
  'https://query1.finance.yahoo.com',
  'https://query2.finance.yahoo.com',
] as const;
const CACHE_SETTING_KEY = 'stock_price_cache';
const HISTORY_CACHE_SETTING_KEY = 'stock_history_cache';
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_HISTORY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const QUOTE_SOURCE = 'yahoo_finance';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export class StockPriceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StockPriceValidationError';
  }
}

export class StockPriceDisabledError extends Error {
  constructor(message = STOCK_PRICE_DISABLED_ERROR) {
    super(message);
    this.name = 'StockPriceDisabledError';
  }
}

export class StockPriceUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StockPriceUpstreamError';
  }
}

export function normalizeTicker(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new StockPriceValidationError('Ticker must be a string');
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new StockPriceValidationError('Ticker contains invalid control characters');
  }
  const normalized = raw.trim().toUpperCase();
  if (!normalized || !TICKER_RE.test(normalized)) {
    throw new StockPriceValidationError(
      'Invalid stock ticker symbol; expected 1-5 letters with optional .X or -X suffix',
    );
  }
  return normalized;
}

function validateIsoDate(raw: string): string {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) {
    throw new StockPriceValidationError('Date must be an ISO YYYY-MM-DD string');
  }
  const trimmed = raw.trim();
  if (!ISO_DATE_RE.test(trimmed)) {
    throw new StockPriceValidationError('Invalid ISO date format; expected YYYY-MM-DD');
  }
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new StockPriceValidationError('Invalid calendar date');
  }
  return trimmed;
}

function sanitizeQuoteError(err: unknown): string {
  if (
    err instanceof StockPriceValidationError ||
    err instanceof StockPriceDisabledError ||
    err instanceof StockPriceUpstreamError
  ) {
    return err.message;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return 'Stock quote request timed out';
  }
  return 'Unable to fetch stock quote from provider';
}

interface YahooChartMeta {
  currency?: unknown;
  regularMarketPrice?: unknown;
  chartPreviousClose?: unknown;
  previousClose?: unknown;
  regularMarketTime?: unknown;
}

interface YahooChartResultItem {
  meta?: YahooChartMeta;
  timestamp?: unknown;
  indicators?: {
    quote?: { close?: unknown }[];
    adjclose?: { adjclose?: unknown }[];
  };
}

interface YahooChartPayload {
  chart?: {
    result?: YahooChartResultItem[] | null;
    error?: unknown;
  };
}

function isValidCachedQuote(value: unknown): value is StockQuoteRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.ticker !== 'string') return false;
  try {
    normalizeTicker(rec.ticker);
  } catch {
    return false;
  }
  if (
    typeof rec.price_cents !== 'number' ||
    !Number.isSafeInteger(rec.price_cents) ||
    rec.price_cents <= 0
  ) {
    return false;
  }
  if (
    rec.previous_close_cents !== null &&
    rec.previous_close_cents !== undefined &&
    (typeof rec.previous_close_cents !== 'number' ||
      !Number.isSafeInteger(rec.previous_close_cents) ||
      rec.previous_close_cents <= 0)
  ) {
    return false;
  }
  if (typeof rec.currency !== 'string' || !rec.currency.trim()) return false;
  if (typeof rec.fetched_at !== 'string' || Number.isNaN(Date.parse(rec.fetched_at))) return false;
  if (typeof rec.source !== 'string' || !rec.source.trim()) return false;
  return true;
}

async function readResponseTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const rawContentLength = response.headers.get('content-length');
  if (rawContentLength !== null && /^\d+$/.test(rawContentLength.trim())) {
    if (Number(rawContentLength.trim()) > maxBytes) {
      throw new StockPriceUpstreamError('Stock quote response exceeded maximum size limit');
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new StockPriceUpstreamError('Stock quote response exceeded maximum size limit');
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new StockPriceUpstreamError('Stock quote response exceeded maximum size limit');
  }
  return text;
}

function isValidCachedSeries(value: unknown): value is StockHistoricalSeriesRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.ticker !== 'string') return false;
  try {
    normalizeTicker(rec.ticker);
  } catch {
    return false;
  }
  if (typeof rec.currency !== 'string' || !rec.currency.trim()) return false;
  if (typeof rec.fetched_at !== 'string' || Number.isNaN(Date.parse(rec.fetched_at))) return false;
  if (typeof rec.source !== 'string' || !rec.source.trim()) return false;
  if (!Array.isArray(rec.points) || rec.points.length === 0) return false;
  for (const pt of rec.points) {
    if (!pt || typeof pt !== 'object' || Array.isArray(pt)) return false;
    const p = pt as Record<string, unknown>;
    if (typeof p.date !== 'string' || !ISO_DATE_RE.test(p.date)) return false;
    if (
      typeof p.close_cents !== 'number' ||
      !Number.isSafeInteger(p.close_cents) ||
      p.close_cents <= 0
    ) {
      return false;
    }
  }
  return true;
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const utcMs = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(utcMs + deltaDays * MS_PER_DAY).toISOString().slice(0, 10);
}

function roundPct2(diff: number, base: number): number {
  return Number(
    new Decimal(diff).div(base).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
  );
}

function extractSeriesPoints(result: YahooChartResultItem): StockHistoricalPoint[] {
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const quoteCloses = Array.isArray(result.indicators?.quote?.[0]?.close)
    ? result.indicators.quote[0].close
    : Array.isArray(result.indicators?.adjclose?.[0]?.adjclose)
      ? result.indicators.adjclose[0].adjclose
      : [];

  const byDate = new Map<string, { ts: number; closeCents: number }>();
  const len = Math.min(timestamps.length, quoteCloses.length);
  for (let i = 0; i < len; i += 1) {
    const ts = timestamps[i];
    const close = quoteCloses[i];
    if (
      typeof ts === 'number' &&
      Number.isFinite(ts) &&
      typeof close === 'number' &&
      Number.isFinite(close) &&
      close > 0
    ) {
      const closeCents = Math.round(close * 100);
      if (!Number.isSafeInteger(closeCents) || closeCents <= 0) continue;
      const date = new Date(ts * 1000).toISOString().slice(0, 10);
      const prev = byDate.get(date);
      if (!prev || ts >= prev.ts) {
        byDate.set(date, { ts, closeCents });
      }
    }
  }

  return Array.from(byDate.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, val]) => ({ date, close_cents: val.closeCents }));
}

function findLatestPointOnOrBefore(
  points: readonly StockHistoricalPoint[],
  targetDate: string,
): StockHistoricalPoint | null {
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const pt = points[i];
    if (pt && pt.date <= targetDate) {
      return pt;
    }
  }
  return null;
}

function findLatestPointBefore(
  points: readonly StockHistoricalPoint[],
  targetDate: string,
): StockHistoricalPoint | null {
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const pt = points[i];
    if (pt && pt.date < targetDate) {
      return pt;
    }
  }
  return null;
}

function buildUnavailablePeriodReturn(symbol: string): StockPeriodReturnRecord {
  return {
    ticker: symbol,
    current_price_cents: null,
    currency: 'USD',
    as_of_date: null,
    change_1d_cents: null,
    change_1d_pct: null,
    change_1w_cents: null,
    change_1w_pct: null,
    change_1m_cents: null,
    change_1m_pct: null,
    change_1y_cents: null,
    change_1y_pct: null,
    reference_prices: { '1D': null, '1W': null, '1M': null, '1Y': null },
    source: 'unavailable',
    fetched_at: null,
  };
}

export interface StockPriceServiceOptions {
  enabled?: boolean;
  fetchFn?: typeof fetch;
  cacheTtlMs?: number;
  historyCacheTtlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export class StockPriceService implements StockPriceServicePort {
  public readonly enabled: boolean;

  private readonly db: DatabasePort;

  private readonly fetchFn: typeof fetch;

  private readonly cacheTtlMs: number;

  private readonly historyCacheTtlMs: number;

  private readonly timeoutMs: number;

  private readonly now: () => number;

  private readonly cache = new Map<string, StockQuoteRecord>();

  private readonly historyCache = new Map<string, StockHistoricalSeriesRecord>();

  private hydrated = false;

  private historyHydrated = false;

  constructor(db: DatabasePort, opts: StockPriceServiceOptions = {}) {
    this.db = db;
    this.enabled = opts.enabled ?? true;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.cacheTtlMs =
      typeof opts.cacheTtlMs === 'number' && opts.cacheTtlMs >= 0
        ? opts.cacheTtlMs
        : DEFAULT_CACHE_TTL_MS;
    this.historyCacheTtlMs =
      typeof opts.historyCacheTtlMs === 'number' && opts.historyCacheTtlMs >= 0
        ? opts.historyCacheTtlMs
        : DEFAULT_HISTORY_CACHE_TTL_MS;
    this.timeoutMs =
      typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private async hydrateCacheIfNeeded(): Promise<void> {
    if (this.hydrated || this.cache.size > 0) {
      return;
    }
    this.hydrated = true;
    try {
      const saved = await this.db.getAppSetting(CACHE_SETTING_KEY);
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
        return;
      }
      const quotesObj = saved.quotes;
      if (!quotesObj || typeof quotesObj !== 'object' || Array.isArray(quotesObj)) {
        return;
      }
      for (const value of Object.values(quotesObj as Record<string, unknown>)) {
        if (isValidCachedQuote(value)) {
          const sym = normalizeTicker(value.ticker);
          if (!this.cache.has(sym)) {
            this.cache.set(sym, {
              ticker: sym,
              price_cents: value.price_cents,
              previous_close_cents: value.previous_close_cents ?? null,
              currency: value.currency,
              market_time: typeof value.market_time === 'string' ? value.market_time : null,
              fetched_at: value.fetched_at,
              source: value.source,
              ...(value.as_of_date !== undefined ? { as_of_date: value.as_of_date } : {}),
            });
          }
        }
      }
    } catch {
      // Ignore corrupt or unreadable persisted cache; live fetches will repopulate it.
    }
  }

  private async hydrateHistoryCacheIfNeeded(): Promise<void> {
    if (this.historyHydrated || this.historyCache.size > 0) {
      return;
    }
    this.historyHydrated = true;
    try {
      const saved = await this.db.getAppSetting(HISTORY_CACHE_SETTING_KEY);
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
        return;
      }
      const seriesObj = saved.series;
      if (!seriesObj || typeof seriesObj !== 'object' || Array.isArray(seriesObj)) {
        return;
      }
      for (const value of Object.values(seriesObj as Record<string, unknown>)) {
        if (isValidCachedSeries(value)) {
          const sym = normalizeTicker(value.ticker);
          if (!this.historyCache.has(sym)) {
            this.historyCache.set(sym, {
              ticker: sym,
              currency: value.currency,
              points: value.points.map((pt) => ({ date: pt.date, close_cents: pt.close_cents })),
              fetched_at: value.fetched_at,
              source: value.source,
            });
          }
        }
      }
    } catch {
      // Ignore corrupt or unreadable persisted history cache; live fetches will repopulate it.
    }
  }

  private async persistCache(): Promise<void> {
    const quotesRecord: Record<string, StockQuoteRecord> = {};
    for (const [sym, quote] of this.cache.entries()) {
      quotesRecord[sym] = { ...quote };
    }
    await this.db.upsertAppSetting(CACHE_SETTING_KEY, {
      quotes: quotesRecord,
      updated_at: new Date(this.now()).toISOString(),
    });
  }

  private async persistHistoryCache(): Promise<void> {
    const seriesRecord: Record<string, StockHistoricalSeriesRecord> = {};
    for (const [sym, entry] of this.historyCache.entries()) {
      seriesRecord[sym] = {
        ...entry,
        points: entry.points.map((pt) => ({ ...pt })),
      };
    }
    await this.db.upsertAppSetting(HISTORY_CACHE_SETTING_KEY, {
      series: seriesRecord,
      updated_at: new Date(this.now()).toISOString(),
    });
  }

  public async getCachedQuotes(tickers?: string[]): Promise<Record<string, StockQuoteRecord>> {
    await this.hydrateCacheIfNeeded();
    const out: Record<string, StockQuoteRecord> = {};
    if (!tickers) {
      for (const [sym, quote] of this.cache.entries()) {
        out[sym] = { ...quote };
      }
      return out;
    }
    for (const raw of tickers) {
      let sym: string;
      try {
        sym = normalizeTicker(raw);
      } catch {
        continue;
      }
      const cached = this.cache.get(sym);
      if (cached) {
        out[sym] = { ...cached };
      }
    }
    return out;
  }

  private async fetchYahooChartResult(
    symbol: string,
    queryString: string,
  ): Promise<YahooChartResultItem> {
    let lastRetryableError: StockPriceUpstreamError | null = null;

    for (const host of YAHOO_CHART_HOSTS) {
      const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${queryString}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            Accept: 'application/json',
            'User-Agent': 'w2fu-tax-estimator/1.0',
          },
        });
      } catch (err) {
        clearTimeout(timer);
        const msg =
          err instanceof Error && err.name === 'AbortError'
            ? 'Stock quote request timed out'
            : 'Unable to reach stock quote provider';
        lastRetryableError = new StockPriceUpstreamError(msg);
        continue;
      }

      try {
        if (response.status >= 300 && response.status < 400) {
          throw new StockPriceUpstreamError('Stock quote provider returned an unexpected redirect');
        }
        if (response.status === 429 || response.status >= 500) {
          lastRetryableError = new StockPriceUpstreamError(
            'Stock quote provider is temporarily unavailable',
          );
          continue;
        }
        if (response.status === 404) {
          throw new StockPriceUpstreamError(`Stock ticker "${symbol}" was not found`);
        }
        if (!response.ok) {
          throw new StockPriceUpstreamError('Stock quote provider rejected the request');
        }

        const bodyText = await readResponseTextWithLimit(response, MAX_RESPONSE_BYTES);
        let parsed: YahooChartPayload;
        try {
          parsed = JSON.parse(bodyText) as YahooChartPayload;
        } catch {
          throw new StockPriceUpstreamError('Stock quote provider returned invalid JSON');
        }

        if (parsed?.chart?.error) {
          throw new StockPriceUpstreamError(`Stock quote unavailable for "${symbol}"`);
        }
        const firstResult = parsed?.chart?.result?.[0];
        if (!firstResult || typeof firstResult !== 'object') {
          throw new StockPriceUpstreamError(`No quote data available for "${symbol}"`);
        }
        return firstResult;
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastRetryableError ?? new StockPriceUpstreamError('Unable to reach stock quote provider');
  }

  private async fetchQuoteInternal(
    ticker: string,
    opts: { date?: string | null; forceRefresh?: boolean; skipPersist?: boolean } = {},
  ): Promise<StockQuoteRecord> {
    if (!this.enabled) {
      throw new StockPriceDisabledError(STOCK_PRICE_DISABLED_ERROR);
    }

    const symbol = normalizeTicker(ticker);
    const requestedDate =
      opts.date !== undefined && opts.date !== null && String(opts.date).trim() !== ''
        ? validateIsoDate(opts.date)
        : null;

    if (!requestedDate && !opts.forceRefresh) {
      await this.hydrateCacheIfNeeded();
      const cached = this.cache.get(symbol);
      if (cached) {
        const fetchedMs = Date.parse(cached.fetched_at);
        if (!Number.isNaN(fetchedMs) && this.now() - fetchedMs < this.cacheTtlMs) {
          return { ...cached };
        }
      }
    }

    const nowIso = new Date(this.now()).toISOString();

    if (!requestedDate) {
      const result = await this.fetchYahooChartResult(symbol, 'interval=1d&range=5d');
      const meta = result.meta ?? {};
      const rawPrice = meta.regularMarketPrice;
      if (typeof rawPrice !== 'number' || !Number.isFinite(rawPrice) || rawPrice <= 0) {
        throw new StockPriceUpstreamError('Stock quote provider returned an invalid market price');
      }
      const priceCents = Math.round(rawPrice * 100);
      if (!Number.isSafeInteger(priceCents) || priceCents <= 0) {
        throw new StockPriceUpstreamError('Stock quote provider returned an invalid market price');
      }

      const rawPrev = meta.chartPreviousClose ?? meta.previousClose;
      const prevCents =
        typeof rawPrev === 'number' && Number.isFinite(rawPrev) && rawPrev > 0
          ? Math.round(rawPrev * 100)
          : null;

      const currency =
        typeof meta.currency === 'string' && meta.currency.trim()
          ? meta.currency.trim().toUpperCase().slice(0, 10)
          : 'USD';

      const marketTime =
        typeof meta.regularMarketTime === 'number' &&
        Number.isFinite(meta.regularMarketTime) &&
        meta.regularMarketTime > 0
          ? new Date(meta.regularMarketTime * 1000).toISOString()
          : null;

      const quote: StockQuoteRecord = {
        ticker: symbol,
        price_cents: priceCents,
        previous_close_cents: prevCents,
        currency,
        market_time: marketTime,
        fetched_at: nowIso,
        source: QUOTE_SOURCE,
      };

      await this.hydrateCacheIfNeeded();
      this.cache.set(symbol, quote);
      if (!opts.skipPersist) {
        await this.persistCache();
      }
      return { ...quote };
    }

    const targetUtcMs = Date.parse(`${requestedDate}T00:00:00Z`);
    const period1 = Math.floor((targetUtcMs - 7 * 86400 * 1000) / 1000);
    const period2 = Math.floor((targetUtcMs + 2 * 86400 * 1000) / 1000);
    const result = await this.fetchYahooChartResult(
      symbol,
      `period1=${period1}&period2=${period2}&interval=1d`,
    );
    const meta = result.meta ?? {};
    const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
    const quoteCloses = Array.isArray(result.indicators?.quote?.[0]?.close)
      ? result.indicators.quote[0].close
      : Array.isArray(result.indicators?.adjclose?.[0]?.adjclose)
        ? result.indicators.adjclose[0].adjclose
        : [];

    const candidates: { date: string; ts: number; close: number }[] = [];
    const len = Math.min(timestamps.length, quoteCloses.length);
    for (let i = 0; i < len; i += 1) {
      const ts = timestamps[i];
      const close = quoteCloses[i];
      if (
        typeof ts === 'number' &&
        Number.isFinite(ts) &&
        typeof close === 'number' &&
        Number.isFinite(close) &&
        close > 0
      ) {
        const tradingDate = new Date(ts * 1000).toISOString().slice(0, 10);
        if (tradingDate <= requestedDate) {
          candidates.push({ date: tradingDate, ts, close });
        }
      }
    }

    candidates.sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return a.ts - b.ts;
    });

    const selected = candidates.at(-1);
    if (!selected) {
      throw new StockPriceUpstreamError(
        `No historical trading price found for "${symbol}" on or before ${requestedDate}`,
      );
    }

    const priceCents = Math.round(selected.close * 100);
    if (!Number.isSafeInteger(priceCents) || priceCents <= 0) {
      throw new StockPriceUpstreamError(
        'Stock quote provider returned an invalid historical price',
      );
    }

    const priorCandidate = candidates.length >= 2 ? candidates[candidates.length - 2] : undefined;
    const rawFallbackPrev = meta.chartPreviousClose ?? meta.previousClose;
    const prevCents = priorCandidate
      ? Math.round(priorCandidate.close * 100)
      : typeof rawFallbackPrev === 'number' &&
          Number.isFinite(rawFallbackPrev) &&
          rawFallbackPrev > 0
        ? Math.round(rawFallbackPrev * 100)
        : null;

    const currency =
      typeof meta.currency === 'string' && meta.currency.trim()
        ? meta.currency.trim().toUpperCase().slice(0, 10)
        : 'USD';

    return {
      ticker: symbol,
      price_cents: priceCents,
      previous_close_cents: prevCents,
      currency,
      market_time: new Date(selected.ts * 1000).toISOString(),
      fetched_at: nowIso,
      source: QUOTE_SOURCE,
      as_of_date: selected.date,
    };
  }

  public async fetchQuote(
    ticker: string,
    opts?: { date?: string | null; forceRefresh?: boolean },
  ): Promise<StockQuoteRecord> {
    return this.fetchQuoteInternal(ticker, {
      date: opts?.date,
      forceRefresh: opts?.forceRefresh,
      skipPersist: false,
    });
  }

  public async refreshQuotes(
    tickers: string[],
    opts?: { forceRefresh?: boolean },
  ): Promise<{
    quotes: Record<string, StockQuoteRecord>;
    errors: { ticker: string; error: string }[];
  }> {
    if (!this.enabled) {
      throw new StockPriceDisabledError(STOCK_PRICE_DISABLED_ERROR);
    }

    const quotes: Record<string, StockQuoteRecord> = {};
    const errors: { ticker: string; error: string }[] = [];
    const uniqueSymbols: string[] = [];
    const seenSymbols = new Set<string>();
    const seenInvalid = new Set<string>();

    for (const raw of tickers) {
      try {
        const sym = normalizeTicker(raw);
        if (!seenSymbols.has(sym)) {
          seenSymbols.add(sym);
          uniqueSymbols.push(sym);
        }
      } catch (err) {
        const displayTicker = String(raw ?? '')
          .trim()
          .slice(0, 32);
        if (displayTicker && !seenInvalid.has(displayTicker)) {
          seenInvalid.add(displayTicker);
          errors.push({ ticker: displayTicker, error: sanitizeQuoteError(err) });
        }
      }
    }

    if (uniqueSymbols.length === 0) {
      return { quotes, errors };
    }

    await this.hydrateCacheIfNeeded();

    const settled = await Promise.allSettled(
      uniqueSymbols.map((sym) =>
        this.fetchQuoteInternal(sym, {
          forceRefresh: opts?.forceRefresh,
          skipPersist: true,
        }),
      ),
    );

    let anyUpdated = false;
    for (let i = 0; i < uniqueSymbols.length; i += 1) {
      const sym = uniqueSymbols[i];
      const outcome = settled[i];
      if (!sym || !outcome) continue;
      if (outcome.status === 'fulfilled') {
        quotes[sym] = outcome.value;
        anyUpdated = true;
      } else {
        errors.push({
          ticker: sym,
          error: sanitizeQuoteError(outcome.reason),
        });
      }
    }

    if (anyUpdated) {
      await this.persistCache();
    }

    return { quotes, errors };
  }

  private async loadHistoricalSeriesWithMeta(
    tickers: string[],
    opts?: { forceRefresh?: boolean },
  ): Promise<{
    series: Record<string, StockHistoricalSeriesRecord>;
    freshSymbols: Set<string>;
    validSymbols: string[];
  }> {
    const uniqueSymbols: string[] = [];
    const seen = new Set<string>();
    for (const raw of tickers) {
      try {
        const sym = normalizeTicker(raw);
        if (!seen.has(sym)) {
          seen.add(sym);
          uniqueSymbols.push(sym);
        }
      } catch {
        // Skip invalid or non-public symbols gracefully.
      }
    }

    const series: Record<string, StockHistoricalSeriesRecord> = {};
    const freshSymbols = new Set<string>();
    if (!this.enabled || uniqueSymbols.length === 0) {
      return { series, freshSymbols, validSymbols: uniqueSymbols };
    }

    await this.hydrateHistoryCacheIfNeeded();
    await this.hydrateCacheIfNeeded();

    const nowMs = this.now();
    const toFetch: string[] = [];
    for (const sym of uniqueSymbols) {
      if (!opts?.forceRefresh) {
        const cached = this.historyCache.get(sym);
        if (cached) {
          const fetchedMs = Date.parse(cached.fetched_at);
          if (!Number.isNaN(fetchedMs) && nowMs - fetchedMs < this.historyCacheTtlMs) {
            series[sym] = {
              ...cached,
              points: cached.points.map((pt) => ({ ...pt })),
            };
            continue;
          }
        }
      }
      toFetch.push(sym);
    }

    let historyUpdated = false;
    let liveUpdated = false;

    if (toFetch.length > 0) {
      const settled = await Promise.allSettled(
        toFetch.map(async (sym) => {
          const result = await this.fetchYahooChartResult(sym, 'range=1y&interval=1d');
          return { sym, result };
        }),
      );

      const nowIso = new Date(this.now()).toISOString();
      for (const outcome of settled) {
        if (outcome.status !== 'fulfilled') continue;
        const { sym, result } = outcome.value;
        const points = extractSeriesPoints(result);
        if (points.length === 0) continue;

        const meta = result.meta ?? {};
        const currency =
          typeof meta.currency === 'string' && meta.currency.trim()
            ? meta.currency.trim().toUpperCase().slice(0, 10)
            : 'USD';

        const entry: StockHistoricalSeriesRecord = {
          ticker: sym,
          currency,
          points,
          fetched_at: nowIso,
          source: QUOTE_SOURCE,
        };
        this.historyCache.set(sym, entry);
        series[sym] = {
          ...entry,
          points: entry.points.map((pt) => ({ ...pt })),
        };
        freshSymbols.add(sym);
        historyUpdated = true;

        // Populate live quote cache when regularMarketPrice is present.
        // Never use meta.chartPreviousClose here because for range=1y it is the 1-year-ago close.
        const rawPrice = meta.regularMarketPrice;
        if (typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice > 0) {
          const priceCents = Math.round(rawPrice * 100);
          if (Number.isSafeInteger(priceCents) && priceCents > 0) {
            const marketTime =
              typeof meta.regularMarketTime === 'number' &&
              Number.isFinite(meta.regularMarketTime) &&
              meta.regularMarketTime > 0
                ? new Date(meta.regularMarketTime * 1000).toISOString()
                : null;
            const marketDate = marketTime ? marketTime.slice(0, 10) : points.at(-1)!.date;
            const rawPrev = meta.previousClose;
            const priorPt = findLatestPointBefore(points, marketDate);
            const prevCents =
              typeof rawPrev === 'number' && Number.isFinite(rawPrev) && rawPrev > 0
                ? Math.round(rawPrev * 100)
                : (priorPt?.close_cents ?? null);
            this.cache.set(sym, {
              ticker: sym,
              price_cents: priceCents,
              previous_close_cents:
                prevCents !== null && Number.isSafeInteger(prevCents) && prevCents > 0
                  ? prevCents
                  : null,
              currency,
              market_time: marketTime,
              fetched_at: nowIso,
              source: QUOTE_SOURCE,
            });
            liveUpdated = true;
          }
        }
      }
    }

    if (historyUpdated) {
      await this.persistHistoryCache();
    }
    if (liveUpdated) {
      await this.persistCache();
    }

    return { series, freshSymbols, validSymbols: uniqueSymbols };
  }

  public async getHistoricalSeries(
    tickers: string[],
    opts?: { forceRefresh?: boolean },
  ): Promise<Record<string, StockHistoricalSeriesRecord>> {
    if (!this.enabled) {
      return {};
    }
    const { series } = await this.loadHistoricalSeriesWithMeta(tickers, opts);
    return series;
  }

  public async getPeriodReturns(
    tickers: string[],
    opts?: { forceRefresh?: boolean },
  ): Promise<Record<string, StockPeriodReturnRecord>> {
    if (!this.enabled) {
      return {};
    }

    const { series, freshSymbols, validSymbols } = await this.loadHistoricalSeriesWithMeta(
      tickers,
      opts,
    );
    const out: Record<string, StockPeriodReturnRecord> = {};
    if (validSymbols.length === 0) {
      return out;
    }

    const liveRefreshed = new Set<string>();
    let liveUpdated = false;
    const nowMs = this.now();

    const symbolsNeedingLiveRefresh: string[] = [];
    for (const sym of validSymbols) {
      const entry = series[sym];
      if (!entry || freshSymbols.has(sym)) continue;
      const cachedLive = this.cache.get(sym);
      const isFresh =
        cachedLive !== undefined &&
        !Number.isNaN(Date.parse(cachedLive.fetched_at)) &&
        nowMs - Date.parse(cachedLive.fetched_at) < this.cacheTtlMs;
      if (opts?.forceRefresh || !cachedLive || !isFresh) {
        symbolsNeedingLiveRefresh.push(sym);
      }
    }

    if (symbolsNeedingLiveRefresh.length > 0) {
      const settled = await Promise.allSettled(
        symbolsNeedingLiveRefresh.map((sym) =>
          this.fetchQuoteInternal(sym, { forceRefresh: true, skipPersist: true }),
        ),
      );
      for (let i = 0; i < symbolsNeedingLiveRefresh.length; i += 1) {
        const sym = symbolsNeedingLiveRefresh[i];
        const outcome = settled[i];
        if (sym && outcome?.status === 'fulfilled') {
          liveRefreshed.add(sym);
          liveUpdated = true;
        }
      }
    }

    if (liveUpdated) {
      await this.persistCache();
    }

    for (const sym of validSymbols) {
      const entry = series[sym];
      if (!entry || entry.points.length === 0) {
        out[sym] = buildUnavailablePeriodReturn(sym);
        continue;
      }

      const lastPoint = entry.points.at(-1)!;
      const cachedLive = this.cache.get(sym);
      const useLive =
        cachedLive !== undefined &&
        (liveRefreshed.has(sym) ||
          Date.parse(cachedLive.fetched_at) >= Date.parse(entry.fetched_at));

      const currentPriceCents = useLive ? cachedLive.price_cents : lastPoint.close_cents;
      const liveDate =
        useLive && cachedLive.market_time ? cachedLive.market_time.slice(0, 10) : null;
      const asOfDate = liveDate && liveDate >= lastPoint.date ? liveDate : lastPoint.date;

      const ref1d =
        findLatestPointBefore(entry.points, asOfDate)?.close_cents ??
        (useLive ? cachedLive.previous_close_cents : null) ??
        null;
      const ref1w =
        findLatestPointOnOrBefore(entry.points, shiftIsoDate(asOfDate, -7))?.close_cents ?? null;
      const ref1m =
        findLatestPointOnOrBefore(entry.points, shiftIsoDate(asOfDate, -30))?.close_cents ?? null;
      const target1y = shiftIsoDate(asOfDate, -365);
      const firstPt = entry.points[0];
      const ref1y =
        findLatestPointOnOrBefore(entry.points, target1y)?.close_cents ??
        (firstPt && firstPt.date <= shiftIsoDate(asOfDate, -355) ? firstPt.close_cents : null);

      const calcDelta = (ref: number | null): [number | null, number | null] => {
        if (ref === null || ref <= 0) return [null, null];
        const diff = currentPriceCents - ref;
        return [diff, roundPct2(diff, ref)];
      };

      const [change1dCents, change1dPct] = calcDelta(ref1d);
      const [change1wCents, change1wPct] = calcDelta(ref1w);
      const [change1mCents, change1mPct] = calcDelta(ref1m);
      const [change1yCents, change1yPct] = calcDelta(ref1y);

      const fetchedFromYahoo = freshSymbols.has(sym) || liveRefreshed.has(sym);
      out[sym] = {
        ticker: sym,
        current_price_cents: currentPriceCents,
        currency: useLive ? cachedLive.currency : entry.currency,
        as_of_date: asOfDate,
        change_1d_cents: change1dCents,
        change_1d_pct: change1dPct,
        change_1w_cents: change1wCents,
        change_1w_pct: change1wPct,
        change_1m_cents: change1mCents,
        change_1m_pct: change1mPct,
        change_1y_cents: change1yCents,
        change_1y_pct: change1yPct,
        reference_prices: {
          '1D': ref1d,
          '1W': ref1w,
          '1M': ref1m,
          '1Y': ref1y,
        },
        source: fetchedFromYahoo ? 'yahoo' : 'cache',
        fetched_at: useLive ? cachedLive.fetched_at : entry.fetched_at,
      };
    }

    return out;
  }
}
