import React from 'react';
import type { DocumentRecord, NextcloudConfigResponse } from '../../../shared/types';
import type { DocumentYearFilter, OwnerLabels } from '../api';
import {
  formatBytes,
  formatTimestamp,
  getConfidenceBadge,
  getExtractionBadge,
} from '../formatters';

const DEFAULT_OWNER_LABELS: OwnerLabels = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

export interface DocumentListProps {
  documents: DocumentRecord[];
  availableYears: number[];
  hasUnassignedYear: boolean;
  selectedYear: DocumentYearFilter;
  onSelectYear: (year: DocumentYearFilter) => void;
  includeArchived: boolean;
  onToggleIncludeArchived: (include: boolean) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  selectedDocId: string | null;
  onSelectDoc: (docId: string) => void;
  nextcloudConfig: NextcloudConfigResponse | null;
  ownerLabels?: OwnerLabels;
  loading: boolean;
}

export default function DocumentList({
  documents,
  availableYears,
  hasUnassignedYear,
  selectedYear,
  onSelectYear,
  includeArchived,
  onToggleIncludeArchived,
  searchQuery,
  onSearchChange,
  selectedDocId,
  onSelectDoc,
  nextcloudConfig,
  ownerLabels,
  loading,
}: DocumentListProps) {
  const OWNER_LABELS: Record<string, string> = {
    ...(ownerLabels || DEFAULT_OWNER_LABELS),
  };
  const latestRun = nextcloudConfig?.latest_sync_run || null;
  const latestStats = latestRun?.stats_json || null;
  const conn = nextcloudConfig?.connection || null;

  const filteredDocs = documents.filter((doc) => {
    if (selectedYear === 'unassigned' && doc.tax_year !== null && doc.tax_year !== undefined) {
      return false;
    }
    if (!searchQuery.trim()) {
      return true;
    }
    const q = searchQuery.trim().toLowerCase();
    const name = String(doc.original_filename || '').toLowerCase();
    const folder = String(doc.folder_path || '').toLowerCase();
    const ncPath = String(doc.nextcloud_path || '').toLowerCase();
    return name.includes(q) || folder.includes(q) || ncPath.includes(q);
  });

  return (
    <aside className="panel sidebar" aria-label="Tax documents">
      <section className="sync-summary" aria-label="Nextcloud sync summary">
        <div className="sync-summary-header">
          <span className="section-kicker">Nextcloud Sync</span>
          {latestRun ? (
            <span
              className={`badge ${
                latestRun.status === 'success'
                  ? 'badge-extracted'
                  : latestRun.status === 'error'
                    ? 'badge-error'
                    : ''
              }`}
            >
              {latestRun.status}
            </span>
          ) : (
            <span className="badge">no runs yet</span>
          )}
        </div>

        <div className="sync-meta-line">
          Path:{' '}
          <span className="mono-value">{nextcloudConfig?.nextcloud_tax_path || '/Taxes'}</span>
        </div>

        {conn ? (
          <div className="sync-meta-line">
            Status: {conn.reachable ? 'Connected' : `Unreachable (${conn.error || conn.status})`}
          </div>
        ) : null}

        <div className="sync-meta-line">
          Last sync:{' '}
          {latestRun
            ? `${formatTimestamp(latestRun.finished_at || latestRun.started_at)} (${latestRun.trigger})`
            : 'Never'}
        </div>

        {latestRun?.error_message ? (
          <div className="alert alert-error" role="status">
            <span>{latestRun.error_message}</span>
          </div>
        ) : null}

        {latestStats ? (
          <div className="sync-stats-row">
            <span className="mini-stat">Found: {latestStats.discovered ?? 0}</span>
            <span className="mini-stat">Added: {latestStats.added ?? 0}</span>
            <span className="mini-stat">Updated: {latestStats.updated ?? 0}</span>
            <span className="mini-stat">Archived: {latestStats.archived ?? 0}</span>
            {(latestStats.errors ?? 0) > 0 ? (
              <span className="mini-stat">Errors: {latestStats.errors}</span>
            ) : null}
          </div>
        ) : null}
      </section>

      <div className="sidebar-controls">
        <div className="year-tabs" role="tablist" aria-label="Filter by tax year">
          <button
            type="button"
            role="tab"
            aria-selected={selectedYear === 'all'}
            className={`year-tab ${selectedYear === 'all' ? 'year-tab-active' : ''}`}
            onClick={() => onSelectYear('all')}
          >
            All
          </button>
          {availableYears.map((year) => (
            <button
              key={year}
              type="button"
              role="tab"
              aria-selected={selectedYear === year}
              className={`year-tab ${selectedYear === year ? 'year-tab-active' : ''}`}
              onClick={() => onSelectYear(year)}
            >
              {year}
            </button>
          ))}
          {hasUnassignedYear ? (
            <button
              type="button"
              role="tab"
              aria-selected={selectedYear === 'unassigned'}
              className={`year-tab ${selectedYear === 'unassigned' ? 'year-tab-active' : ''}`}
              onClick={() => onSelectYear('unassigned')}
            >
              Unassigned
            </button>
          ) : null}
        </div>

        <input
          type="search"
          className="text-input"
          placeholder="Filter by filename or folder..."
          aria-label="Filter documents"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
        />

        <div className="sidebar-filter-row">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => onToggleIncludeArchived(e.target.checked)}
            />
            <span>Include archived</span>
          </label>
          <span className="doc-count-label">
            {loading
              ? 'Loading...'
              : `${filteredDocs.length} document${filteredDocs.length === 1 ? '' : 's'}`}
          </span>
        </div>
      </div>

      {filteredDocs.length === 0 ? (
        <div className="empty-state">
          <p className="empty-state-title">No matching documents</p>
          <p>Run Sync Now or upload a PDF to inspect its text and tables.</p>
        </div>
      ) : (
        <ul className="doc-list">
          {filteredDocs.map((doc) => {
            const isSelected = doc.id === selectedDocId;
            const extBadge = getExtractionBadge(doc.extraction_status);
            const confBadge = doc.parse_status ? getConfidenceBadge(doc.parse_status) : null;
            const ownerLabel = doc.doc_owner ? OWNER_LABELS[doc.doc_owner] || doc.doc_owner : null;
            return (
              <li key={doc.id} className="doc-item">
                <button
                  type="button"
                  className={`doc-item-btn ${isSelected ? 'doc-item-btn-selected' : ''}`}
                  onClick={() => onSelectDoc(doc.id)}
                >
                  <div className="doc-item-title">{doc.original_filename}</div>
                  <div className="doc-item-badges">
                    <span className="badge badge-year">
                      {doc.tax_year !== null && doc.tax_year !== undefined
                        ? doc.tax_year
                        : 'No year'}
                    </span>
                    {ownerLabel ? <span className="badge badge-info">{ownerLabel}</span> : null}
                    {confBadge ? (
                      <span className={confBadge.className}>{confBadge.label}</span>
                    ) : (
                      <span className={extBadge.className}>{extBadge.label}</span>
                    )}
                    {doc.status === 'archived_missing_in_nextcloud' ? (
                      <span className="badge badge-archived">Archived</span>
                    ) : null}
                  </div>
                  <div className="sync-meta-line">
                    {doc.doc_category ? `${doc.doc_category} · ` : ''}
                    {doc.page_count ?? 0}p · {formatBytes(doc.size_bytes)}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
