import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AutoFilingApplyResponse,
  AutoFilingPreviewItem,
  AutoFilingUndoResponse,
  MoveLogRecord,
  OwnerRole,
} from '../../../shared/types';
import {
  applyAutoFiling,
  getAutoFilingHistory,
  getErrorMessage,
  type OwnerLabels,
  previewAutoFiling,
  undoAutoFiling,
} from '../api';
import { formatTimestamp } from '../formatters';

const OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const ACTION_BADGES: Record<string, { label: string; className: string }> = {
  move: { label: 'Move', className: 'badge badge-extracted' },
  needs_review: { label: 'Needs Review', className: 'badge badge-scanned' },
  noop: { label: 'Already Filed', className: 'badge badge-muted' },
};

const MOVE_STATUS_BADGES: Record<string, { label: string; className: string }> = {
  moved: { label: 'Moved', className: 'badge badge-extracted' },
  undone: { label: 'Undone', className: 'badge badge-muted' },
};

type AutoFilingTab = 'preview' | 'history';
type ActionFilter = 'all' | 'move' | 'needs_review' | 'noop';

type ExtendedApplyResponse = AutoFilingApplyResponse & {
  skipped?: number | unknown[];
};

type ExtendedMoveLogRecord = MoveLogRecord & {
  source_path?: string;
  destination_path?: string;
};

function formatOwnerLabel(
  owner: OwnerRole | string | null | undefined,
  ownerLabels: Record<string, string> = OWNER_LABELS,
): string {
  if (!owner) {
    return 'Unknown';
  }
  return ownerLabels[owner] || OWNER_LABELS[owner] || owner;
}

function isSelectableAction(action: AutoFilingPreviewItem['action']): boolean {
  return action === 'move' || action === 'needs_review';
}

export interface AutoFilingModalProps {
  isOpen: boolean;
  taxPath?: string;
  ownerLabels?: OwnerLabels;
  onClose: () => void;
  onCompleted?: (result: AutoFilingApplyResponse | AutoFilingUndoResponse) => void | Promise<void>;
}

export default function AutoFilingModal({
  isOpen,
  taxPath = '/Taxes',
  ownerLabels = OWNER_LABELS as unknown as OwnerLabels,
  onClose,
  onCompleted,
}: AutoFilingModalProps) {
  const [activeTab, setActiveTab] = useState<AutoFilingTab>('preview');
  const [actionFilter, setActionFilter] = useState<ActionFilter>('all');

  const [previews, setPreviews] = useState<AutoFilingPreviewItem[]>([]);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<ExtendedApplyResponse | null>(null);

  const [moves, setMoves] = useState<ExtendedMoveLogRecord[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [confirmUndoId, setConfirmUndoId] = useState<number | null>(null);
  const [undoingId, setUndoingId] = useState<number | null>(null);
  const [undoResult, setUndoResult] = useState('');

  const previewReqRef = useRef(0);
  const historyReqRef = useRef(0);
  const busy = applying || undoingId !== null;
  const ownerLabelsMap: Record<string, string> = { ...OWNER_LABELS, ...ownerLabels };

  const loadPreview = useCallback(async () => {
    const reqId = ++previewReqRef.current;
    setLoadingPreview(true);
    setPreviewError('');
    try {
      const data = await previewAutoFiling();
      if (reqId !== previewReqRef.current) {
        return;
      }
      const items = Array.isArray(data?.previews) ? data.previews : [];
      setPreviews(items);
      setSelectedIds(
        items.filter((item) => item.action === 'move').map((item) => String(item.document_id)),
      );
      setConfirmApplyOpen(false);
    } catch (err: unknown) {
      if (reqId !== previewReqRef.current) {
        return;
      }
      setPreviewError(getErrorMessage(err, 'Failed to preview auto-filing moves.'));
    } finally {
      if (reqId === previewReqRef.current) {
        setLoadingPreview(false);
      }
    }
  }, []);

  const loadHistory = useCallback(async () => {
    const reqId = ++historyReqRef.current;
    setLoadingHistory(true);
    setHistoryError('');
    try {
      const data = await getAutoFilingHistory();
      if (reqId !== historyReqRef.current) {
        return;
      }
      const items = Array.isArray(data?.moves) ? data.moves : [];
      setMoves(items);
    } catch (err: unknown) {
      if (reqId !== historyReqRef.current) {
        return;
      }
      setHistoryError(getErrorMessage(err, 'Failed to load auto-filing move history.'));
    } finally {
      if (reqId === historyReqRef.current) {
        setLoadingHistory(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      previewReqRef.current += 1;
      historyReqRef.current += 1;
      setConfirmApplyOpen(false);
      setConfirmUndoId(null);
      setApplyResult(null);
      setUndoResult('');
      return;
    }
    setActiveTab('preview');
    setApplyResult(null);
    setUndoResult('');
    loadPreview();
    loadHistory();
  }, [isOpen, loadPreview, loadHistory]);

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busy) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, busy, onClose]);

  const counts = useMemo(() => {
    let moveCount = 0;
    let reviewCount = 0;
    let noopCount = 0;
    for (const item of previews) {
      if (item.action === 'move') {
        moveCount += 1;
      } else if (item.action === 'needs_review') {
        reviewCount += 1;
      } else {
        noopCount += 1;
      }
    }
    return { moveCount, reviewCount, noopCount };
  }, [previews]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectableIds = useMemo(
    () =>
      previews
        .filter((item) => isSelectableAction(item.action))
        .map((item) => String(item.document_id)),
    [previews],
  );

  const filteredPreviews = useMemo(() => {
    if (actionFilter === 'all') {
      return previews;
    }
    return previews.filter((item) => item.action === actionFilter);
  }, [previews, actionFilter]);

  if (!isOpen) {
    return null;
  }

  function toggleDocumentSelection(docId: string) {
    const key = String(docId);
    setConfirmApplyOpen(false);
    setSelectedIds((prev) =>
      prev.includes(key) ? prev.filter((id) => id !== key) : [...prev, key],
    );
  }

  function selectAllMoveOnly() {
    setConfirmApplyOpen(false);
    setSelectedIds(
      previews.filter((item) => item.action === 'move').map((item) => String(item.document_id)),
    );
  }

  function selectAllActionable() {
    setConfirmApplyOpen(false);
    setSelectedIds(selectableIds);
  }

  function clearSelection() {
    setConfirmApplyOpen(false);
    setSelectedIds([]);
  }

  async function handleConfirmApply() {
    if (selectedIds.length === 0 || busy) {
      return;
    }
    setApplying(true);
    setPreviewError('');
    setApplyResult(null);
    try {
      const result = await applyAutoFiling(selectedIds);
      setApplyResult(result);
      setConfirmApplyOpen(false);
      await Promise.all([loadPreview(), loadHistory()]);
      if (typeof onCompleted === 'function') {
        await onCompleted(result);
      }
    } catch (err: unknown) {
      setPreviewError(getErrorMessage(err, 'Failed to apply WebDAV moves.'));
    } finally {
      setApplying(false);
    }
  }

  async function handleConfirmUndo(moveId: number) {
    if (busy) {
      return;
    }
    setUndoingId(moveId);
    setHistoryError('');
    setUndoResult('');
    try {
      const result = await undoAutoFiling(moveId);
      setConfirmUndoId(null);
      setUndoResult(
        result?.restored_path
          ? `Restored document to ${result.restored_path}`
          : `Move #${moveId} undone.`,
      );
      await Promise.all([loadHistory(), loadPreview()]);
      if (typeof onCompleted === 'function') {
        await onCompleted(result);
      }
    } catch (err: unknown) {
      setHistoryError(getErrorMessage(err, 'Failed to undo move.'));
    } finally {
      setUndoingId(null);
    }
  }

  const movedCount = Array.isArray(applyResult?.moved)
    ? applyResult.moved.length
    : (applyResult?.moved_count ?? 0);
  const skippedCount =
    typeof applyResult?.skipped === 'number'
      ? applyResult.skipped
      : Array.isArray(applyResult?.skipped)
        ? applyResult.skipped.length
        : (applyResult?.skipped_count ?? 0);
  const applyErrors = Array.isArray(applyResult?.errors) ? applyResult.errors : [];

  const filterButtons: Array<{ id: ActionFilter; label: string }> = [
    { id: 'all', label: `All (${previews.length})` },
    { id: 'move', label: `Move Ready (${counts.moveCount})` },
    { id: 'needs_review', label: `Needs Review (${counts.reviewCount})` },
    { id: 'noop', label: `Already Filed (${counts.noopCount})` },
  ];

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div
        className="modal-dialog modal-dialog-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="autofiling-modal-title"
      >
        <div className="modal-header">
          <div>
            <h2 id="autofiling-modal-title" className="modal-title">
              Nextcloud Auto-Filing
            </h2>
            <div className="field-hint">
              Organize PDFs inside {taxPath} via non-destructive WebDAV MOVE with full undo log.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            disabled={busy}
            aria-label="Close auto-filing dialog"
          >
            Close
          </button>
        </div>

        <div className="inspector-toolbar">
          <div className="segmented" role="tablist" aria-label="Auto-filing sections">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'preview'}
              className={
                activeTab === 'preview' ? 'segmented-btn segmented-btn-active' : 'segmented-btn'
              }
              onClick={() => setActiveTab('preview')}
              disabled={busy}
            >
              Preview &amp; Apply Moves
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'history'}
              className={
                activeTab === 'history' ? 'segmented-btn segmented-btn-active' : 'segmented-btn'
              }
              onClick={() => {
                setActiveTab('history');
                loadHistory();
              }}
              disabled={busy}
            >
              Move History &amp; Undo
            </button>
          </div>

          <div className="toolbar-group">
            {activeTab === 'preview' ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={loadPreview}
                disabled={loadingPreview || busy}
              >
                {loadingPreview ? 'Refreshing...' : 'Refresh Preview'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={loadHistory}
                disabled={loadingHistory || busy}
              >
                {loadingHistory ? 'Refreshing...' : 'Refresh History'}
              </button>
            )}
          </div>
        </div>

        {activeTab === 'preview' ? (
          <div className="form-stack" role="tabpanel" aria-label="Preview & Apply Moves">
            {previewError ? (
              <div className="alert alert-error" role="alert">
                <span>{previewError}</span>
              </div>
            ) : null}

            {applyResult ? (
              <div
                className={applyErrors.length > 0 ? 'alert alert-warning' : 'alert alert-success'}
                role="status"
              >
                <div>
                  <strong>Auto-filing complete:</strong> {movedCount} moved, {skippedCount} skipped,{' '}
                  {applyErrors.length} error(s).
                  {applyErrors.length > 0 ? (
                    <ul>
                      {applyErrors.map((errItem, idx) => (
                        <li key={errItem.document_id || idx}>
                          <span className="mono-value">
                            {errItem.from_path || errItem.document_id}
                          </span>
                          : {errItem.error}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="kpi-strip-4">
              <div className="meta-card">
                <div className="meta-card-label">Move</div>
                <div className="meta-card-value mono-value">{counts.moveCount}</div>
              </div>
              <div className="meta-card">
                <div className="meta-card-label">Needs Review</div>
                <div className="meta-card-value mono-value">{counts.reviewCount}</div>
              </div>
              <div className="meta-card">
                <div className="meta-card-label">Already Filed / No-op</div>
                <div className="meta-card-value mono-value">{counts.noopCount}</div>
              </div>
              <div className="meta-card kpi-card-highlight">
                <div className="meta-card-label">Selected</div>
                <div className="meta-card-value mono-value">{selectedIds.length}</div>
              </div>
            </div>

            <div className="section-header-row">
              <div className="pill-row" role="group" aria-label="Filter auto-filing actions">
                {filterButtons.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`filter-pill ${actionFilter === f.id ? 'filter-pill-active' : ''}`}
                    onClick={() => setActionFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="toolbar-group">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={selectAllMoveOnly}
                  disabled={busy || counts.moveCount === 0}
                >
                  Select Move Ready ({counts.moveCount})
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={selectAllActionable}
                  disabled={busy || selectableIds.length === 0}
                >
                  Select All Actionable ({selectableIds.length})
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={clearSelection}
                  disabled={busy || selectedIds.length === 0}
                >
                  Clear Selection
                </button>
              </div>
            </div>

            {loadingPreview && previews.length === 0 ? (
              <div className="empty-state">
                <p className="empty-state-title">Calculating Nextcloud move preview...</p>
              </div>
            ) : filteredPreviews.length === 0 ? (
              <div className="empty-state">
                <p className="empty-state-title">
                  {previews.length === 0
                    ? 'No Nextcloud documents to evaluate'
                    : 'No documents match this action filter'}
                </p>
                <p>
                  {previews.length === 0
                    ? 'Sync Nextcloud documents first to preview auto-filing paths.'
                    : 'Switch filter pills above to inspect other documents.'}
                </p>
              </div>
            ) : (
              <div className="table-card">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Select</th>
                        <th>File</th>
                        <th>Detected Metadata</th>
                        <th>Current Path &rarr; Target Path</th>
                        <th>Action</th>
                        <th>Reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredPreviews.map((item) => {
                        const docId = String(item.document_id);
                        const selectable = isSelectableAction(item.action);
                        const badge = ACTION_BADGES[item.action] || {
                          label: item.action || 'unknown',
                          className: 'badge',
                        };
                        const destination = item.target_path || item.target_relative_path || '—';
                        return (
                          <tr
                            key={docId}
                            className={item.action === 'noop' ? 'waterfall-row-dimmed' : ''}
                          >
                            <td>
                              <input
                                type="checkbox"
                                checked={selectedSet.has(docId)}
                                onChange={() => toggleDocumentSelection(docId)}
                                disabled={!selectable || busy}
                                aria-label={`Select ${item.original_filename || docId}`}
                              />
                            </td>
                            <td>
                              <strong>{item.original_filename || docId}</strong>
                            </td>
                            <td>
                              <div>Owner: {formatOwnerLabel(item.doc_owner, ownerLabelsMap)}</div>
                              <div>Year: {item.tax_year ?? 'Unassigned'}</div>
                              <div>Category: {item.doc_category || 'Unclassified'}</div>
                            </td>
                            <td>
                              <div className="path-from mono-value">
                                &minus; {item.current_path || '—'}
                              </div>
                              <div className="path-to mono-value">+ {destination}</div>
                            </td>
                            <td>
                              <span className={badge.className}>{badge.label}</span>
                            </td>
                            <td>{item.reason || '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {confirmApplyOpen ? (
              <div
                className="alert alert-warning"
                role="alertdialog"
                aria-label="Confirm WebDAV moves"
              >
                <div>
                  <strong>
                    Confirm WebDAV MOVE inside {taxPath} for {selectedIds.length} document(s)? No
                    files will be deleted.
                  </strong>
                </div>
                <div className="toolbar-group">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setConfirmApplyOpen(false)}
                    disabled={applying}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={handleConfirmApply}
                    disabled={applying}
                  >
                    {applying ? 'Moving...' : 'Confirm Move'}
                  </button>
                </div>
              </div>
            ) : null}

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
                Close
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setConfirmApplyOpen(true)}
                disabled={busy || loadingPreview || selectedIds.length === 0 || confirmApplyOpen}
              >
                Apply Selected Moves ({selectedIds.length})
              </button>
            </div>
          </div>
        ) : (
          <div className="form-stack" role="tabpanel" aria-label="Move History & Undo">
            {historyError ? (
              <div className="alert alert-error" role="alert">
                <span>{historyError}</span>
              </div>
            ) : null}

            {undoResult ? (
              <div className="alert alert-success" role="status">
                <span>{undoResult}</span>
              </div>
            ) : null}

            {loadingHistory && moves.length === 0 ? (
              <div className="empty-state">
                <p className="empty-state-title">Loading move history...</p>
              </div>
            ) : moves.length === 0 ? (
              <div className="empty-state">
                <p className="empty-state-title">No auto-filing moves logged yet</p>
                <p>Applied WebDAV moves will appear here with one-click undo support.</p>
              </div>
            ) : (
              <div className="table-card">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>File</th>
                        <th>Source &rarr; Destination</th>
                        <th>Status</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {moves.map((move) => {
                        const sourcePath = move.source_path || move.from_path || '—';
                        const destPath = move.destination_path || move.to_path || '—';
                        const statusBadge = MOVE_STATUS_BADGES[move.status] || {
                          label: move.status || 'unknown',
                          className: 'badge',
                        };
                        const canUndo = move.status === 'moved';
                        const isConfirmingThis = confirmUndoId === move.id;
                        const isUndoingThis = undoingId === move.id;

                        return (
                          <tr key={move.id}>
                            <td>
                              <div>{formatTimestamp(move.created_at)}</div>
                              {move.initiated_by ? (
                                <div className="field-hint">by {move.initiated_by}</div>
                              ) : null}
                            </td>
                            <td>
                              <div>{move.original_filename || move.document_id}</div>
                              {move.reason ? <div className="field-hint">{move.reason}</div> : null}
                            </td>
                            <td>
                              <div className="mono-value">{sourcePath}</div>
                              <div className="mono-value">&rarr; {destPath}</div>
                            </td>
                            <td>
                              <span className={statusBadge.className}>{statusBadge.label}</span>
                            </td>
                            <td>
                              {canUndo ? (
                                isConfirmingThis ? (
                                  <div className="toolbar-group">
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-sm"
                                      onClick={() => handleConfirmUndo(move.id)}
                                      disabled={busy}
                                    >
                                      {isUndoingThis ? 'Undoing...' : 'Confirm Undo'}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      onClick={() => setConfirmUndoId(null)}
                                      disabled={busy}
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => setConfirmUndoId(move.id)}
                                    disabled={busy}
                                  >
                                    Undo Move
                                  </button>
                                )
                              ) : (
                                <span className="field-hint">
                                  {move.undone_at
                                    ? `Undone ${formatTimestamp(move.undone_at)}`
                                    : 'Undone'}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
