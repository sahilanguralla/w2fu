import {
  constants as fsConstants,
  lstatSync,
  openSync,
  readFileSync,
  closeSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { Router } from 'express';
import { buildHtmlCspHeader, generateCspNonce } from '../security.js';
import type { AppContext } from './context.js';

const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

const TEXT_CONTENT_TYPES = new Set<string>([
  'text/html',
  'application/javascript',
  'text/css',
  'application/json',
  'image/svg+xml',
]);

export function validateStaticTail(rawTail: string): string[] | null {
  if (!rawTail || rawTail.startsWith('/') || rawTail.endsWith('/')) {
    return null;
  }
  let unquotedTail: string;
  try {
    unquotedTail = decodeURIComponent(rawTail);
  } catch {
    return null;
  }
  for (const candidateStr of [rawTail, unquotedTail]) {
    if (candidateStr.includes('\x00') || candidateStr.includes('\\')) {
      return null;
    }
    if (candidateStr.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
      return null;
    }
  }
  return rawTail.split('/');
}

export function readStaticFile(
  staticRoot: string,
  relativeParts: string[],
): { data: Buffer; contentType: string } | null {
  if (relativeParts.length === 0) return null;

  let resolvedRoot: string;
  try {
    resolvedRoot = realpathSync(staticRoot);
  } catch {
    return null;
  }
  const rootPrefix = resolvedRoot.replace(/\/+$/, '') + path.sep;

  let candidate = resolvedRoot;
  for (const segment of relativeParts) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('\\') ||
      segment.includes('/') ||
      segment.includes('\x00')
    ) {
      return null;
    }
    candidate = path.join(candidate, segment);
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink()) return null;
    } catch {
      return null;
    }
  }

  let resolved: string;
  try {
    resolved = realpathSync(candidate);
  } catch {
    return null;
  }

  if (!resolved.startsWith(rootPrefix)) {
    return null;
  }

  const oNoFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(resolved, fsConstants.O_RDONLY | oNoFollow);
  } catch {
    return null;
  }

  let data: Buffer;
  try {
    const st = lstatSync(resolved);
    if (!st.isFile()) return null;
    data = readFileSync(fd);
  } finally {
    closeSync(fd);
  }

  const ext = path.extname(resolved).toLowerCase();
  const contentType = STATIC_CONTENT_TYPES[ext] ?? 'application/octet-stream';
  return { data, contentType };
}

function sendStaticResponse(res: Response, data: Buffer, contentType: string): void {
  const fullType = TEXT_CONTENT_TYPES.has(contentType)
    ? `${contentType}; charset=utf-8`
    : contentType;
  res.status(200);
  res.setHeader('Content-Type', fullType);
  res.send(data);
}

export const SPA_ROUTE_PATTERNS: readonly RegExp[] = [
  /^\/$/,
  /^\/taxes\/?$/,
  /^\/taxes\/overview\/?$/,
  /^\/taxes\/overview\/(?:summary|quarterly|waterfall)\/?$/,
  /^\/taxes\/documents\/?$/,
  /^\/taxes\/documents\/[A-Za-z0-9_-]{1,64}\/?$/,
  /^\/taxes\/rsu\/?$/,
  /^\/taxes\/planner\/?$/,
  /^\/overview\/?$/,
  /^\/overview\/(?:summary|quarterly|waterfall)\/?$/,
  /^\/documents\/?$/,
  /^\/documents\/[A-Za-z0-9_-]{1,64}\/?$/,
  /^\/rsu\/?$/,
  /^\/planner\/?$/,
  /^\/wealth\/?$/,
  /^\/wealth\/projection\/?$/,
  /^\/wealth\/accounts\/[A-Za-z0-9_-]{1,64}\/?$/,
  /^\/spends\/?$/,
  /^\/settings\/?$/,
  /^\/settings\/(?:household|accounts|prior|config|mappings|integrations|connections)\/?$/,
];

export function isSpaRoutePath(reqPath: string): boolean {
  return SPA_ROUTE_PATTERNS.some((pattern) => pattern.test(reqPath));
}

export function createStaticRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    [
      '/',
      '/taxes',
      '/taxes/overview',
      '/taxes/overview/summary',
      '/taxes/overview/quarterly',
      '/taxes/overview/waterfall',
      '/taxes/documents',
      '/taxes/documents/:doc_id',
      '/taxes/rsu',
      '/taxes/planner',
      '/overview',
      '/overview/summary',
      '/overview/quarterly',
      '/overview/waterfall',
      '/documents',
      '/documents/:doc_id',
      '/rsu',
      '/planner',
      '/wealth',
      '/wealth/projection',
      '/wealth/accounts/:account_id',
      '/spends',
      '/settings',
      '/settings/household',
      '/settings/accounts',
      '/settings/prior',
      '/settings/config',
      '/settings/mappings',
      '/settings/integrations',
      '/settings/connections',
    ],
    (req, res, next) => {
      const reqPath = (req.originalUrl.split('?')[0] ?? req.path) || '/';
      if (!isSpaRoutePath(reqPath)) {
        next();
        return;
      }
      const loaded = readStaticFile(ctx.staticRoot, ['index.html']);
      if (!loaded) {
        res.status(404).type('text/plain').send('Not found');
        return;
      }
      const nonce = generateCspNonce();
      const html = loaded.data.toString('utf8').replaceAll('{{CSP_NONCE}}', nonce);
      res.setHeader('Content-Security-Policy', buildHtmlCspHeader(nonce));
      res.setHeader('Cache-Control', 'no-store');
      sendStaticResponse(res, Buffer.from(html, 'utf8'), loaded.contentType);
    },
  );

  router.get('/favicon.ico', (_req, res) => {
    res.status(204).end();
  });

  router.use('/static', (req, res, next) => {
    if (req.method !== 'GET') {
      next();
      return;
    }
    // Inspect raw unnormalized originalUrl so `/static/../secret.txt` is rejected cleanly.
    const rawUrl = req.originalUrl.split('?')[0] ?? '';
    const prefix = '/static/';
    if (!rawUrl.startsWith(prefix)) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    const rawTail = rawUrl.slice(prefix.length);
    const parts = validateStaticTail(rawTail);
    if (!parts) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    const loaded =
      readStaticFile(ctx.staticRoot, ['static', ...parts]) ?? readStaticFile(ctx.staticRoot, parts);
    if (!loaded) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    sendStaticResponse(res, loaded.data, loaded.contentType);
  });

  return router;
}
