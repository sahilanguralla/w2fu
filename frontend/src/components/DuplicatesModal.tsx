import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DuplicateDocumentSummary,
  DuplicateGroup,
  DuplicateMatchType,
  DuplicateResolveAction,
  ResolveDuplicatesResponse,
} from '../../../shared/types';
import {
  getErrorMessage,
  isUnauthorizedError,
  listDocumentDuplicates,
  type OwnerLabels,
  resolveDocumentDuplicates,
} from '../api';
import { formatBytes } from '../formatters';

const DEFAULT_OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const MATCH_TYPE_META: Record<DuplicateMatchType, { label: string; badgeClass: string }> = {
  semantic_record: {
    label: 'Semantic Record',
    badgeClass: 'ui small teal label badge badge-info',
  },
  normalized_text: {
    label: 'Normalized Text',
    badgeClass: 'ui small orange label badge badge-warning',
  },
  exact_sha256: {
    label: 'Exact SHA-256',
    badgeClass: 'ui small blue label badge badge-year',
  },
};

function getMatchTypeMeta(matchType: DuplicateMatchType | string) {
  if (matchType in MATCH_TYPE_META) {
    return MATCH_TYPE_META[matchType as DuplicateMatchType];
  }
  return { label: String(matchType || 'Duplicate'), badgeClass: 'ui small label badge' };
}

function formatShortHash(sha256: string | null | undefined): string {
  if (!sha256) {
    return '—';
  }
  return sha256.slice(0, 12);
}

function formatSourceLabel(source: string | null | undefined): string {
  if (source === 'nextcloud') {
    return 'Nextcloud';
  }
  if (source === 'ui_upload') {
    return 'UI Upload';
  }
  return source || 'Unknown';
}

export interface DuplicatesModalProps {
  isOpen: boolean;
  taxYear?: number | null;
  ownerLabels?: OwnerLabels;
  onClose: () => void;
  onResolved?: (result: ResolveDuplicatesResponse) => void | Promise<void>;
  onUnauthorized?: () => void;
}

export default function DuplicatesModal({
  isOpen,
  taxYear = null,
  ownerLabels,
  onClose,
  onResolved,
  onUnauthorized,
}: DuplicatesModalProps) {
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [totalGroups, setTotalGroups] = useState(0);
  const [totalDuplicateDocs, setTotalDuplicateDocs] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [selectedByGroup, setSelectedByGroup] = useState<Record<string, string[]>>({});
  const [confirmRemoveGroupId, setConfirmRemoveGroupId] = useState<string | null>(null);
  const [resolvingGroupId, setResolvingGroupId] = useState<string | null>(null);

  const reqIdRef = useRef(0);
  const busy = resolvingGroupId !== null;
  const ownerLabelsMap: Record<string, string> = {
    ...DEFAULT_OWNER_LABELS,
    ...(ownerLabels || {}),
  };

  const loadDuplicates = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await listDocumentDuplicates(taxYear);
      if (reqId !== reqIdRef.current) {
        return;
      }
      const nextGroups = Array.isArray(res?.groups) ? res.groups : [];
      setGroups(nextGroups);
      setTotalGroups(typeof res?.total_groups === 'number' ? res.total_groups : nextGroups.length);
      setTotalDuplicateDocs(
        typeof res?.total_duplicate_documents === 'number'
          ? res.total_duplicate_documents
          : nextGroups.reduce(
              (sum, g) => sum + (Array.isArray(g.duplicates) ? g.duplicates.length : 0),
              0,
            ),
      );
      const initialSelections: Record<string, string[]> = {};
      for (const group of nextGroups) {
        initialSelections[group.group_id] = Array.isArray(group.duplicates)
          ? group.duplicates.map((d) => d.id)
          : [];
      }
      setSelectedByGroup(initialSelections);
      setConfirmRemoveGroupId(null);
    } catch (err: unknown) {
      if (reqId !== reqIdRef.current) {
        return;
      }
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to scan for duplicate documents.'));
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, [onUnauthorized, taxYear]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setStatusMessage('');
    loadDuplicates();
  }, [isOpen, loadDuplicates]);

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
  }, [busy, isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  function toggleCandidate(groupId: string, docId: string) {
    setSelectedByGroup((prev) => {
      const existing = prev[groupId] || [];
      const next = existing.includes(docId)
        ? existing.filter((id) => id !== docId)
        : [...existing, docId];
      return { ...prev, [groupId]: next };
    });
    if (confirmRemoveGroupId === groupId) {
      setConfirmRemoveGroupId(null);
    }
  }

  async function handleResolveGroup(group: DuplicateGroup, action: DuplicateResolveAction) {
    const selectedIds = selectedByGroup[group.group_id] || [];
    if (selectedIds.length === 0) {
      setError('Select at least one duplicate document to resolve.');
      return;
    }

    setResolvingGroupId(group.group_id);
    setError('');
    setStatusMessage('');
    try {
      const result = await resolveDocumentDuplicates({
        canonical_document_id: group.canonical.id,
        duplicate_document_ids: selectedIds,
        action,
        reason:
          action === 'archive'
            ? `Archived duplicate via Review Duplicates (${group.match_type})`
            : `Removed duplicate DB record via Review Duplicates (${group.match_type})`,
      });
      const processedCount = Array.isArray(result?.processed_document_ids)
        ? result.processed_document_ids.length
        : selectedIds.length;
      const preservedCount = result?.preserved_overrides_count ?? 0;
      const actionVerb = action === 'archive' ? 'Archived' : 'Removed from DB';
      setStatusMessage(
        `${actionVerb} ${processedCount} duplicate document(s).` +
          (preservedCount > 0
            ? ` Migrated ${preservedCount} user override(s) to "${group.canonical.original_filename}".`
            : ''),
      );
      setConfirmRemoveGroupId(null);
      await loadDuplicates();
      if (onResolved) {
        await onResolved(result);
      }
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to resolve duplicate documents.'));
    } finally {
      setResolvingGroupId(null);
    }
  }

  function renderMetaSummary(doc: DuplicateDocumentSummary) {
    const ownerLabel = doc.doc_owner ? ownerLabelsMap[doc.doc_owner] || doc.doc_owner : null;
    return (
      <div className="dup-doc-meta">
        <span className="badge badge-year">
          {doc.tax_year !== null && doc.tax_year !== undefined ? doc.tax_year : 'No year'}
        </span>
        {doc.doc_category ? <span className="badge">{doc.doc_category}</span> : null}
        {ownerLabel ? <span className="badge badge-info">{ownerLabel}</span> : null}
        {doc.institution ? <span className="badge">{doc.institution}</span> : null}
        <span className="badge badge-muted">{formatSourceLabel(doc.source)}</span>
        <span className="mono-value dup-hash" title={doc.sha256}>
          SHA {formatShortHash(doc.sha256)}
        </span>
        <span className="sync-meta-line">
          {formatBytes(doc.size_bytes)} · {doc.line_items_count} line item
          {doc.line_items_count === 1 ? '' : 's'}
        </span>
      </div>
    );
  }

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
        className="modal-dialog modal-dialog-wide ui segment duplicates-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="duplicates-modal-title"
        data-testid="duplicates-modal"
      >
        <div className="modal-header">
          <div>
            <h2 id="duplicates-modal-title" className="modal-title">
              Review Duplicate Documents
            </h2>
            <p className="login-subtitle">
              Inspect exact, normalized-text, and semantic duplicate PDFs. User overrides and audit
              history are preserved on the canonical document; Nextcloud files are never deleted.
            </p>
          </div>
          <div className="toolbar-group">
            <button
              type="button"
              className="btn btn-secondary btn-sm ui small button"
              onClick={loadDuplicates}
              disabled={loading || busy}
            >
              {loading ? 'Scanning...' : 'Rescan'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onClose}
              disabled={busy}
              aria-label="Close duplicate review dialog"
            >
              Close
            </button>
          </div>
        </div>

        <div className="dup-summary-strip" aria-label="Duplicate scan summary">
          <div className="meta-card">
            <div className="meta-card-label">Duplicate Groups</div>
            <div className="meta-card-value mono-value">{totalGroups}</div>
          </div>
          <div className="meta-card">
            <div className="meta-card-label">Duplicate Documents</div>
            <div className="meta-card-value mono-value">{totalDuplicateDocs}</div>
          </div>
          <div className="meta-card">
            <div className="meta-card-label">Nextcloud Safety</div>
            <div className="meta-card-value">Read-Only (Files Never Deleted)</div>
          </div>
        </div>

        {error ? (
          <div className="alert alert-error ui negative message" role="alert">
            <span>{error}</span>
          </div>
        ) : null}

        {statusMessage ? (
          <div className="alert alert-success ui positive message" role="status">
            <span>{statusMessage}</span>
          </div>
        ) : null}

        {loading && groups.length === 0 ? (
          <div className="empty-state">
            <p className="empty-state-title">Scanning documents for duplicates...</p>
          </div>
        ) : groups.length === 0 ? (
          <div className="alert alert-success ui positive message" role="status">
            <span>
              <strong>No duplicate documents detected.</strong> All active documents are unique by
              SHA-256 hash, normalized text, and parsed semantic record.
            </span>
          </div>
        ) : (
          <div className="dup-groups-stack">
            {groups.map((group) => {
              const matchMeta = getMatchTypeMeta(group.match_type);
              const selectedIds = selectedByGroup[group.group_id] || [];
              const isResolving = resolvingGroupId === group.group_id;
              const isConfirmingRemove = confirmRemoveGroupId === group.group_id;
              const selectedOverridesCount = group.duplicates
                .filter((d) => selectedIds.includes(d.id))
                .reduce((sum, d) => sum + (d.overridden_items_count || 0), 0);

              return (
                <article
                  key={group.group_id}
                  className="table-card ui segment dup-group-card"
                  data-testid={`duplicate-group-${group.group_id}`}
                >
                  <div className="table-card-header dup-group-header">
                    <div className="toolbar-group">
                      <span className={matchMeta.badgeClass}>{matchMeta.label}</span>
                      {group.tax_year ? (
                        <span className="badge badge-year">{group.tax_year}</span>
                      ) : null}
                      {group.doc_category ? (
                        <span className="badge">{group.doc_category}</span>
                      ) : null}
                    </div>
                    <span className="sync-meta-line">{group.match_reason}</span>
                  </div>

                  <div className="dup-group-body">
                    <div className="dup-canonical-card">
                      <div className="dup-card-kicker-row">
                        <span className="badge badge-extracted">Canonical (Kept)</span>
                        {group.canonical.overridden_items_count > 0 ? (
                          <span className="badge badge-info">
                            {group.canonical.overridden_items_count} override
                            {group.canonical.overridden_items_count === 1 ? '' : 's'}
                          </span>
                        ) : null}
                      </div>
                      <div className="dup-doc-title">{group.canonical.original_filename}</div>
                      {group.canonical.nextcloud_path ? (
                        <div className="inspector-path">{group.canonical.nextcloud_path}</div>
                      ) : null}
                      {renderMetaSummary(group.canonical)}
                    </div>

                    <div
                      className="dup-candidates-list"
                      role="group"
                      aria-label="Duplicate candidates"
                    >
                      <div className="section-kicker">
                        Duplicate Candidate{group.duplicates.length === 1 ? '' : 's'} (
                        {group.duplicates.length})
                      </div>
                      {group.duplicates.map((dup) => {
                        const checked = selectedIds.includes(dup.id);
                        return (
                          <div key={dup.id} className="dup-candidate-row">
                            <label className="dup-candidate-check">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={isResolving}
                                onChange={() => toggleCandidate(group.group_id, dup.id)}
                                aria-label={`Select duplicate ${dup.original_filename}`}
                              />
                              <div className="dup-candidate-info">
                                <div className="dup-candidate-title-row">
                                  <span className="dup-doc-title">{dup.original_filename}</span>
                                  {dup.overridden_items_count > 0 ? (
                                    <span className="badge badge-warning">
                                      {dup.overridden_items_count} user override
                                      {dup.overridden_items_count === 1 ? '' : 's'} will migrate to
                                      canonical
                                    </span>
                                  ) : null}
                                </div>
                                {dup.nextcloud_path ? (
                                  <div className="inspector-path">{dup.nextcloud_path}</div>
                                ) : null}
                                {renderMetaSummary(dup)}
                              </div>
                            </label>
                          </div>
                        );
                      })}
                    </div>

                    {isConfirmingRemove ? (
                      <div className="alert alert-warning dup-confirm-box" role="alert">
                        <div>
                          <strong>Confirm Remove from Database</strong>
                          <div className="sync-meta-line">
                            This deletes {selectedIds.length} duplicate record
                            {selectedIds.length === 1 ? '' : 's'} from the w2fu database only.{' '}
                            {selectedOverridesCount > 0
                              ? `${selectedOverridesCount} user override(s) and audit history will be migrated to the canonical document. `
                              : 'User overrides and audit history are preserved on the canonical document. '}
                            Files stored in Nextcloud are <strong>never</strong> deleted.
                          </div>
                        </div>
                        <div className="toolbar-group">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setConfirmRemoveGroupId(null)}
                            disabled={isResolving}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm ui small negative button"
                            data-testid={`confirm-remove-${group.group_id}`}
                            onClick={() => handleResolveGroup(group, 'remove')}
                            disabled={isResolving}
                          >
                            {isResolving ? 'Removing...' : 'Confirm Remove from DB'}
                          </button>
                        </div>
                      </div>
                    ) : null}

                    <div className="dup-group-actions">
                      <span className="sync-meta-line">
                        {selectedIds.length} of {group.duplicates.length} duplicate
                        {group.duplicates.length === 1 ? '' : 's'} selected
                      </span>
                      <div className="toolbar-group">
                        <button
                          type="button"
                          className="btn btn-primary btn-sm ui small primary button"
                          data-testid={`archive-group-${group.group_id}`}
                          disabled={isResolving || selectedIds.length === 0}
                          onClick={() => handleResolveGroup(group, 'archive')}
                        >
                          {isResolving && !isConfirmingRemove
                            ? 'Archiving...'
                            : 'Archive Duplicate(s)'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm ui small basic red button"
                          data-testid={`remove-group-${group.group_id}`}
                          disabled={isResolving || selectedIds.length === 0 || isConfirmingRemove}
                          onClick={() => setConfirmRemoveGroupId(group.group_id)}
                        >
                          Remove from DB
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
