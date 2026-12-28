import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, existsSync, lstatSync, mkdirSync, chmodSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import type {
  PdfInspectionResult,
  SafePdfCachePort,
  ExtractionStatus,
  PdfTable,
} from '@w2fu/shared';

export const MAX_PDF_BYTES = 25 * 1024 * 1024;

const CACHE_FILENAME_RE = /^[0-9a-f]{32}\.pdf$/;

export type { PdfInspectionResult };

/**
 * Raised when a file fails extension, size, or PDF magic-header validation.
 */
export class PdfValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfValidationError';
  }
}

function toBuffer(data: Buffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (data instanceof Uint8Array) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new PdfValidationError('PDF payload must be bytes');
}

/**
 * Validate PDF extension, non-empty size limit, and magic header; return hex SHA-256.
 */
export function validatePdfBytes(data: Buffer | Uint8Array, filename: string): string {
  if (typeof filename !== 'string' || path.extname(filename).toLowerCase() !== '.pdf') {
    throw new PdfValidationError('Invalid file extension; expected a .pdf filename');
  }

  if (!(data instanceof Uint8Array)) {
    throw new PdfValidationError('PDF payload must be bytes');
  }
  const raw = toBuffer(data);

  if (raw.length === 0) {
    throw new PdfValidationError('PDF file is empty (0 bytes)');
  }
  if (raw.length > MAX_PDF_BYTES) {
    throw new PdfValidationError(`PDF exceeds maximum allowed size of ${MAX_PDF_BYTES} bytes`);
  }
  if (raw.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new PdfValidationError('Invalid PDF magic header; expected %PDF-');
  }

  return createHash('sha256').update(raw).digest('hex');
}

/**
 * UUID-keyed local PDF cache with strict path-traversal protection and 0o600 storage.
 */
export class SafePdfCache implements SafePdfCachePort {
  private readonly root: string;

  constructor(cacheDir: string) {
    this.root = path.resolve(cacheDir);
  }

  private ensureCacheDir(): void {
    if (!existsSync(this.root)) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      chmodSync(this.root, 0o700);
    }
  }

  /**
   * Resolve a cache filename strictly within cache_dir or throw Error.
   */
  resolvePath(cacheFilename: string): string {
    if (typeof cacheFilename !== 'string' || !cacheFilename) {
      throw new Error('Invalid cache filename');
    }
    if (path.basename(cacheFilename) !== cacheFilename) {
      throw new Error('Invalid cache filename: path separators are not permitted');
    }
    if (!CACHE_FILENAME_RE.test(cacheFilename)) {
      throw new Error('Invalid cache filename: expected <uuid4_hex>.pdf');
    }

    const candidate = path.join(this.root, cacheFilename);
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink()) {
        throw new Error('Invalid cache filename: symlinks are not permitted');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    const resolved = path.resolve(candidate);
    const rootPrefix = this.root.replace(/\/+$/, '') + path.sep;
    if (!resolved.startsWith(rootPrefix)) {
      throw new Error('Invalid cache filename: escapes cache directory');
    }
    return resolved;
  }

  /**
   * Atomically write bytes to a new UUID-named .pdf file with 0o600 permissions.
   */
  async store(data: Buffer | Uint8Array): Promise<string> {
    if (!(data instanceof Uint8Array)) {
      throw new TypeError('data must be bytes');
    }
    const raw = toBuffer(data);

    this.ensureCacheDir();
    const cacheFilename = `${randomBytes(16).toString('hex')}.pdf`;
    const targetPath = this.resolvePath(cacheFilename);

    const tmpName = `.tmp-${randomBytes(8).toString('hex')}.pdf`;
    const tmpPath = path.join(this.root, tmpName);
    let wroteTmp = false;

    try {
      const fh = await fs.open(tmpPath, 'w', 0o600);
      wroteTmp = true;
      try {
        await fh.writeFile(raw);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, targetPath);
      wroteTmp = false;
    } finally {
      if (wroteTmp) {
        await fs.unlink(tmpPath).catch(() => {});
      }
    }

    return cacheFilename;
  }

  /**
   * Read cached PDF bytes safely without following symlinks.
   */
  async read(cacheFilename: string): Promise<Buffer> {
    const targetPath = this.resolvePath(cacheFilename);
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const fh = await fs.open(targetPath, fsConstants.O_RDONLY | noFollow);
    try {
      return await fh.readFile();
    } finally {
      await fh.close();
    }
  }

  /**
   * Remove a cached PDF file safely within cache_dir; ignores ENOENT if already removed.
   */
  async remove(cacheFilename: string): Promise<void> {
    const targetPath = this.resolvePath(cacheFilename);
    try {
      await fs.unlink(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }
}

function stripNul(text: string): string {
  return text.replaceAll('\x00', '');
}

function normalizeTables(rawTables: PdfTable[] | null | undefined): PdfTable[] {
  const normalized: PdfTable[] = [];
  for (const table of rawTables ?? []) {
    if (!table || table.length === 0) {
      continue;
    }
    const rows: (string | null)[][] = [];
    for (const row of table) {
      if (!row) {
        continue;
      }
      rows.push(
        row.map((cell) => (cell === null || cell === undefined ? null : stripNul(String(cell)))),
      );
    }
    if (rows.length > 0) {
      normalized.push(rows);
    }
  }
  return normalized;
}

function sanitizeErrorMessage(err: unknown): string {
  const name = err instanceof Error && err.name ? err.name : 'Error';
  const rawMsg = err instanceof Error ? err.message : String(err);
  const detail = stripNul(rawMsg).trim().split(/\s+/).join(' ');
  const summary = detail ? `${name}: ${detail}` : name;
  return summary.slice(0, 300);
}

// --- PDF.js text & table extraction helpers ---

interface PositionedSpan {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

function reconstructLines(spans: PositionedSpan[]): string {
  if (spans.length === 0) {
    return '';
  }

  // Filter out synthetic space-only zero-height runs emitted by pdfjs between distant columns
  const meaningful = spans.filter((s) => !(s.height === 0 && s.str.trim() === ''));
  if (meaningful.length === 0) {
    return '';
  }

  const sorted = [...meaningful].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: PositionedSpan[][] = [];

  for (const span of sorted) {
    const lastLine = lines[lines.length - 1];
    if (!lastLine) {
      lines.push([span]);
      continue;
    }
    const refY = lastLine[0]!.y;
    const fontH = Math.max(span.height, lastLine[0]!.height, 8);
    if (Math.abs(span.y - refY) <= Math.max(2.0, fontH * 0.35)) {
      lastLine.push(span);
    } else {
      lines.push([span]);
    }
  }

  const textLines: string[] = [];
  for (const line of lines) {
    line.sort((a, b) => a.x - b.x);
    let lineText = '';
    let prevEndX: number | null = null;
    for (const span of line) {
      const piece = stripNul(span.str);
      if (!piece) continue;
      if (prevEndX !== null) {
        const gap = span.x - prevEndX;
        const fontH = Math.max(span.height, 8);
        if (gap > fontH * 0.15 && !lineText.endsWith(' ') && !piece.startsWith(' ')) {
          lineText += ' ';
        }
      }
      lineText += piece;
      prevEndX = Math.max(prevEndX ?? span.x + span.width, span.x + span.width);
    }
    const trimmed = lineText.trim();
    if (trimmed) {
      textLines.push(trimmed);
    }
  }

  return textLines.join('\n');
}

type Matrix6 = [number, number, number, number, number, number];
type Point2D = [number, number];

interface Segment2D {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const IDENTITY_MATRIX: Matrix6 = [1, 0, 0, 1, 0, 0];

function multiplyMatrix(m: Matrix6, t: Matrix6): Matrix6 {
  return [
    m[0] * t[0] + m[2] * t[1],
    m[1] * t[0] + m[3] * t[1],
    m[0] * t[2] + m[2] * t[3],
    m[1] * t[2] + m[3] * t[3],
    m[0] * t[4] + m[2] * t[5] + m[4],
    m[1] * t[4] + m[3] * t[5] + m[5],
  ];
}

function applyMatrix(m: Matrix6, x: number, y: number): Point2D {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

const DRAW_OPS_MOVE_TO = 0;
const DRAW_OPS_LINE_TO = 1;
const DRAW_OPS_CURVE_TO = 2;
const DRAW_OPS_QUAD_TO = 3;
const DRAW_OPS_CLOSE_PATH = 4;

const STROKE_OP_CODES = new Set<number>([
  pdfjs.OPS.stroke,
  pdfjs.OPS.closeStroke,
  pdfjs.OPS.fillStroke,
  pdfjs.OPS.eoFillStroke,
  pdfjs.OPS.closeFillStroke,
  pdfjs.OPS.closeEOFillStroke,
]);

const FILL_OP_CODES = new Set<number>([pdfjs.OPS.fill, pdfjs.OPS.eoFill]);

function extractSegmentsFromDrawOps(
  dataArr: ArrayLike<number>,
  ctm: Matrix6,
  isStroke: boolean,
  isFill: boolean,
): Segment2D[] {
  const segs: Segment2D[] = [];
  let cur: Point2D | null = null;
  let start: Point2D | null = null;
  const subPoints: Point2D[] = [];

  for (let i = 0; i < dataArr.length;) {
    const op = dataArr[i++];
    if (op === DRAW_OPS_MOVE_TO) {
      const x = dataArr[i++] ?? 0;
      const y = dataArr[i++] ?? 0;
      const pt = applyMatrix(ctm, x, y);
      cur = pt;
      start = pt;
      subPoints.push(pt);
    } else if (op === DRAW_OPS_LINE_TO) {
      const x = dataArr[i++] ?? 0;
      const y = dataArr[i++] ?? 0;
      const pt = applyMatrix(ctm, x, y);
      if (cur !== null && isStroke) {
        segs.push({ x1: cur[0], y1: cur[1], x2: pt[0], y2: pt[1] });
      }
      cur = pt;
      subPoints.push(pt);
    } else if (op === DRAW_OPS_CURVE_TO) {
      i += 4;
      const x = dataArr[i++] ?? 0;
      const y = dataArr[i++] ?? 0;
      const pt = applyMatrix(ctm, x, y);
      cur = pt;
    } else if (op === DRAW_OPS_QUAD_TO) {
      i += 2;
      const x = dataArr[i++] ?? 0;
      const y = dataArr[i++] ?? 0;
      const pt = applyMatrix(ctm, x, y);
      cur = pt;
    } else if (op === DRAW_OPS_CLOSE_PATH) {
      if (cur !== null && start !== null && isStroke) {
        if (Math.hypot(cur[0] - start[0], cur[1] - start[1]) > 0.5) {
          segs.push({ x1: cur[0], y1: cur[1], x2: start[0], y2: start[1] });
        }
      }
      cur = start;
    } else {
      break;
    }
  }

  // Handle filled thin rectangles used as table rules in many generated PDFs
  if (isFill && !isStroke && subPoints.length === 4) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [px, py] of subPoints) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const w = maxX - minX;
    const h = maxY - minY;
    if (h <= 3 && w >= 10) {
      const midY = (minY + maxY) / 2;
      segs.push({ x1: minX, y1: midY, x2: maxX, y2: midY });
    } else if (w <= 3 && h >= 10) {
      const midX = (minX + maxX) / 2;
      segs.push({ x1: midX, y1: minY, x2: midX, y2: maxY });
    }
  }

  return segs;
}

interface HLine {
  y: number;
  xMin: number;
  xMax: number;
}

interface VLine {
  x: number;
  yMin: number;
  yMax: number;
}

function clusterCoords(values: number[], tol = 2.0): number[] {
  if (values.length === 0) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const clusters: number[][] = [[sorted[0]!]];
  for (let i = 1; i < sorted.length; i += 1) {
    const val = sorted[i]!;
    const lastCluster = clusters[clusters.length - 1]!;
    const avg = lastCluster.reduce((s, v) => s + v, 0) / lastCluster.length;
    if (Math.abs(val - avg) <= tol) {
      lastCluster.push(val);
    } else {
      clusters.push([val]);
    }
  }
  return clusters.map((c) => c.reduce((s, v) => s + v, 0) / c.length);
}

function extractTablesFromPage(
  opList: { fnArray: number[]; argsArray: unknown[] },
  spans: PositionedSpan[],
): PdfTable[] {
  const ctmStack: Matrix6[] = [];
  let ctm: Matrix6 = [...IDENTITY_MATRIX];
  let pendingSegments: Segment2D[] = [];
  let pendingCur: Point2D | null = null;
  let pendingStart: Point2D | null = null;
  const segments: Segment2D[] = [];

  for (let idx = 0; idx < opList.fnArray.length; idx += 1) {
    const fn = opList.fnArray[idx];
    const args = opList.argsArray[idx] as unknown[] | undefined;

    if (fn === pdfjs.OPS.save) {
      ctmStack.push([...ctm] as Matrix6);
    } else if (fn === pdfjs.OPS.restore) {
      ctm = ctmStack.pop() ?? ([...IDENTITY_MATRIX] as Matrix6);
    } else if (fn === pdfjs.OPS.transform && Array.isArray(args) && args.length >= 6) {
      ctm = multiplyMatrix(ctm, [
        Number(args[0]),
        Number(args[1]),
        Number(args[2]),
        Number(args[3]),
        Number(args[4]),
        Number(args[5]),
      ]);
    } else if (fn === pdfjs.OPS.constructPath && Array.isArray(args)) {
      const subOp = Number(args[0]);
      const dataWrapper = args[1] as unknown[];
      const dataArr = Array.isArray(dataWrapper) ? dataWrapper[0] : dataWrapper;
      const isStroke = STROKE_OP_CODES.has(subOp);
      const isFill = FILL_OP_CODES.has(subOp);
      if (
        (isStroke || isFill) &&
        dataArr &&
        typeof (dataArr as ArrayLike<number>).length === 'number'
      ) {
        segments.push(
          ...extractSegmentsFromDrawOps(dataArr as ArrayLike<number>, ctm, isStroke, isFill),
        );
      }
    } else if (fn === pdfjs.OPS.moveTo && Array.isArray(args)) {
      const pt = applyMatrix(ctm, Number(args[0]), Number(args[1]));
      pendingCur = pt;
      pendingStart = pt;
    } else if (fn === pdfjs.OPS.lineTo && Array.isArray(args)) {
      const pt = applyMatrix(ctm, Number(args[0]), Number(args[1]));
      if (pendingCur !== null) {
        pendingSegments.push({ x1: pendingCur[0], y1: pendingCur[1], x2: pt[0], y2: pt[1] });
      }
      pendingCur = pt;
    } else if (fn === pdfjs.OPS.rectangle && Array.isArray(args)) {
      const x = Number(args[0]);
      const y = Number(args[1]);
      const w = Number(args[2]);
      const h = Number(args[3]);
      const p1 = applyMatrix(ctm, x, y);
      const p2 = applyMatrix(ctm, x + w, y);
      const p3 = applyMatrix(ctm, x + w, y + h);
      const p4 = applyMatrix(ctm, x, y + h);
      pendingSegments.push(
        { x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] },
        { x1: p2[0], y1: p2[1], x2: p3[0], y2: p3[1] },
        { x1: p3[0], y1: p3[1], x2: p4[0], y2: p4[1] },
        { x1: p4[0], y1: p4[1], x2: p1[0], y2: p1[1] },
      );
      pendingCur = p1;
      pendingStart = p1;
    } else if (fn === pdfjs.OPS.closePath) {
      if (pendingCur !== null && pendingStart !== null) {
        pendingSegments.push({
          x1: pendingCur[0],
          y1: pendingCur[1],
          x2: pendingStart[0],
          y2: pendingStart[1],
        });
      }
      pendingCur = pendingStart;
    } else if (fn !== undefined && STROKE_OP_CODES.has(fn)) {
      segments.push(...pendingSegments);
      pendingSegments = [];
    } else if (fn === pdfjs.OPS.endPath || (fn !== undefined && FILL_OP_CODES.has(fn))) {
      pendingSegments = [];
    }
  }

  const hLines: HLine[] = [];
  const vLines: VLine[] = [];
  for (const seg of segments) {
    const dx = Math.abs(seg.x2 - seg.x1);
    const dy = Math.abs(seg.y2 - seg.y1);
    if (dy <= 1.5 && dx >= 5) {
      hLines.push({
        y: (seg.y1 + seg.y2) / 2,
        xMin: Math.min(seg.x1, seg.x2),
        xMax: Math.max(seg.x1, seg.x2),
      });
    } else if (dx <= 1.5 && dy >= 5) {
      vLines.push({
        x: (seg.x1 + seg.x2) / 2,
        yMin: Math.min(seg.y1, seg.y2),
        yMax: Math.max(seg.y1, seg.y2),
      });
    }
  }

  if (hLines.length < 2 || vLines.length < 2) {
    return [];
  }

  // Group intersecting H and V lines into connected grid components (tables)
  const hCount = hLines.length;
  const vCount = vLines.length;
  const visitedH = new Array<boolean>(hCount).fill(false);
  const visitedV = new Array<boolean>(vCount).fill(false);
  const tol = 3.0;

  const intersects = (h: HLine, v: VLine): boolean =>
    v.x >= h.xMin - tol && v.x <= h.xMax + tol && h.y >= v.yMin - tol && h.y <= v.yMax + tol;

  const tables: PdfTable[] = [];
  const meaningfulSpans = spans.filter(
    (s) => !(s.height === 0 && s.str.trim() === '') && s.str.trim() !== '',
  );

  for (let startH = 0; startH < hCount; startH += 1) {
    if (visitedH[startH]) continue;
    const compH: HLine[] = [];
    const compV: VLine[] = [];
    const queue: { type: 'h' | 'v'; idx: number }[] = [{ type: 'h', idx: startH }];
    visitedH[startH] = true;

    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.type === 'h') {
        const h = hLines[cur.idx]!;
        compH.push(h);
        for (let vi = 0; vi < vCount; vi += 1) {
          if (!visitedV[vi] && intersects(h, vLines[vi]!)) {
            visitedV[vi] = true;
            queue.push({ type: 'v', idx: vi });
          }
        }
      } else {
        const v = vLines[cur.idx]!;
        compV.push(v);
        for (let hi = 0; hi < hCount; hi += 1) {
          if (!visitedH[hi] && intersects(hLines[hi]!, v)) {
            visitedH[hi] = true;
            queue.push({ type: 'h', idx: hi });
          }
        }
      }
    }

    const rowBounds = clusterCoords(
      compH.map((h) => h.y),
      2.0,
    ).sort((a, b) => b - a); // top-to-bottom (descending PDF Y)
    const colBounds = clusterCoords(
      compV.map((v) => v.x),
      2.0,
    ).sort((a, b) => a - b); // left-to-right (ascending PDF X)

    const numRows = rowBounds.length - 1;
    const numCols = colBounds.length - 1;
    if (numRows < 1 || numCols < 1 || (numRows === 1 && numCols === 1)) {
      continue;
    }

    const cellSpans: PositionedSpan[][][] = Array.from({ length: numRows }, () =>
      Array.from({ length: numCols }, () => []),
    );

    let populatedCells = 0;
    for (const sp of meaningfulSpans) {
      const cx = sp.x + Math.max(0, sp.width) / 2;
      const cy = sp.y + Math.max(0, sp.height) * 0.35;

      let rowIdx = -1;
      for (let r = 0; r < numRows; r += 1) {
        if (cy <= rowBounds[r]! + 2 && cy >= rowBounds[r + 1]! - 2) {
          rowIdx = r;
          break;
        }
      }
      if (rowIdx === -1) continue;

      let colIdx = -1;
      for (let c = 0; c < numCols; c += 1) {
        if (cx >= colBounds[c]! - 2 && cx <= colBounds[c + 1]! + 2) {
          colIdx = c;
          break;
        }
      }
      if (colIdx === -1) continue;

      cellSpans[rowIdx]![colIdx]!.push(sp);
    }

    const rows: (string | null)[][] = [];
    for (let r = 0; r < numRows; r += 1) {
      const rowCells: (string | null)[] = [];
      for (let c = 0; c < numCols; c += 1) {
        const text = reconstructLines(cellSpans[r]![c]!);
        if (text) populatedCells += 1;
        rowCells.push(text);
      }
      rows.push(rowCells);
    }

    if (populatedCells > 0) {
      tables.push(rows);
    }
  }

  return tables;
}

async function defaultExtractPages(
  rawBytes: Uint8Array,
): Promise<{ rawText: string; tables: PdfTable[] }[]> {
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(rawBytes),
    verbosity: 0,
  });

  const doc = await loadingTask.promise;
  try {
    const pages: { rawText: string; tables: PdfTable[] }[] = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent();
        const spans: PositionedSpan[] = [];
        for (const item of textContent.items) {
          if (!item || typeof item !== 'object' || !('str' in item)) {
            continue;
          }
          const t = item.transform as number[];
          const height =
            typeof item.height === 'number' && item.height > 0
              ? item.height
              : Math.hypot(t[2] ?? 0, t[3] ?? 0);
          spans.push({
            str: String(item.str),
            x: Number(t[4] ?? 0),
            y: Number(t[5] ?? 0),
            width: Number(item.width ?? 0),
            height,
          });
        }
        const rawText = reconstructLines(spans);
        const opList = await page.getOperatorList();
        const tables = extractTablesFromPage(opList, spans);
        pages.push({ rawText, tables });
      } finally {
        page.cleanup();
      }
    }
    return pages;
  } finally {
    await doc.destroy();
  }
}

function isPasswordError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const e = err as { name?: unknown; code?: unknown };
  return (
    e.name === 'PasswordException' ||
    e.code === pdfjs.PasswordResponses.NEED_PASSWORD ||
    e.code === pdfjs.PasswordResponses.INCORRECT_PASSWORD
  );
}

/**
 * Validate PDF bytes, check encryption, and extract per-page text and tables.
 */
export async function inspectPdfBytes(
  data: Buffer | Uint8Array,
  filename: string,
  opts?: {
    extractPages?: (data: Uint8Array) => Promise<{ rawText: string; tables: PdfTable[] }[]>;
  },
): Promise<PdfInspectionResult> {
  const sha256 = validatePdfBytes(data, filename);
  const raw = toBuffer(data);
  const sizeBytes = raw.length;

  let extractedPages: { rawText: string; tables: PdfTable[] }[];
  try {
    const extractor = opts?.extractPages ?? defaultExtractPages;
    extractedPages = await extractor(raw);
  } catch (err) {
    if (isPasswordError(err)) {
      return {
        sha256,
        sizeBytes,
        extractionStatus: 'encrypted_pdf',
        pageCount: 0,
        textCharCount: 0,
        pages: [],
        errorMessage: null,
      };
    }
    return {
      sha256,
      sizeBytes,
      extractionStatus: 'error',
      pageCount: 0,
      textCharCount: 0,
      pages: [],
      errorMessage: sanitizeErrorMessage(err),
    };
  }

  const pages: PdfInspectionResult['pages'] = [];
  let nonWhitespaceChars = 0;

  for (let i = 0; i < extractedPages.length; i += 1) {
    const p = extractedPages[i]!;
    const rawText = stripNul(p.rawText || '');
    const tablesJson = normalizeTables(p.tables);
    const strippedWs = rawText.replace(/\s+/g, '');
    nonWhitespaceChars += strippedWs.length;
    pages.push({
      page_number: i + 1,
      raw_text: rawText,
      tables_json: tablesJson,
    });
  }

  const extractionStatus: ExtractionStatus =
    nonWhitespaceChars === 0 ? 'scanned_no_text' : 'extracted';

  return {
    sha256,
    sizeBytes,
    extractionStatus,
    pageCount: pages.length,
    textCharCount: nonWhitespaceChars,
    pages,
    errorMessage: null,
  };
}
