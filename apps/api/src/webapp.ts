import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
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
import type { ActiveSessionRecord, DatabasePort } from './types/db.js';
import { AccountRegistry } from './account-registry.js';
import { AutoFiler } from './auto-filer.js';
import { DEFAULT_SIMPLEFIN_ALLOWED_HOSTS, loadConfig } from './config.js';
import {
  loadMigrateConfig,
  runDatabaseMigration,
  sanitizeMigrateError,
  type MigrateConfig,
  type MigrationResult,
  type RunMigrationOptions,
} from './db-migrate.js';
import { PostgresDatabase, REQUIRED_SCHEMA_TABLES } from './db.js';
import { NextcloudWebDavClient } from './nextcloud-client.js';
import { ParseService } from './parse-service.js';
import { ParserRegistry } from './parsers/registry.js';
import { OllamaTier2Parser } from './parsers/tier2-ollama.js';
import { SafePdfCache } from './pdf-inspector.js';
import { createAuthRouter, clientIp } from './routes/auth.js';
import { createAutoFilingRouter } from './routes/auto-filing.js';
import {
  type AppContext,
  type AuthedRequest,
  isApiPath,
  isDatabaseError,
  MAX_SESSION_TOKEN_CHARS,
  sanitizeLogMessage,
  sendJson,
} from './routes/context.js';
import { createDocumentsRouter } from './routes/documents.js';
import { createRsuRouter } from './routes/rsu.js';
import { createSettingsRouter } from './routes/settings.js';
import { createSpendsRouter } from './routes/spends.js';
import { createStaticRouter, SPA_ROUTE_PATTERNS } from './routes/static.js';
import { createTaxRouter } from './routes/tax.js';
import { createWealthRouter } from './routes/wealth.js';
import {
  constantTimeEquals,
  hashPassword,
  hashToken,
  SECURITY_HEADERS,
  sessionCookieName,
  SlidingWindowRateLimiter,
  validatePasswordPolicy,
} from './security.js';
import { StockPriceService } from './stock-price-service.js';
import { SpendsService } from './spends/spends-service.js';
import { SyncService } from './sync-service.js';
import { TaxSummaryService } from './tax-summary-service.js';
import { SimpleFinClient } from './wealth/simplefin-client.js';
import { SnapTradeClient } from './wealth/snaptrade-client.js';
import { WealthAnalyticsService } from './wealth/wealth-analytics-service.js';
import { WealthProjectionService } from './wealth/wealth-projection-service.js';
import { WealthSyncService } from './wealth/wealth-sync-service.js';

const ALLOWED_METHODS = new Set<string>(['GET', 'POST']);
const PUBLIC_API_ENDPOINTS = new Set<string>(['GET /api/health', 'POST /api/auth/login']);

// Known route method matrix so GET-only routes return 405 on POST and vice-versa
const ROUTE_ALLOWED_METHODS: { pattern: RegExp; methods: ReadonlySet<string> }[] = [
  { pattern: /^\/api\/health$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/auth\/login$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/auth\/logout$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/auth\/me$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/config\/nextcloud$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/settings\/household$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/sync$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/upload$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/parse-all$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/duplicates$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/documents\/duplicates\/resolve$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/groups$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/documents\/missing-periods\/ignore$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/missing-periods\/unignore$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/documents\/[^/]+$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/documents\/[^/]+\/download$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/documents\/[^/]+\/reextract$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/[^/]+\/tax-year$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/[^/]+\/parse$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/[^/]+\/line-items$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/documents\/[^/]+\/archive$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/[^/]+\/restore$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/documents\/[^/]+\/delete$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/line-items\/[^/]+\/override$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/line-items\/[^/]+\/confirm$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/line-items\/[^/]+\/provenance$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/accounts$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/accounts\/[^/]+\/update$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/label-mappings$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/auto-filing\/preview$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/auto-filing\/apply$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/auto-filing\/history$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/auto-filing\/[^/]+\/undo$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/tax\/[^/]+\/summary$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/tax\/[^/]+\/waterfall$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/tax-configs\/[^/]+$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/prior-year\/[^/]+$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/estimated-payments\/[^/]+$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/estimated-payments$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/estimated-payments\/[^/]+\/delete$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/grants$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/rsu\/grants\/[^/]+\/update$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/grants\/[^/]+\/vests$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/vests\/[^/]+\/update$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/vests\/[^/]+\/delete$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/prices$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/rsu\/prices\/refresh$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/prices\/quote$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/import-vesting-pdf\/preview$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/import-vesting-pdf\/preview-document$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/rsu\/import-vesting-pdf\/confirm$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/withholding\/plan$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/overview$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/wealth\/holdings$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/wealth\/holdings\/manual$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/holdings\/[^/]+\/update$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/holdings\/[^/]+\/delete$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/transactions$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/wealth\/transactions\/[^/]+\/update$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/accounts\/manual$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/accounts\/[^/]+\/balance$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/accounts\/[^/]+\/history$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/accounts\/[^/]+\/wealth-settings$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/connections$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/wealth\/connections\/simplefin\/claim$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/connections\/snaptrade\/register$/, methods: new Set(['POST']) },
  {
    pattern: /^\/api\/wealth\/connections\/snaptrade\/[^/]+\/portal$/,
    methods: new Set(['POST']),
  },
  { pattern: /^\/api\/wealth\/connections\/[^/]+\/delete$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/provider-accounts\/[^/]+\/link$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/sync$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/wealth\/sync\/status$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/wealth\/projection$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/spends\/overview$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/spends\/transactions$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/spends\/transactions\/[^/]+\/category$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/spends\/categories$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/spends\/rules$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/spends\/rules\/[^/]+\/delete$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/spends\/recategorize$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/spends\/actual\/config$/, methods: new Set(['GET', 'POST']) },
  { pattern: /^\/api\/spends\/actual\/sync$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/spends\/actual\/delete$/, methods: new Set(['POST']) },
  ...SPA_ROUTE_PATTERNS.map((pattern) => ({ pattern, methods: new Set(['GET']) })),
  { pattern: /^\/favicon\.ico$/, methods: new Set(['GET']) },
  { pattern: /^\/static\/.*$/, methods: new Set(['GET']) },
];

function isSameOrigin(req: Request, config: AppConfig): boolean {
  let rawOrigin = req.headers.origin;
  if (
    rawOrigin === undefined &&
    typeof req.headers.referer === 'string' &&
    req.headers.referer.trim()
  ) {
    try {
      rawOrigin = new URL(req.headers.referer.trim()).origin;
    } catch {
      return false;
    }
  }
  if (rawOrigin === undefined) {
    return true;
  }
  const cleaned = String(rawOrigin).trim();
  if (!cleaned || cleaned.toLowerCase() === 'null') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return false;
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if ((scheme !== 'http' && scheme !== 'https') || !parsed.host) {
    return false;
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }

  const hostHeader = String(req.headers.host ?? '')
    .trim()
    .toLowerCase();
  if (!hostHeader || parsed.host.toLowerCase() !== hostHeader) {
    return false;
  }

  try {
    const appOrigin = new URL(config.appOrigin);
    if (appOrigin.host && appOrigin.host.toLowerCase() === hostHeader) {
      const appScheme = appOrigin.protocol.replace(/:$/, '').toLowerCase();
      if (scheme !== appScheme) {
        return false;
      }
    }
  } catch {
    return false;
  }

  return true;
}

function sessionIsValid(session: ActiveSessionRecord | null): session is ActiveSessionRecord {
  if (!session || session.is_active === false) {
    return false;
  }
  const expiresMs = Date.parse(session.expires_at);
  if (Number.isNaN(expiresMs)) {
    return false;
  }
  return expiresMs > Date.now();
}

function applySecurityHeaders(res: Response, isApi: boolean): void {
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(header, value);
  }
  if (isApi) {
    res.setHeader('Cache-Control', 'no-store');
  }
}

export interface CreateAppOptions {
  config: AppConfig;
  db: DatabasePort;
  syncService: SyncServicePort;
  pdfCache: SafePdfCachePort;
  nextcloudClient: NextcloudClientPort;
  staticDir?: string;
  startBackgroundSync?: boolean;
  loginRateLimiter?: SlidingWindowRateLimiter;
  apiRateLimiter?: SlidingWindowRateLimiter;
  parseService?: ParseServicePort;
  autoFiler?: AutoFilerPort;
  taxSummaryService?: TaxSummaryService;
  stockPriceService?: StockPriceServicePort;
  wealthSyncService?: WealthSyncServicePort;
  wealthAnalyticsService?: WealthAnalyticsServicePort;
  wealthProjectionService?: WealthProjectionServicePort;
  spendsService?: SpendsService;
  logError?: (msg: string) => void;
}

export interface WebAppInstance {
  app: Express;
  context: AppContext;
  startBackgroundSync: () => void;
  shutdown: () => Promise<void>;
}

function resolveDefaultStaticRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // Running from apps/api/src/webapp.ts or apps/api/dist/webapp.js -> resolve apps/web/dist
  const candidateWebDist = path.resolve(currentDir, '..', '..', 'web', 'dist');
  const candidateRepoWebDist = path.resolve(currentDir, '..', '..', '..', 'apps', 'web', 'dist');
  try {
    const req = createRequire(import.meta.url);
    const fs = req('node:fs') as typeof import('node:fs');
    if (fs.existsSync(candidateWebDist)) return candidateWebDist;
    if (fs.existsSync(candidateRepoWebDist)) return candidateRepoWebDist;
  } catch {
    // ignore
  }
  return candidateWebDist;
}

export function createApp(opts: CreateAppOptions): WebAppInstance {
  // TODO(security): OAuth2/OIDC SSO and MFA (TOTP/WebAuthn) are deferred to a future phase;
  // Phase 1 protects all non-public endpoints with Argon2id login, hardened sessions, CSRF,
  // same-origin enforcement, and sliding-window rate limiting behind TLS reverse proxy.
  const envStatic = (process.env.STATIC_DIR ?? '').trim();
  const resolvedStaticRoot = opts.staticDir
    ? path.resolve(opts.staticDir)
    : envStatic
      ? path.resolve(envStatic)
      : resolveDefaultStaticRoot();

  const logError =
    opts.logError ??
    ((msg: string) => {
      console.error(msg);
    });

  const taxSummaryService = opts.taxSummaryService ?? new TaxSummaryService(opts.db);
  const stockPriceService =
    opts.stockPriceService ??
    new StockPriceService(opts.db, { enabled: opts.config.stockPriceEnabled ?? true });

  const allowHttpWealthForTests = (process.env.ALLOW_HTTP_WEALTH_FOR_TESTS ?? '').trim() === '1';
  const simpleFinClient = new SimpleFinClient({
    allowedHosts: opts.config.simplefinAllowedHosts ?? [...DEFAULT_SIMPLEFIN_ALLOWED_HOSTS],
    allowHttpForTests: allowHttpWealthForTests,
    timeoutMs: opts.config.simplefinTimeoutMs,
  });
  const snapTradeClient =
    opts.config.snaptradeClientId && opts.config.snaptradeConsumerKey
      ? new SnapTradeClient({
          clientId: opts.config.snaptradeClientId,
          consumerKey: opts.config.snaptradeConsumerKey,
          baseUrl: opts.config.snaptradeBaseUrl,
        })
      : null;

  const spendsService =
    opts.spendsService ??
    new SpendsService({
      db: opts.db,
      cacheDir: opts.config.cacheDir,
      encryptionKey: opts.config.wealthEncryptionKey ?? null,
      actualAllowHttp: opts.config.actualAllowHttp ?? false,
      actualAllowedHosts: opts.config.actualAllowedHosts ?? [],
    });

  const wealthSyncService =
    opts.wealthSyncService ??
    new WealthSyncService({
      db: opts.db,
      simpleFinClient,
      snapTradeClient,
      encryptionKey: opts.config.wealthEncryptionKey ?? null,
      wealthSyncEnabled: opts.config.wealthSyncEnabled ?? true,
      snaptradeConsumerKeyForRedaction: opts.config.snaptradeConsumerKey ?? null,
      simplefinSyncIntervalSeconds: opts.config.simplefinSyncIntervalSeconds,
      simplefinTimeoutMs: opts.config.simplefinTimeoutMs,
      simplefinInitialLookbackDays: opts.config.simplefinInitialLookbackDays,
      simplefinIncrementalLookbackDays: opts.config.simplefinIncrementalLookbackDays,
      snaptradeSyncIntervalSeconds: opts.config.snaptradeSyncIntervalSeconds,
      onTransactionsUpserted: async (txs) => {
        await spendsService.categorizeTransactions(txs);
      },
    });
  const wealthAnalyticsService =
    opts.wealthAnalyticsService ??
    new WealthAnalyticsService({
      db: opts.db,
      stockPriceService,
      taxSummaryService,
    });
  const wealthProjectionService =
    opts.wealthProjectionService ??
    new WealthProjectionService({
      db: opts.db,
      stockPriceService,
      wealthAnalyticsService:
        wealthAnalyticsService instanceof WealthAnalyticsService
          ? wealthAnalyticsService
          : undefined,
    });

  const ctx: AppContext = {
    config: opts.config,
    db: opts.db,
    syncService: opts.syncService,
    parseService:
      opts.parseService ??
      new ParseService(
        opts.db,
        new ParserRegistry(),
        new OllamaTier2Parser(opts.config),
        new AccountRegistry(opts.db),
      ),
    autoFiler: opts.autoFiler ?? new AutoFiler(opts.db, opts.nextcloudClient),
    taxSummaryService,
    stockPriceService,
    wealthSyncService,
    wealthAnalyticsService,
    wealthProjectionService,
    spendsService,
    pdfCache: opts.pdfCache,
    nextcloudClient: opts.nextcloudClient,
    staticRoot: resolvedStaticRoot,
    apiLimiter: opts.apiRateLimiter ?? new SlidingWindowRateLimiter(120, 60),
    loginLimiter: opts.loginRateLimiter ?? new SlidingWindowRateLimiter(10, 60),
    loginIpLimiter: new SlidingWindowRateLimiter(30, 60),
    logError,
  };

  const app = express();
  app.disable('x-powered-by');

  // 1. Security headers middleware on every response
  app.use((req: Request, res: Response, next: NextFunction) => {
    const reqPath = (req.originalUrl.split('?')[0] ?? req.path) || '/';
    applySecurityHeaders(res, isApiPath(reqPath));
    next();
  });

  // 2. HTTP method allowlist (GET, POST only)
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!ALLOWED_METHODS.has(req.method)) {
      sendJson(res, { error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
      return;
    }
    next();
  });

  // 3. Cookie parser
  app.use(cookieParser());

  // 4. Same-origin check on POST + sliding-window API rate limit
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'POST' && !isSameOrigin(req, ctx.config)) {
      sendJson(res, { error: 'Cross-origin request forbidden' }, 403);
      return;
    }
    const reqPath = (req.originalUrl.split('?')[0] ?? req.path) || '/';
    if (isApiPath(reqPath)) {
      if (!ctx.apiLimiter.allow(clientIp(req))) {
        sendJson(res, { error: 'Too many requests' }, 429, { 'Retry-After': '60' });
        return;
      }
    }
    next();
  });

  // 5. Authentication & CSRF enforcement on non-public /api/* endpoints
  app.use((req: AuthedRequest, res: Response, next: NextFunction) => {
    const reqPath = (req.originalUrl.split('?')[0] ?? req.path) || '/';
    if (!isApiPath(reqPath)) {
      next();
      return;
    }

    if (PUBLIC_API_ENDPOINTS.has(`${req.method} ${reqPath}`)) {
      next();
      return;
    }

    const cookieName = sessionCookieName(ctx.config.secureCookies);
    const rawToken = (req.cookies as Record<string, unknown> | undefined)?.[cookieName];
    if (typeof rawToken !== 'string' || !rawToken || rawToken.length > MAX_SESSION_TOKEN_CHARS) {
      sendJson(res, { error: 'Authentication required' }, 401);
      return;
    }

    void ctx.db
      .getSessionByTokenHash(hashToken(rawToken))
      .then((session) => {
        if (!sessionIsValid(session)) {
          sendJson(res, { error: 'Authentication required' }, 401);
          return;
        }
        req.session = session;

        if (req.method === 'POST') {
          const csrfHeader = String(req.headers['x-csrf-token'] ?? '');
          const expectedCsrf = String(session.csrf_token ?? '');
          if (!csrfHeader || !expectedCsrf || !constantTimeEquals(csrfHeader, expectedCsrf)) {
            sendJson(res, { error: 'Invalid or missing CSRF token' }, 403);
            return;
          }
        }
        next();
      })
      .catch(next);
  });

  // 6. Routers
  app.use(createAuthRouter(ctx));
  app.use(createDocumentsRouter(ctx));
  app.use(createTaxRouter(ctx));
  app.use(createRsuRouter(ctx));
  app.use(createSettingsRouter(ctx));
  app.use(createAutoFilingRouter(ctx));
  app.use(createWealthRouter(ctx));
  app.use(createSpendsRouter(ctx));
  app.use(createStaticRouter(ctx));

  // 7. Method mismatch (405) & unknown route (404)
  app.use((req: Request, res: Response) => {
    const reqPath = (req.originalUrl.split('?')[0] ?? req.path) || '/';
    const matchedRoute = ROUTE_ALLOWED_METHODS.find((r) => r.pattern.test(reqPath));
    if (matchedRoute && !matchedRoute.methods.has(req.method)) {
      if (isApiPath(reqPath)) {
        sendJson(res, { error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
      } else {
        res
          .status(405)
          .setHeader('Allow', 'GET, POST')
          .type('text/plain')
          .send('Method not allowed');
      }
      return;
    }
    if (isApiPath(reqPath)) {
      sendJson(res, { error: 'Not found' }, 404);
    } else {
      res.status(404).type('text/plain').send('Not found');
    }
  });

  // 8. Global error handler with DB-detail suppression and secret redaction
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const reqPath = (req.originalUrl.split('?')[0] ?? req.path) || '/';
    const errName = err instanceof Error ? err.constructor.name || err.name : typeof err;
    const errMsg = err instanceof Error ? err.message : String(err);

    if (isDatabaseError(err)) {
      ctx.logError(`Unhandled database error processing ${req.method} ${reqPath}: ${errName}`);
    } else {
      ctx.logError(
        `Unhandled error processing ${req.method} ${reqPath}: ${errName} (${sanitizeLogMessage(errMsg, ctx.config)})`,
      );
    }

    if (!res.headersSent) {
      applySecurityHeaders(res, isApiPath(reqPath));
      if (isApiPath(reqPath)) {
        sendJson(res, { error: 'Internal server error' }, 500);
      } else {
        res.status(500).type('text/plain').send('Internal server error');
      }
    }
  });

  let bgAbort: AbortController | null = null;
  let bgPromise: Promise<void> | null = null;
  let wealthBgPromise: Promise<void> | null = null;
  let shutDownPromise: Promise<void> | null = null;

  const startBackgroundSync = (): void => {
    if (bgPromise !== null || wealthBgPromise !== null) return;
    bgAbort = new AbortController();
    bgPromise = ctx.syncService
      .runBackgroundLoop(ctx.config.nextcloudSyncIntervalSeconds, bgAbort.signal)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.logError(
          `Background sync loop exited unexpectedly: ${sanitizeLogMessage(msg, ctx.config)}`,
        );
      });
    wealthBgPromise = ctx.wealthSyncService.runBackgroundLoop(bgAbort.signal).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.logError(
        `Wealth background sync loop exited unexpectedly: ${sanitizeLogMessage(msg, ctx.config)}`,
      );
    });
  };

  if (opts.startBackgroundSync) {
    startBackgroundSync();
  }

  const shutdown = async (): Promise<void> => {
    if (shutDownPromise) return shutDownPromise;
    shutDownPromise = (async () => {
      if (bgAbort) {
        bgAbort.abort();
      }
      const pendingLoops = [bgPromise, wealthBgPromise].filter(
        (p): p is Promise<void> => p !== null,
      );
      if (pendingLoops.length > 0) {
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(pendingLoops),
          new Promise<void>((resolve) => {
            timeoutHandle = setTimeout(resolve, 5000);
          }),
        ]);
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        bgPromise = null;
        wealthBgPromise = null;
      }
      if (typeof ctx.db.close === 'function') {
        await ctx.db.close();
      }
    })();
    return shutDownPromise;
  };

  return { app, context: ctx, startBackgroundSync, shutdown };
}

export interface MainDeps {
  env?: Record<string, string | undefined>;
  loadConfig?: (env?: Record<string, string | undefined>) => AppConfig;
  loadMigrateConfig?: (env?: Record<string, string | undefined>) => MigrateConfig;
  runDatabaseMigration?: (
    config: MigrateConfig,
    options?: RunMigrationOptions,
  ) => Promise<MigrationResult>;
  createDatabase?: (dsn: string) => DatabasePort;
  runServer?: (instance: WebAppInstance, host: string, port: number) => Promise<void> | void;
  logInfo?: (msg: string) => void;
  logError?: (msg: string) => void;
}

export async function main(deps: MainDeps = {}): Promise<WebAppInstance> {
  const env = deps.env ?? process.env;
  const cfgLoader = deps.loadConfig ?? loadConfig;
  const migrateCfgLoader = deps.loadMigrateConfig ?? loadMigrateConfig;
  const migrateRunner = deps.runDatabaseMigration ?? runDatabaseMigration;
  const dbFactory = deps.createDatabase ?? ((dsn: string) => new PostgresDatabase(dsn));
  const logInfo =
    deps.logInfo ??
    ((msg: string) => {
      console.info(msg);
    });
  const logError =
    deps.logError ??
    ((msg: string) => {
      console.error(msg);
    });

  const config = cfgLoader(env);

  const autoMigrateEnabled = config.autoMigrateOnStartup ?? true;
  const superuserPassword = (env.POSTGRES_SUPERUSER_PASSWORD ?? '').trim();
  let ranAutoMigration = false;

  // TODO(security): Providing POSTGRES_SUPERUSER_PASSWORD to the long-running w2fu app container
  // trades away full credential isolation compared to running the separate one-shot w2fu-migrate
  // container (where the web app process never sees superuser credentials). To minimize risk,
  // startup auto-migration is opt-in (only when POSTGRES_SUPERUSER_PASSWORD is set and
  // AUTO_MIGRATE_ON_STARTUP is not false), never stores superuser credentials on AppConfig,
  // closes all superuser connections before opening the runtime pool, enforces
  // DATABASE_USER !== POSTGRES_SUPERUSER, and keeps all runtime queries on the DML-only role.
  if (autoMigrateEnabled && superuserPassword.length > 0) {
    const migrateSecrets = [
      config.databasePassword,
      env.DATABASE_PASSWORD ?? '',
      env.POSTGRES_SUPERUSER_PASSWORD ?? '',
    ];
    try {
      const migrateConfig = migrateCfgLoader(env);
      const migrationResult = await migrateRunner(migrateConfig, {
        log: (message) => logInfo(`[w2fu-migrate] ${message}`),
      });
      ranAutoMigration = true;
      logInfo(
        `[w2fu] Startup database migrations complete (${migrationResult.appliedMigrations.length} applied)`,
      );
    } catch (err) {
      const sanitized = sanitizeMigrateError(err, migrateSecrets);
      const message = `Startup database migration failed: ${sanitized}`;
      logError(`[w2fu] ${message}`);
      throw new Error(message);
    }
  }

  const db = dbFactory(config.databaseDsn);

  if (!ranAutoMigration) {
    let readiness: { ready: boolean; missingTables: readonly string[] };
    try {
      readiness = await db.checkSchemaReadiness(REQUIRED_SCHEMA_TABLES);
    } catch (err) {
      const sanitized = sanitizeMigrateError(
        sanitizeLogMessage(err instanceof Error ? err.message : String(err), config),
        [
          config.databasePassword,
          env.DATABASE_PASSWORD ?? '',
          env.POSTGRES_SUPERUSER_PASSWORD ?? '',
        ],
      );
      const message = `Startup database schema readiness check failed: ${sanitized}`;
      logError(`[w2fu] ${message}`);
      await db.close().catch(() => {});
      throw new Error(message);
    }

    if (!readiness.ready && readiness.missingTables.length > 0) {
      const missingList = readiness.missingTables.join(', ');
      const message =
        `Database schema is missing required table(s): ${missingList}. ` +
        `Run migrations with 'node apps/api/dist/db-migrate.js' or set POSTGRES_SUPERUSER_PASSWORD ` +
        `(with AUTO_MIGRATE_ON_STARTUP=true) to apply pending migrations automatically on startup.`;
      logError(`[w2fu] ${message}`);
      await db.close().catch(() => {});
      throw new Error(message);
    }
  }

  if (config.adminUsername && config.adminPassword) {
    validatePasswordPolicy(config.adminPassword);
    const pwHash = await hashPassword(config.adminPassword);
    await db.ensureAdminUser(config.adminUsername, pwHash);
  } else if (config.adminUsername && !config.adminPassword) {
    logInfo('Admin username configured without initial password; skipping admin user seeding');
  }

  const pdfCache = new SafePdfCache(config.cacheDir);
  const nextcloudClient = new NextcloudWebDavClient(
    config.nextcloudUrl,
    config.nextcloudUsername,
    config.nextcloudAppPassword,
    config.nextcloudTaxPath,
  );
  const parseService = new ParseService(
    db,
    new ParserRegistry(),
    new OllamaTier2Parser(config),
    new AccountRegistry(db),
  );
  const autoFiler = new AutoFiler(db, nextcloudClient);
  const taxSummaryService = new TaxSummaryService(db);
  const syncService = new SyncService(db, nextcloudClient, pdfCache, {
    nextcloudAppPasswordForRedaction: config.nextcloudAppPassword,
    parseService,
    autoFiler,
    autoFileOnSync: config.autoFileOnSync,
  });

  const instance = createApp({
    config,
    db,
    syncService,
    pdfCache,
    nextcloudClient,
    startBackgroundSync: true,
    parseService,
    autoFiler,
    taxSummaryService,
  });

  if (deps.runServer) {
    await deps.runServer(instance, config.listenHost, config.listenPort);
    return instance;
  }

  const server = instance.app.listen(config.listenPort, config.listenHost, () => {
    console.info(`w2fu listening on http://${config.listenHost}:${config.listenPort}`);
  });

  const handleSignal = () => {
    void instance
      .shutdown()
      .then(() => {
        server.close(() => process.exit(0));
      })
      .catch(() => process.exit(1));
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  return instance;
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    const safeMsg = sanitizeMigrateError(err, [
      process.env.DATABASE_PASSWORD ?? '',
      process.env.POSTGRES_SUPERUSER_PASSWORD ?? '',
      process.env.NEXTCLOUD_APP_PASSWORD ?? '',
      process.env.ADMIN_PASSWORD ?? '',
      process.env.APP_ADMIN_PASSWORD ?? '',
      process.env.WEALTH_ENCRYPTION_KEY ?? '',
      process.env.SNAPTRADE_CONSUMER_KEY ?? '',
    ]);
    console.error('Fatal startup error:', safeMsg);
    process.exit(1);
  });
}
