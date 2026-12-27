import path from 'node:path';
import { inspect } from 'node:util';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { NextcloudClientPort, RemotePdfEntry, NextcloudConnectionStatus } from '@w2fu/shared';
import { normalizeNextcloudPath } from './config.js';
import { MAX_PDF_BYTES } from './pdf-inspector.js';

export type { RemotePdfEntry };

const YEAR_EXACT_RE = /^(20\d{2})$/;
const YEAR_SEGMENT_RE = /(?<!\d)(20\d{2})(?!\d)/;
const SAFE_UNQUOTE_RE = /(%[0-9A-Fa-f]{2})+/g;
const DOCTYPE_OR_ENTITY_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i;

const ALLOWED_PDF_CONTENT_TYPES = new Set<string>([
  'application/pdf',
  'application/x-pdf',
  'application/octet-stream',
  'binary/octet-stream',
]);

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:">' +
  '<d:prop>' +
  '<d:getetag/>' +
  '<d:getcontentlength/>' +
  '<d:getcontenttype/>' +
  '<d:resourcetype/>' +
  '</d:prop>' +
  '</d:propfind>';

/**
 * Raised on Nextcloud WebDAV protocol, XML, or size-limit errors (without credentials).
 */
export class NextcloudError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NextcloudError';
  }
}

/**
 * Raised when Nextcloud rejects a non-overwriting PUT/MOVE with HTTP 412 Precondition Failed.
 */
export class NextcloudConflictError extends NextcloudError {
  constructor(message: string) {
    super(message);
    this.name = 'NextcloudConflictError';
  }
}

function safeDecodeURIComponent(raw: string): string {
  return raw.replace(SAFE_UNQUOTE_RE, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
}

function quotePlus(value: string): string {
  return encodeSegment(value).replace(/%20/g, '+');
}

function decodeStandardXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Strip any credential strings and collapse whitespace for safe logging/UI errors.
 */
export function sanitizeErrorText(
  message: string,
  opts?: { appPassword?: string; username?: string },
): string {
  let sanitized = String(message).trim().split(/\s+/).join(' ');
  const appPassword = opts?.appPassword ?? '';
  const username = opts?.username ?? '';
  const candidates = new Set<string>();

  if (appPassword) {
    candidates.add(appPassword);
    candidates.add(encodeSegment(appPassword));
    candidates.add(quotePlus(appPassword));
    if (appPassword.length >= 4) {
      candidates.add(Buffer.from(appPassword, 'utf8').toString('base64'));
    }
    if (username) {
      candidates.add(Buffer.from(`${username}:${appPassword}`, 'utf8').toString('base64'));
    }
  }

  const sortedSecrets = Array.from(candidates)
    .filter((c) => c.length > 0)
    .sort((a, b) => b.length - a.length);

  for (const secret of sortedSecrets) {
    sanitized = sanitized.split(secret).join('[REDACTED]');
  }
  return sanitized.slice(0, 400);
}

/**
 * Extract a 4-digit tax year (2000..2099) from leading/parent folder segments.
 */
export function inferTaxYearFromPath(relativePath: string): number | null {
  if (typeof relativePath !== 'string') {
    return null;
  }
  const segments = relativePath
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean);
  if (segments.length <= 1) {
    return null;
  }

  const folderSegments = segments.slice(0, -1);
  for (const seg of folderSegments) {
    const match = YEAR_EXACT_RE.exec(seg);
    if (match) {
      const year = Number.parseInt(match[1]!, 10);
      if (year >= 2000 && year <= 2099) {
        return year;
      }
    }
  }

  for (const seg of folderSegments) {
    const match = YEAR_SEGMENT_RE.exec(seg);
    if (match) {
      const year = Number.parseInt(match[1]!, 10);
      if (year >= 2000 && year <= 2099) {
        return year;
      }
    }
  }

  return null;
}

function hasUnsafePathChars(raw: string): boolean {
  if (raw.includes('\x00') || raw.includes('\\')) {
    return true;
  }
  return raw.split('/').some((seg) => seg === '..');
}

function boundaryPrefix(davPrefix: string, rootTaxPath: string): [string, string] {
  normalizeNextcloudPath(davPrefix);
  const unquotedDav = safeDecodeURIComponent(davPrefix);
  if (hasUnsafePathChars(unquotedDav)) {
    throw new Error('Invalid Nextcloud DAV prefix: unsafe path characters');
  }
  const davNorm = normalizeNextcloudPath(unquotedDav).replace(/\/+$/, '');
  const taxNorm = normalizeNextcloudPath(rootTaxPath);
  if (taxNorm === '/') {
    return [`${davNorm}/`, '/'];
  }
  return [`${davNorm}${taxNorm}/`, taxNorm];
}

function extractTextField(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (val === undefined || val === null) {
    return '';
  }
  if (typeof val === 'string' || typeof val === 'number') {
    return decodeStandardXmlEntities(String(val).trim());
  }
  if (typeof val === 'object' && '#text' in (val as Record<string, unknown>)) {
    const inner = (val as Record<string, unknown>)['#text'];
    return inner !== undefined && inner !== null
      ? decodeStandardXmlEntities(String(inner).trim())
      : '';
  }
  return '';
}

function isCollectionProp(prop: Record<string, unknown>): boolean {
  const rtype = prop.resourcetype;
  if (!rtype || typeof rtype !== 'object' || Array.isArray(rtype)) {
    return false;
  }
  return 'collection' in (rtype as Record<string, unknown>);
}

function extractOkProp(responseElem: Record<string, unknown>): Record<string, unknown> | null {
  const rawPropstats = responseElem.propstat;
  const propstats = Array.isArray(rawPropstats) ? rawPropstats : rawPropstats ? [rawPropstats] : [];

  for (const ps of propstats) {
    if (!ps || typeof ps !== 'object') continue;
    const psRec = ps as Record<string, unknown>;
    const statusText = extractTextField(psRec, 'status');
    if (statusText && !statusText.includes(' 200 ')) {
      continue;
    }
    const { prop } = psRec;
    if (prop && typeof prop === 'object' && !Array.isArray(prop)) {
      return prop as Record<string, unknown>;
    }
  }
  return null;
}

const XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  processEntities: false,
  parseTagValue: false,
  isArray: (tagName) => tagName === 'response' || tagName === 'propstat',
  trimValues: true,
});

/**
 * Parse Nextcloud PROPFIND XML safely without XXE/DTDs and enforce root boundary.
 */
export function parsePropfindXml(
  xmlBytes: Buffer | string,
  davPrefix: string,
  rootTaxPath: string,
): RemotePdfEntry[] {
  let xmlStr: string;
  if (Buffer.isBuffer(xmlBytes)) {
    xmlStr = xmlBytes.toString('utf8');
  } else if (typeof xmlBytes === 'string') {
    xmlStr = xmlBytes;
  } else {
    throw new NextcloudError('Invalid Nextcloud PROPFIND payload type');
  }

  if (DOCTYPE_OR_ENTITY_RE.test(xmlStr)) {
    throw new NextcloudError('Failed to parse Nextcloud PROPFIND XML: forbidden DTD/ENTITY');
  }

  const validation = XMLValidator.validate(xmlStr);
  if (validation !== true) {
    throw new NextcloudError(`Failed to parse Nextcloud PROPFIND XML: ${validation.err.code}`);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = XML_PARSER.parse(xmlStr) as Record<string, unknown>;
  } catch (err) {
    throw new NextcloudError(
      `Failed to parse Nextcloud PROPFIND XML: ${err instanceof Error ? err.name : 'Error'}`,
    );
  }

  const rootKeys = Object.keys(parsed).filter((k) => k !== '?xml');
  if (rootKeys.length !== 1 || rootKeys[0] !== 'multistatus') {
    throw new NextcloudError(
      `Unexpected Nextcloud PROPFIND root element: ${rootKeys[0] ?? 'none'}`,
    );
  }

  const { multistatus } = parsed;
  if (!multistatus || typeof multistatus !== 'object' || Array.isArray(multistatus)) {
    // Empty <d:multistatus/> parses as ""
    return [];
  }

  const [expectedPrefix, taxNorm] = boundaryPrefix(davPrefix, rootTaxPath);
  const entries: RemotePdfEntry[] = [];
  const rawResponses = (multistatus as Record<string, unknown>).response;
  const responses = Array.isArray(rawResponses) ? rawResponses : rawResponses ? [rawResponses] : [];

  for (const respItem of responses) {
    if (!respItem || typeof respItem !== 'object' || Array.isArray(respItem)) {
      continue;
    }
    const respRec = respItem as Record<string, unknown>;
    const rawHref = extractTextField(respRec, 'href');
    if (!rawHref) {
      continue;
    }

    let hrefPath = rawHref;
    if (rawHref.includes('://')) {
      try {
        hrefPath = new URL(rawHref).pathname;
      } catch {
        continue;
      }
    }
    if (!hrefPath || hrefPath.endsWith('/')) {
      continue;
    }

    const unquotedHref = safeDecodeURIComponent(hrefPath);
    if (
      unquotedHref.endsWith('/') ||
      hasUnsafePathChars(hrefPath) ||
      hasUnsafePathChars(unquotedHref) ||
      !unquotedHref.startsWith('/') ||
      unquotedHref.startsWith('//')
    ) {
      continue;
    }

    const normalizedHref = path.posix.normalize(unquotedHref);
    if (!normalizedHref.startsWith(expectedPrefix)) {
      continue;
    }

    const relativePath = normalizedHref.slice(expectedPrefix.length);
    if (!relativePath) {
      continue;
    }

    const prop = extractOkProp(respRec);
    if (prop !== null && isCollectionProp(prop)) {
      continue;
    }

    const filename = path.posix.basename(relativePath);
    if (!filename.toLowerCase().endsWith('.pdf')) {
      continue;
    }

    let etag = '';
    let sizeBytes = 0;
    if (prop !== null) {
      const contentType = extractTextField(prop, 'getcontenttype')
        .split(';')[0]!
        .trim()
        .toLowerCase();
      if (contentType && !ALLOWED_PDF_CONTENT_TYPES.has(contentType)) {
        continue;
      }
      etag = extractTextField(prop, 'getetag');
      const rawSize = extractTextField(prop, 'getcontentlength');
      if (rawSize && /^\d+$/.test(rawSize)) {
        sizeBytes = Math.max(0, Number.parseInt(rawSize, 10));
      }
    }

    const fullPath = taxNorm === '/' ? `/${relativePath}` : `${taxNorm}/${relativePath}`;
    const parentDir = path.posix.dirname(relativePath);
    const folderPath = parentDir && parentDir !== '.' ? `/${parentDir}` : '/';

    entries.push({
      relativePath,
      fullPath,
      filename,
      etag,
      sizeBytes,
      taxYear: inferTaxYearFromPath(relativePath),
      folderPath,
    });
  }

  return entries;
}

/**
 * Async XXE-safe and append-only Nextcloud WebDAV client.
 */
export class NextcloudWebDavClient implements NextcloudClientPort {
  public readonly baseUrl: string;

  public readonly username: string;

  public readonly taxPath: string;

  public readonly timeoutSeconds: number;

  public readonly davPrefix: string;

  readonly #appPassword: string;

  constructor(
    baseUrl: string,
    username: string,
    appPassword: string,
    taxPath: string,
    timeoutSeconds = 30,
  ) {
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
      throw new Error('base_url must be a non-empty string');
    }
    const cleanedUrl = baseUrl.trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(cleanedUrl);
    } catch {
      throw new Error('base_url must be a valid http(s) URL');
    }
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    if ((scheme !== 'https' && scheme !== 'http') || !parsed.host) {
      throw new Error('base_url must be a valid http(s) URL');
    }
    if (parsed.username || parsed.password) {
      throw new Error('base_url must not embed credentials');
    }

    if (typeof username !== 'string' || !username.trim()) {
      throw new Error('username must be a non-empty string');
    }
    const cleanedUser = username.trim();
    if (
      cleanedUser.includes('/') ||
      cleanedUser.includes('\\') ||
      cleanedUser.includes('\x00') ||
      cleanedUser.includes('..')
    ) {
      throw new Error('Invalid Nextcloud username');
    }

    if (typeof appPassword !== 'string' || !appPassword) {
      throw new Error('app_password must be a non-empty string');
    }

    if (timeoutSeconds <= 0) {
      throw new Error('timeout_seconds must be positive');
    }

    this.baseUrl = cleanedUrl;
    this.username = cleanedUser;
    this.#appPassword = appPassword;
    this.taxPath = normalizeNextcloudPath(taxPath);
    this.timeoutSeconds = Math.trunc(timeoutSeconds);
    this.davPrefix = `/remote.php/dav/files/${encodeSegment(this.username)}`;
  }

  [inspect.custom](): string {
    return `NextcloudWebDavClient(baseUrl=${JSON.stringify(this.baseUrl)}, username=${JSON.stringify(this.username)}, taxPath=${JSON.stringify(this.taxPath)})`;
  }

  toString(): string {
    return `NextcloudWebDavClient(baseUrl=${this.baseUrl}, username=${this.username}, taxPath=${this.taxPath})`;
  }

  private sanitize(message: string): string {
    return sanitizeErrorText(message, {
      appPassword: this.#appPassword,
      username: this.username,
    });
  }

  private authHeader(): string {
    const encoded = Buffer.from(`${this.username}:${this.#appPassword}`, 'utf8').toString('base64');
    return `Basic ${encoded}`;
  }

  private buildDavUrl(ncPath: string, trailingSlash = false): string {
    const norm = normalizeNextcloudPath(ncPath);
    if (norm === '/') {
      return `${this.baseUrl}${this.davPrefix}/`;
    }
    const encoded = norm
      .replace(/^\/+/, '')
      .split('/')
      .map((seg) => encodeSegment(seg))
      .join('/');
    const suffix = trailingSlash ? '/' : '';
    return `${this.baseUrl}${this.davPrefix}/${encoded}${suffix}`;
  }

  private validateFullPath(fullPath: string): string {
    const norm = normalizeNextcloudPath(fullPath);
    const expectedPrefix = this.taxPath === '/' ? '/' : `${this.taxPath}/`;
    if (!norm.startsWith(expectedPrefix) || norm.length <= expectedPrefix.length) {
      throw new Error(`Path escapes configured tax_path: ${JSON.stringify(fullPath)}`);
    }
    return norm;
  }

  private resolveRelativeSubpath(relativeSubpath: string): [string, string] {
    if (typeof relativeSubpath !== 'string' || !relativeSubpath.trim()) {
      throw new Error('relative_subpath must be a non-empty string');
    }
    const raw = relativeSubpath.trim();
    if (raw.startsWith('/') || raw.endsWith('/')) {
      throw new Error('relative_subpath must be relative without leading/trailing slash');
    }
    const unquoted = safeDecodeURIComponent(raw);
    if (hasUnsafePathChars(raw) || hasUnsafePathChars(unquoted) || unquoted.startsWith('/')) {
      throw new Error('Invalid relative_subpath: traversal or unsafe characters');
    }

    const normRel = normalizeNextcloudPath(`/${unquoted}`);
    if (normRel === '/') {
      throw new Error('relative_subpath must reference a file');
    }
    const rel = normRel.replace(/^\/+/, '');
    const fullPath = this.taxPath === '/' ? `/${rel}` : `${this.taxPath}/${rel}`;
    this.validateFullPath(fullPath);
    return [fullPath, rel];
  }

  private async request(
    method: string,
    url: string,
    opts?: {
      headers?: Record<string, string>;
      body?: string | Uint8Array;
    },
  ): Promise<Response> {
    return fetch(url, {
      method,
      headers: {
        Authorization: this.authHeader(),
        ...(opts?.headers ?? {}),
      },
      body: opts?.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutSeconds * 1000),
    });
  }

  /**
   * Perform a lightweight Depth: 0 PROPFIND and return reachability + sanitized status.
   */
  async testConnection(): Promise<NextcloudConnectionStatus> {
    const url = this.buildDavUrl(this.taxPath, true);
    try {
      const resp = await this.request('PROPFIND', url, {
        headers: {
          Depth: '0',
          'Content-Type': 'application/xml; charset=utf-8',
        },
        body: PROPFIND_BODY,
      });
      await resp.arrayBuffer();
      if (resp.status === 200 || resp.status === 207) {
        return {
          reachable: true,
          status: 'ok',
          http_status: resp.status,
          tax_path: this.taxPath,
        };
      }
      return {
        reachable: false,
        status: `http_${resp.status}`,
        http_status: resp.status,
        tax_path: this.taxPath,
        error: this.sanitize(`Nextcloud PROPFIND returned HTTP ${resp.status}`),
      };
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      const msg = err instanceof Error ? err.message : String(err);
      return {
        reachable: false,
        status: 'error',
        http_status: null,
        tax_path: this.taxPath,
        error: this.sanitize(`${name}: ${msg}`),
      };
    }
  }

  /**
   * Discover all PDFs under tax_path via Depth: infinity PROPFIND.
   */
  async listPdfs(): Promise<RemotePdfEntry[]> {
    const url = this.buildDavUrl(this.taxPath, true);
    let bodyBuf: Buffer;
    try {
      const resp = await this.request('PROPFIND', url, {
        headers: {
          Depth: 'infinity',
          'Content-Type': 'application/xml; charset=utf-8',
        },
        body: PROPFIND_BODY,
      });
      const arr = await resp.arrayBuffer();
      bodyBuf = Buffer.from(arr);
      if (resp.status !== 200 && resp.status !== 207) {
        throw new NextcloudError(
          this.sanitize(`Nextcloud PROPFIND failed with HTTP ${resp.status}`),
        );
      }
    } catch (err) {
      if (err instanceof NextcloudError) {
        throw err;
      }
      const name = err instanceof Error ? err.name : 'Error';
      const msg = err instanceof Error ? err.message : String(err);
      throw new NextcloudError(this.sanitize(`Nextcloud PROPFIND request failed: ${name}: ${msg}`));
    }

    return parsePropfindXml(bodyBuf, this.davPrefix, this.taxPath);
  }

  /**
   * Download a PDF strictly within tax_path, enforcing MAX_PDF_BYTES.
   */
  async downloadPdf(fullPath: string): Promise<Buffer> {
    const normFull = this.validateFullPath(fullPath);
    const url = this.buildDavUrl(normFull);

    try {
      const resp = await this.request('GET', url);
      if (resp.status !== 200) {
        await resp.arrayBuffer().catch(() => {});
        throw new NextcloudError(this.sanitize(`Nextcloud GET failed with HTTP ${resp.status}`));
      }

      const contentLength = resp.headers.get('content-length');
      if (contentLength !== null) {
        const trimmed = contentLength.trim();
        if (!/^\d+$/.test(trimmed)) {
          await resp.body?.cancel().catch(() => {});
          throw new NextcloudError('Invalid Content-Length header from Nextcloud');
        }
        const declared = Number.parseInt(trimmed, 10);
        if (declared > MAX_PDF_BYTES) {
          await resp.body?.cancel().catch(() => {});
          throw new NextcloudError(
            `Remote PDF exceeds maximum allowed size of ${MAX_PDF_BYTES} bytes`,
          );
        }
      }

      if (!resp.body) {
        return Buffer.alloc(0);
      }

      const reader = resp.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          if (total + value.byteLength > MAX_PDF_BYTES) {
            await reader.cancel().catch(() => {});
            throw new NextcloudError(
              `Remote PDF exceeds maximum allowed size of ${MAX_PDF_BYTES} bytes`,
            );
          }
          chunks.push(Buffer.from(value));
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    } catch (err) {
      if (err instanceof NextcloudError) {
        throw err;
      }
      const name = err instanceof Error ? err.name : 'Error';
      const msg = err instanceof Error ? err.message : String(err);
      throw new NextcloudError(this.sanitize(`Nextcloud GET request failed: ${name}: ${msg}`));
    }
  }

  private async ensureParentDirs(fullPath: string): Promise<void> {
    const parent = path.posix.dirname(fullPath);
    const segments = parent.split('/').filter(Boolean);
    let cumulative = '';
    for (const seg of segments) {
      cumulative = `${cumulative}/${seg}`;
      const dirUrl = this.buildDavUrl(cumulative);
      const resp = await this.request('MKCOL', dirUrl);
      await resp.arrayBuffer().catch(() => {});
      if (![200, 201, 204, 405].includes(resp.status)) {
        throw new NextcloudError(this.sanitize(`Nextcloud MKCOL failed with HTTP ${resp.status}`));
      }
    }
  }

  /**
   * Append-only upload via MKCOL + PUT; never issues DELETE or MOVE.
   */
  async uploadPdf(
    relativeSubpath: string,
    data: Buffer | Uint8Array,
    opts?: { ifNoneMatch?: boolean },
  ): Promise<RemotePdfEntry> {
    const [fullPath, relPath] = this.resolveRelativeSubpath(relativeSubpath);
    if (!(data instanceof Uint8Array)) {
      throw new TypeError('data must be bytes');
    }
    const rawData = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (rawData.length > MAX_PDF_BYTES) {
      throw new Error(`PDF exceeds maximum allowed size of ${MAX_PDF_BYTES} bytes`);
    }

    const fileUrl = this.buildDavUrl(fullPath);
    const headers: Record<string, string> = { 'Content-Type': 'application/pdf' };
    if (opts?.ifNoneMatch) {
      headers['If-None-Match'] = '*';
    }

    let etag = '';
    try {
      await this.ensureParentDirs(fullPath);
      const resp = await this.request('PUT', fileUrl, { headers, body: rawData });
      await resp.arrayBuffer().catch(() => {});
      if (resp.status === 412) {
        throw new NextcloudConflictError(
          this.sanitize('Nextcloud PUT failed with HTTP 412 (destination already exists)'),
        );
      }
      if (![200, 201, 204].includes(resp.status)) {
        throw new NextcloudError(this.sanitize(`Nextcloud PUT failed with HTTP ${resp.status}`));
      }
      etag = (resp.headers.get('etag') ?? '').trim();
    } catch (err) {
      if (err instanceof NextcloudError) {
        throw err;
      }
      const name = err instanceof Error ? err.name : 'Error';
      const msg = err instanceof Error ? err.message : String(err);
      throw new NextcloudError(this.sanitize(`Nextcloud PUT request failed: ${name}: ${msg}`));
    }

    const parentDir = path.posix.dirname(relPath);
    const folderPath = parentDir && parentDir !== '.' ? `/${parentDir}` : '/';
    return {
      relativePath: relPath,
      fullPath,
      filename: path.posix.basename(relPath),
      etag,
      sizeBytes: rawData.length,
      taxYear: inferTaxYearFromPath(relPath),
      folderPath,
    };
  }

  /**
   * Move/rename a PDF strictly within tax_path via MKCOL + WebDAV MOVE (Overwrite: F; never DELETE).
   */
  async movePdf(sourceFullPath: string, destRelativeSubpath: string): Promise<RemotePdfEntry> {
    const normSource = this.validateFullPath(sourceFullPath);
    if (!normSource.toLowerCase().endsWith('.pdf')) {
      throw new Error(
        `source_full_path must reference a .pdf file: ${JSON.stringify(sourceFullPath)}`,
      );
    }

    const [destFullPath, destRelPath] = this.resolveRelativeSubpath(destRelativeSubpath);
    if (!destRelPath.toLowerCase().endsWith('.pdf')) {
      throw new Error(
        `dest_relative_subpath must end with .pdf: ${JSON.stringify(destRelativeSubpath)}`,
      );
    }

    const sourceUrl = this.buildDavUrl(normSource);
    const destUrl = this.buildDavUrl(destFullPath);
    const headers = {
      Destination: destUrl,
      Overwrite: 'F',
    };

    let etag = '';
    try {
      await this.ensureParentDirs(destFullPath);
      const resp = await this.request('MOVE', sourceUrl, { headers });
      await resp.arrayBuffer().catch(() => {});
      if (resp.status === 412) {
        throw new NextcloudConflictError(
          this.sanitize('Nextcloud MOVE failed with HTTP 412 (destination already exists)'),
        );
      }
      if (![200, 201, 204].includes(resp.status)) {
        throw new NextcloudError(this.sanitize(`Nextcloud MOVE failed with HTTP ${resp.status}`));
      }
      etag = (resp.headers.get('etag') ?? '').trim();
    } catch (err) {
      if (err instanceof NextcloudError) {
        throw err;
      }
      const name = err instanceof Error ? err.name : 'Error';
      const msg = err instanceof Error ? err.message : String(err);
      throw new NextcloudError(this.sanitize(`Nextcloud MOVE request failed: ${name}: ${msg}`));
    }

    const parentDir = path.posix.dirname(destRelPath);
    const folderPath = parentDir && parentDir !== '.' ? `/${parentDir}` : '/';
    return {
      relativePath: destRelPath,
      fullPath: destFullPath,
      filename: path.posix.basename(destRelPath),
      etag,
      sizeBytes: 0,
      taxYear: inferTaxYearFromPath(destRelPath),
      folderPath,
    };
  }

  /**
   * Delete a PDF strictly within tax_path via WebDAV DELETE.
   * Treats HTTP 404 as already missing so callers can safely clean up local state.
   */
  async deletePdf(fullPath: string): Promise<{ deleted: boolean; alreadyMissing: boolean }> {
    const normTarget = this.validateFullPath(fullPath);
    if (!normTarget.toLowerCase().endsWith('.pdf')) {
      throw new Error(`fullPath must reference a .pdf file: ${JSON.stringify(fullPath)}`);
    }

    const fileUrl = this.buildDavUrl(normTarget);
    try {
      const resp = await this.request('DELETE', fileUrl);
      await resp.arrayBuffer().catch(() => {});
      if (resp.status === 404) {
        return { deleted: false, alreadyMissing: true };
      }
      if ([200, 204].includes(resp.status)) {
        return { deleted: true, alreadyMissing: false };
      }
      throw new NextcloudError(this.sanitize(`Nextcloud DELETE failed with HTTP ${resp.status}`));
    } catch (err) {
      if (err instanceof NextcloudError) {
        throw err;
      }
      const name = err instanceof Error ? err.name : 'Error';
      const msg = err instanceof Error ? err.message : String(err);
      throw new NextcloudError(this.sanitize(`Nextcloud DELETE request failed: ${name}: ${msg}`));
    }
  }
}
