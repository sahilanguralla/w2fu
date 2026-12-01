import type { AutoFilerPort, NextcloudClientPort, RemotePdfEntry } from '../shared/contracts.js';
import type {
  AutoFilingApplyResponse,
  AutoFilingPreviewItem,
  AutoFilingUndoResponse,
  DocumentRecord,
  OwnerRole,
} from '../shared/types.js';
import type { DatabasePort } from './types/db.js';
import { normalizeNextcloudPath } from './config.js';
import { NextcloudConflictError, inferTaxYearFromPath } from './nextcloud-client.js';
import { DEFAULT_HOUSEHOLD_SETTINGS, getOwnerDisplayMap } from './state-registry.js';

export const OWNER_FOLDERS: Record<OwnerRole, string> = getOwnerDisplayMap(
  DEFAULT_HOUSEHOLD_SETTINGS,
);

export const CATEGORY_FOLDERS: Record<string, string> = {
  payslip: 'Payslips',
  rsu_statement: 'RSU - Shareworks',
  bank_statement: 'Bank',
  brokerage_statement: 'Brokerage',
  retirement_401k: 'Brokerage',
  retirement_ira: 'Brokerage',
  roth: 'Brokerage',
  plan_529: 'Brokerage',
  credit_card: 'Credit Cards',
  form_1099_int: '1099s',
  form_1099_div: '1099s',
  form_1099_b: '1099s',
  form_1099_consolidated: '1099s',
  w2: 'W-2',
  tax_return: 'Tax Returns',
};

const LOW_CONFIDENCE_THRESHOLD = 0.65;
const COLLISION_SUFFIX_RE = /^(.*)\s+\((\d+)\)$/;

function sanitizeFilename(rawName: string | null | undefined, fallback = 'document.pdf'): string {
  const leaf = (rawName ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  let raw = leaf.replaceAll('\x00', '').trim().replaceAll('..', '');
  if (!raw || raw === '.' || raw === '..') {
    raw = fallback;
  }
  if (!raw.toLowerCase().endsWith('.pdf')) {
    raw = `${raw}.pdf`;
  }
  return raw;
}

function validTaxYear(val: unknown): number | null {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 2000 && val <= 2099) {
    return val;
  }
  return null;
}

/** Deterministic Nextcloud auto-filer with dry-run preview, collision safety, and undo. */
export class AutoFiler implements AutoFilerPort {
  readonly db: DatabasePort;
  readonly nextcloudClient: NextcloudClientPort;

  constructor(db: DatabasePort, nextcloudClient: NextcloudClientPort) {
    this.db = db;
    this.nextcloudClient = nextcloudClient;
  }

  private taxPath(): string {
    const raw = this.nextcloudClient.taxPath;
    if (typeof raw !== 'string' || !raw.trim()) {
      return '/';
    }
    return normalizeNextcloudPath(raw);
  }

  private toFullPath(relativeSubpath: string): string {
    const tp = this.taxPath();
    return tp === '/' ? `/${relativeSubpath}` : `${tp}/${relativeSubpath}`;
  }

  private toRelativeSubpath(fullPath: string): string {
    const normFull = normalizeNextcloudPath(fullPath);
    const tp = this.taxPath();
    const prefix = tp === '/' ? '/' : `${tp}/`;
    if (!normFull.startsWith(prefix) || normFull.length <= prefix.length) {
      throw new Error(`Path escapes configured tax_path: ${JSON.stringify(fullPath)}`);
    }
    return normFull.slice(prefix.length);
  }

  private pickNonCollidingSubpath(
    baseRel: string,
    currentPath: string | null,
    existingPaths: Set<string>,
  ): [string, boolean] {
    const baseFull = this.toFullPath(baseRel);
    if (currentPath === baseFull) {
      return [baseRel, true];
    }
    if (!existingPaths.has(baseFull)) {
      return [baseRel, false];
    }

    const stem = baseRel.toLowerCase().endsWith('.pdf') ? baseRel.slice(0, -4) : baseRel;
    for (let idx = 2; idx < 1000; idx += 1) {
      const candidateRel = `${stem} (${idx}).pdf`;
      const candidateFull = this.toFullPath(candidateRel);
      if (currentPath === candidateFull) {
        return [candidateRel, true];
      }
      if (!existingPaths.has(candidateFull)) {
        return [candidateRel, false];
      }
    }
    throw new Error(`Too many filename collisions for ${baseRel}`);
  }

  private async ownerFolders(): Promise<Record<string, string>> {
    if (typeof this.db.getHouseholdSettings === 'function') {
      try {
        const settings = await this.db.getHouseholdSettings();
        if (settings && typeof settings === 'object') {
          return getOwnerDisplayMap(settings);
        }
      } catch {
        // fallback to defaults
      }
    }
    return { ...OWNER_FOLDERS };
  }

  buildTargetRelativeSubpath(
    doc: DocumentRecord,
    opts?: {
      existingPaths?: Set<string> | null;
      ownerFolders?: Record<string, string> | null;
    },
  ): [string, 'move' | 'needs_review' | 'noop', string] {
    const occupied = opts?.existingPaths ? new Set(opts.existingPaths) : new Set<string>();
    const rawCurrent = doc.nextcloud_path;
    const currentPath =
      typeof rawCurrent === 'string' && rawCurrent.trim()
        ? normalizeNextcloudPath(rawCurrent)
        : null;

    const origName = sanitizeFilename(doc.original_filename);
    const taxYear = validTaxYear(doc.tax_year);
    const docOwner = doc.doc_owner;
    const docCategory = doc.doc_category;
    const parseStatus = doc.parse_status ?? 'pending';
    const extractionStatus = doc.extraction_status ?? 'extracted';
    const meta = doc.parse_metadata_json ?? {};
    const rawConfidence = meta['confidence'];

    const reviewReasons: string[] = [];
    if (
      extractionStatus === 'scanned_no_text' ||
      extractionStatus === 'encrypted_pdf' ||
      extractionStatus === 'error'
    ) {
      reviewReasons.push(`extraction_status=${extractionStatus}`);
    }
    if (
      parseStatus === 'unmatched' ||
      parseStatus === 'unreadable_scan' ||
      parseStatus === 'error' ||
      parseStatus === 'pending'
    ) {
      reviewReasons.push(`parse_status=${parseStatus}`);
    }
    if (rawConfidence !== undefined && rawConfidence !== null) {
      const confNum = Number(rawConfidence);
      if (!Number.isFinite(confNum)) {
        reviewReasons.push('invalid confidence');
      } else if (confNum < LOW_CONFIDENCE_THRESHOLD) {
        reviewReasons.push(`low confidence (${confNum.toFixed(2)})`);
      }
    } else if (parseStatus === 'needs_confirmation' && docCategory !== 'tax_return') {
      reviewReasons.push('needs_confirmation without high confidence');
    }

    const resolvedOwners = opts?.ownerFolders ?? OWNER_FOLDERS;
    if (!docOwner || !(docOwner in resolvedOwners)) {
      reviewReasons.push('missing or unknown owner');
    }
    if (!docCategory || !(docCategory in CATEGORY_FOLDERS)) {
      reviewReasons.push('unmapped document category');
    }
    if (taxYear === null) {
      reviewReasons.push('missing tax_year');
    }

    if (reviewReasons.length > 0) {
      const yearSeg = taxYear !== null ? String(taxYear) : 'Unassigned';
      const baseRel = `${yearSeg}/Needs Review/${origName}`;
      const [chosenRel, isNoop] = this.pickNonCollidingSubpath(baseRel, currentPath, occupied);
      if (isNoop) {
        return [chosenRel, 'noop', 'Already in Needs Review at canonical path'];
      }
      return [chosenRel, 'needs_review', `Needs review (${reviewReasons.join(', ')})`];
    }

    const ownerFolder = (resolvedOwners as Record<string, string>)[String(docOwner)]!;
    const categoryFolder = CATEGORY_FOLDERS[String(docCategory)]!;
    const suggested =
      typeof meta['suggested_filename'] === 'string' ? meta['suggested_filename'] : null;
    const targetName = suggested ? sanitizeFilename(suggested, origName) : origName;
    const baseRel = `${taxYear}/${ownerFolder}/${categoryFolder}/${targetName}`;
    const [chosenRel, isNoop] = this.pickNonCollidingSubpath(baseRel, currentPath, occupied);
    if (isNoop) {
      return [chosenRel, 'noop', 'Already at canonical target path'];
    }
    return [chosenRel, 'move', `Auto-file ${docCategory} (${ownerFolder}, ${taxYear})`];
  }

  async previewMoves(docIds?: string[] | null): Promise<AutoFilingPreviewItem[]> {
    const allActive = await this.db.listDocuments({ includeArchived: false });
    const docsById = new Map(allActive.map((d) => [String(d.id), d]));

    let selectedDocs: DocumentRecord[];
    if (docIds === undefined || docIds === null) {
      selectedDocs = allActive.filter((d) => Boolean(d.nextcloud_path));
    } else {
      selectedDocs = [];
      const seen = new Set<string>();
      for (const did of docIds) {
        const key = String(did);
        if (seen.has(key)) continue;
        seen.add(key);
        const doc = docsById.get(key);
        if (doc && doc.nextcloud_path) {
          selectedDocs.push(doc);
        }
      }
    }

    const occupiedPaths = new Set<string>();
    for (const d of allActive) {
      if (d.nextcloud_path) {
        occupiedPaths.add(normalizeNextcloudPath(d.nextcloud_path));
      }
    }

    const ownerFolders = await this.ownerFolders();
    const plan: AutoFilingPreviewItem[] = [];
    for (const doc of selectedDocs) {
      const currentPath = normalizeNextcloudPath(doc.nextcloud_path!);
      const [targetRel, action, reason] = this.buildTargetRelativeSubpath(doc, {
        existingPaths: occupiedPaths,
        ownerFolders,
      });
      const targetFull = this.toFullPath(targetRel);
      if (action === 'move' || action === 'needs_review') {
        occupiedPaths.add(targetFull);
      }

      plan.push({
        document_id: String(doc.id),
        original_filename: doc.original_filename,
        current_path: currentPath,
        target_path: targetFull,
        target_relative_path: targetRel,
        tax_year: doc.tax_year,
        doc_owner: doc.doc_owner,
        doc_category: doc.doc_category,
        action,
        reason,
      });
    }
    return plan;
  }

  private async moveWithConflictRetry(
    sourceFullPath: string,
    targetRelativeSubpath: string,
  ): Promise<RemotePdfEntry> {
    try {
      return await this.nextcloudClient.movePdf(sourceFullPath, targetRelativeSubpath);
    } catch (err) {
      if (!(err instanceof NextcloudConflictError)) {
        throw err;
      }
      let lastExc: NextcloudConflictError = err;
      const stem = targetRelativeSubpath.toLowerCase().endsWith('.pdf')
        ? targetRelativeSubpath.slice(0, -4)
        : targetRelativeSubpath;
      const match = COLLISION_SUFFIX_RE.exec(stem);
      const baseStem = match?.[1] ?? stem;
      const startIdx = match?.[2] ? Math.max(2, Number(match[2]) + 1) : 2;

      for (let idx = startIdx; idx < 11; idx += 1) {
        const candidateRel = `${baseStem} (${idx}).pdf`;
        try {
          return await this.nextcloudClient.movePdf(sourceFullPath, candidateRel);
        } catch (exc) {
          if (exc instanceof NextcloudConflictError) {
            lastExc = exc;
          } else {
            throw exc;
          }
        }
      }
      throw lastExc;
    }
  }

  async applyMoves(
    docIds?: string[] | null,
    opts?: { initiatedBy?: string },
  ): Promise<AutoFilingApplyResponse> {
    const initiatedBy = opts?.initiatedBy ?? 'system';
    const plan = await this.previewMoves(docIds);
    const moved: AutoFilingApplyResponse['moved'] = [];
    const errors: AutoFilingApplyResponse['errors'] = [];
    let skippedCount = 0;

    for (const item of plan) {
      if (item.action === 'noop') {
        skippedCount += 1;
        continue;
      }

      const docId = item.document_id;
      const currentPath = item.current_path;
      const targetRel = item.target_relative_path;
      try {
        const remoteEntry = await this.moveWithConflictRetry(currentPath, targetRel);
        const resolvedYear =
          validTaxYear(item.tax_year) !== null ? item.tax_year : remoteEntry.taxYear;

        const updatedDoc = await this.db.updateDocumentPathAfterMove(docId, {
          nextcloudPath: remoteEntry.fullPath,
          folderPath: remoteEntry.folderPath,
          originalFilename: remoteEntry.filename,
          taxYear: resolvedYear,
          nextcloudEtag: remoteEntry.etag || null,
        });
        const logEntry = await this.db.recordMoveLog({
          documentId: docId,
          fromPath: currentPath,
          toPath: remoteEntry.fullPath,
          reason: item.reason,
          initiatedBy,
        });
        moved.push({
          document_id: docId,
          action: item.action,
          from_path: currentPath,
          to_path: remoteEntry.fullPath,
          move_log_id: logEntry.id,
          document: updatedDoc,
        });
      } catch (err) {
        const errName = err instanceof Error ? err.name : 'Error';
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(
          `AutoFiler move failed for ${docId} (${currentPath} -> ${targetRel}): ${errName}`,
        );
        errors.push({
          document_id: docId,
          from_path: currentPath,
          target_relative_path: targetRel,
          error: `${errName}: ${errMsg}`,
        });
      }
    }

    return {
      moved_count: moved.length,
      needs_review_count: moved.filter((m) => m.action === 'needs_review').length,
      skipped_count: skippedCount,
      error_count: errors.length,
      moved,
      errors,
    };
  }

  async undoMove(moveId: number, opts?: { initiatedBy?: string }): Promise<AutoFilingUndoResponse> {
    const initiatedBy = opts?.initiatedBy ?? 'system';
    const moveLog = await this.db.getMoveLog(moveId);
    if (moveLog === null) {
      throw new Error(`Move log entry not found: ${moveId}`);
    }
    if (moveLog.status !== 'moved') {
      throw new Error(
        `Move ${moveId} cannot be undone because status is ${JSON.stringify(moveLog.status)}`,
      );
    }

    const docId = String(moveLog.document_id);
    const doc = await this.db.getDocument(docId);
    if (doc === null) {
      throw new Error(`Document not found for move ${moveId}: ${docId}`);
    }

    const currentPath = doc.nextcloud_path ?? moveLog.to_path;
    const fromRel = this.toRelativeSubpath(moveLog.from_path);
    const remoteEntry = await this.moveWithConflictRetry(currentPath, fromRel);

    const restoredYear = inferTaxYearFromPath(remoteEntry.relativePath);
    const updatedDoc = await this.db.updateDocumentPathAfterMove(docId, {
      nextcloudPath: remoteEntry.fullPath,
      folderPath: remoteEntry.folderPath,
      originalFilename: remoteEntry.filename,
      taxYear: restoredYear,
      nextcloudEtag: remoteEntry.etag || null,
    });
    const updatedLog = await this.db.markMoveUndone(moveId);
    return {
      move_log: updatedLog,
      document: updatedDoc,
      restored_path: remoteEntry.fullPath,
      initiated_by: initiatedBy,
    };
  }
}
