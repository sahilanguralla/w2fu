import React, { useCallback, useEffect, useState } from 'react';
import type { DocumentDetailResponse, LineItemRecord } from '../../../shared/types';
import {
  getDocumentDownloadUrl,
  getDocumentLineItems,
  getErrorMessage,
  parseDocument,
} from '../api';
import {
  buildTaxYearOptions,
  formatBytes,
  formatCurrency,
  formatTimestamp,
  getConfidenceBadge,
  getExtractionBadge,
  getReconciliationBadge,
} from '../formatters';

const OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

type InspectorTab = 'line_items' | 'pages';
type ParsingMode = 'deterministic' | 'llm' | null;

interface ParseNotice {
  type: 'error' | 'warning' | 'success';
  text: string;
}

export interface PdfInspectorProps {
  selectedDocId: string | null;
  detail: DocumentDetailResponse | null;
  loading: boolean;
  revealUnmasked: boolean;
  onToggleReveal: (reveal: boolean) => void;
  onReextract: (docId: string) => void | Promise<void>;
  reextracting: boolean;
  onUpdateTaxYear: (docId: string, nextYear: number | null) => void | Promise<void>;
  updatingYear: boolean;
  initialPageNumber?: number | null;
  onParsed?: () => void | Promise<void>;
  onInspectItem?: (itemId: number) => void;
}

export default function PdfInspector({
  selectedDocId,
  detail,
  loading,
  revealUnmasked,
  onToggleReveal,
  onReextract,
  reextracting,
  onUpdateTaxYear,
  updatingYear,
  initialPageNumber = null,
  onParsed,
  onInspectItem,
}: PdfInspectorProps) {
  const [selectedPageIdx, setSelectedPageIdx] = useState(0);
  const [draftYear, setDraftYear] = useState('');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('line_items');
  const [lineItems, setLineItems] = useState<LineItemRecord[]>([]);
  const [loadingLineItems, setLoadingLineItems] = useState(false);
  const [parsingMode, setParsingMode] = useState<ParsingMode>(null);
  const [parseNotice, setParseNotice] = useState<ParseNotice | null>(null);

  const doc = detail?.document || null;
  const pages = Array.isArray(detail?.pages) ? detail.pages : [];
  const isMasked = detail ? Boolean(detail.masked) : true;

  const loadLineItems = useCallback(async (docId: string | null, reveal: boolean) => {
    if (!docId) {
      setLineItems([]);
      return;
    }
    setLoadingLineItems(true);
    try {
      const data = await getDocumentLineItems(docId, { reveal: Boolean(reveal) });
      setLineItems(Array.isArray(data?.line_items) ? data.line_items : []);
    } catch {
      setLineItems([]);
    } finally {
      setLoadingLineItems(false);
    }
  }, []);

  useEffect(() => {
    setSelectedPageIdx(0);
    setParseNotice(null);
  }, [selectedDocId]);

  useEffect(() => {
    loadLineItems(selectedDocId, revealUnmasked);
  }, [selectedDocId, revealUnmasked, doc?.parse_status, doc?.parsed_at, loadLineItems]);

  useEffect(() => {
    if (!initialPageNumber || pages.length === 0) {
      return;
    }
    const targetNum = Number(initialPageNumber);
    const matchIdx = pages.findIndex((p) => Number(p.page_number) === targetNum);
    if (matchIdx >= 0) {
      setSelectedPageIdx(matchIdx);
    } else if (targetNum >= 1 && targetNum <= pages.length) {
      setSelectedPageIdx(targetNum - 1);
    }
    setInspectorTab('pages');
  }, [initialPageNumber, pages]);

  async function handleParse(useLlm: boolean) {
    if (!doc) {
      return;
    }
    setParsingMode(useLlm ? 'llm' : 'deterministic');
    setParseNotice(null);
    try {
      const result = await parseDocument(doc.id, { use_llm: useLlm });
      const count = result?.line_items_count ?? 0;
      const rawWarnings = Array.isArray(result?.warnings) ? result.warnings : [];
      const warningTexts = rawWarnings
        .map((w) => (typeof w === 'string' ? w : w?.title || w?.message || w?.code || ''))
        .filter(Boolean);
      setParseNotice({
        type: warningTexts.length > 0 ? 'warning' : 'success',
        text: `Parsed ${count} line item(s)${
          warningTexts.length > 0 ? ` · ${warningTexts.join(' | ')}` : '.'
        }`,
      });
      await loadLineItems(doc.id, revealUnmasked);
      if (onParsed) {
        await onParsed();
      }
    } catch (err: unknown) {
      setParseNotice({ type: 'error', text: getErrorMessage(err, 'Parse failed.') });
    } finally {
      setParsingMode(null);
    }
  }

  function handleJumpPage(pageNum: number | null) {
    if (!pageNum || pages.length === 0) {
      return;
    }
    const targetNum = Number(pageNum);
    const matchIdx = pages.findIndex((p) => Number(p.page_number) === targetNum);
    setSelectedPageIdx(
      matchIdx >= 0 ? matchIdx : Math.max(0, Math.min(pages.length - 1, targetNum - 1)),
    );
    setInspectorTab('pages');
  }

  useEffect(() => {
    if (selectedPageIdx >= pages.length && pages.length > 0) {
      setSelectedPageIdx(0);
    }
  }, [pages.length, selectedPageIdx]);

  useEffect(() => {
    if (!doc) {
      setDraftYear('');
      return;
    }
    setDraftYear(doc.tax_year !== null && doc.tax_year !== undefined ? String(doc.tax_year) : '');
  }, [doc]);

  if (!selectedDocId) {
    return (
      <section className="panel inspector-pane" aria-label="PDF structure inspector">
        <div className="empty-state">
          <h2 className="empty-state-title">Select a PDF statement</h2>
          <p>
            Choose a document from the left sidebar to inspect its metadata, extracted page text,
            and detected tables.
          </p>
        </div>
      </section>
    );
  }

  if (loading && !doc) {
    return (
      <section className="panel inspector-pane" aria-label="PDF structure inspector">
        <div className="empty-state">
          <h2 className="empty-state-title">Loading PDF inspection...</h2>
        </div>
      </section>
    );
  }

  if (!doc) {
    return (
      <section className="panel inspector-pane" aria-label="PDF structure inspector">
        <div className="empty-state">
          <h2 className="empty-state-title">Document unavailable</h2>
          <p>Select another document from the list or refresh via Sync Now.</p>
        </div>
      </section>
    );
  }

  const currentDocId = doc.id;
  const extBadge = getExtractionBadge(doc.extraction_status);
  const yearOptions = buildTaxYearOptions(doc.tax_year);
  const currentYearString =
    doc.tax_year !== null && doc.tax_year !== undefined ? String(doc.tax_year) : '';
  const yearDirty = draftYear !== currentYearString;
  const activePage = pages[selectedPageIdx] || null;
  const activeTables = Array.isArray(activePage?.tables_json) ? activePage.tables_json : [];

  function handleSaveYear(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextYear = draftYear === '' ? null : Number.parseInt(draftYear, 10);
    onUpdateTaxYear(currentDocId, nextYear);
  }

  return (
    <section className="panel inspector-pane" aria-label="PDF structure inspector">
      <div className="inspector-header">
        <div className="inspector-title-group">
          <h2 className="inspector-filename">{doc.original_filename}</h2>
          <div className="inspector-path">
            {doc.nextcloud_path || doc.folder_path || 'Uploaded locally'}
          </div>
          <div className="doc-item-badges">
            <span className={extBadge.className}>{extBadge.label}</span>
            {doc.doc_owner ? (
              <span className="badge badge-info">
                {OWNER_LABELS[doc.doc_owner] || doc.doc_owner}
              </span>
            ) : null}
            {doc.doc_category ? <span className="badge">{doc.doc_category}</span> : null}
            {doc.institution ? <span className="badge">{doc.institution}</span> : null}
            {doc.parse_status ? (
              <span className={getConfidenceBadge(doc.parse_status).className}>
                {getConfidenceBadge(doc.parse_status).label}
              </span>
            ) : null}
            {doc.status === 'archived_missing_in_nextcloud' ? (
              <span className="badge badge-archived">Archived</span>
            ) : (
              <span className="badge">Active</span>
            )}
            <span className="badge">{doc.source}</span>
          </div>
        </div>

        <div className="inspector-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => handleParse(false)}
            disabled={parsingMode !== null || loading}
          >
            {parsingMode === 'deterministic' ? 'Parsing...' : 'Re-parse'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => handleParse(true)}
            disabled={parsingMode !== null || loading}
          >
            {parsingMode === 'llm' ? 'Running LLM...' : 'Parse w/ Local LLM'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onReextract(doc.id)}
            disabled={reextracting || loading}
          >
            {reextracting ? 'Re-extracting...' : 'Re-extract'}
          </button>
          <a className="btn btn-primary btn-sm" href={getDocumentDownloadUrl(doc.id)}>
            Download PDF
          </a>
        </div>
      </div>

      {parseNotice ? (
        <div
          className={`alert ${
            parseNotice.type === 'error'
              ? 'alert-error'
              : parseNotice.type === 'warning'
                ? 'alert-warning'
                : 'alert-success'
          }`}
          role="status"
        >
          <span>{parseNotice.text}</span>
        </div>
      ) : null}

      {doc.extraction_error ? (
        <div className="alert alert-error" role="alert">
          <span>Extraction error: {doc.extraction_error}</span>
        </div>
      ) : null}

      {doc.extraction_status === 'scanned_no_text' ? (
        <div className="alert alert-warning" role="status">
          <span>
            No selectable text was extracted from this PDF (likely a scanned image). OCR / LLM
            fallback will handle this in a future phase.
          </span>
        </div>
      ) : null}

      {doc.extraction_status === 'encrypted_pdf' ? (
        <div className="alert alert-warning" role="status">
          <span>This PDF is password-protected and could not be inspected.</span>
        </div>
      ) : null}

      <div className="inspector-toolbar">
        <form className="toolbar-group" onSubmit={handleSaveYear}>
          <label className="field-label" htmlFor="inspector-tax-year">
            Tax Year
          </label>
          <select
            id="inspector-tax-year"
            className="select-input tax-year-select"
            value={draftYear}
            onChange={(e) => setDraftYear(e.target.value)}
            disabled={updatingYear}
          >
            <option value="">Unassigned</option>
            {yearOptions.map((y) => (
              <option key={y} value={String(y)}>
                {y}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="btn btn-secondary btn-sm"
            disabled={!yearDirty || updatingYear}
          >
            {updatingYear ? 'Saving...' : 'Save Year'}
          </button>
        </form>

        <div className="toolbar-group">
          <span className="field-label">PII Display</span>
          <div className="segmented" role="group" aria-label="PII masking mode">
            <button
              type="button"
              className={`segmented-btn ${!revealUnmasked ? 'segmented-btn-active' : ''}`}
              onClick={() => {
                if (revealUnmasked) {
                  onToggleReveal(false);
                }
              }}
              disabled={loading}
            >
              Masked PII
            </button>
            <button
              type="button"
              className={`segmented-btn ${revealUnmasked ? 'segmented-btn-warning' : ''}`}
              onClick={() => {
                if (!revealUnmasked) {
                  onToggleReveal(true);
                }
              }}
              disabled={loading}
            >
              Reveal Unmasked
            </button>
          </div>
          <span className={isMasked ? 'badge badge-extracted' : 'badge badge-warning'}>
            {isMasked ? 'SSN/Account Masked' : 'Unmasked View'}
          </span>
        </div>
      </div>

      <details className="disclosure-panel">
        <summary className="disclosure-summary">
          File Metadata &amp; Integrity ({formatBytes(doc.size_bytes)} · {doc.page_count ?? 0} page
          {doc.page_count === 1 ? '' : 's'})
        </summary>
        <div className="disclosure-body">
          <div className="meta-grid">
            <div className="meta-card">
              <div className="meta-card-label">Folder Path</div>
              <div className="meta-card-value mono-value">{doc.folder_path || '/'}</div>
            </div>
            <div className="meta-card">
              <div className="meta-card-label">Size &amp; Pages</div>
              <div className="meta-card-value">
                {formatBytes(doc.size_bytes)} · {doc.page_count ?? 0} page
                {doc.page_count === 1 ? '' : 's'}
              </div>
            </div>
            <div className="meta-card">
              <div className="meta-card-label">Extracted Chars</div>
              <div className="meta-card-value">{(doc.text_char_count ?? 0).toLocaleString()}</div>
            </div>
            <div className="meta-card">
              <div className="meta-card-label">SHA-256</div>
              <div className="meta-card-value mono-value">
                {doc.sha256 ? `${String(doc.sha256).slice(0, 16)}...` : 'N/A'}
              </div>
            </div>
            <div className="meta-card">
              <div className="meta-card-label">Last Synced</div>
              <div className="meta-card-value">{formatTimestamp(doc.last_synced_at)}</div>
            </div>
          </div>
        </div>
      </details>

      <div className="segmented" role="tablist" aria-label="Inspector content tabs">
        <button
          type="button"
          role="tab"
          aria-selected={inspectorTab === 'line_items'}
          className={`segmented-btn ${inspectorTab === 'line_items' ? 'segmented-btn-active' : ''}`}
          onClick={() => setInspectorTab('line_items')}
        >
          Parsed Line Items ({lineItems.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={inspectorTab === 'pages'}
          className={`segmented-btn ${inspectorTab === 'pages' ? 'segmented-btn-active' : ''}`}
          onClick={() => setInspectorTab('pages')}
        >
          Pages &amp; Tables ({pages.length})
        </button>
      </div>

      {inspectorTab === 'line_items' ? (
        <section className="inspector-section" aria-label="Parsed line items">
          <div className="section-header-row">
            <h3 className="section-title">Parsed Line Items ({lineItems.length})</h3>
            {loadingLineItems ? <span className="doc-count-label">Loading...</span> : null}
          </div>
          {lineItems.length === 0 ? (
            <div className="meta-card">
              <span className="doc-count-label">
                No parsed line items yet. Click Re-parse or Parse w/ Local LLM above.
              </span>
            </div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Label / Category</th>
                    <th>Owner</th>
                    <th>Scope</th>
                    <th className="text-right">Amount</th>
                    <th>Jurisdictions</th>
                    <th>Status</th>
                    <th>Page</th>
                    <th>Provenance</th>
                  </tr>
                </thead>
                <tbody>
                  {lineItems.map((item) => {
                    const conf = getConfidenceBadge(item.confidence_status);
                    const recon = getReconciliationBadge(item.reconciliation_status);
                    const rowClass =
                      item.reconciliation_status && item.reconciliation_status !== 'active'
                        ? 'waterfall-row-dimmed'
                        : '';
                    return (
                      <tr key={item.id} className={rowClass}>
                        <td>
                          <div>{item.label}</div>
                          <div className="doc-count-label">{item.category}</div>
                        </td>
                        <td>{OWNER_LABELS[item.owner] || item.owner || 'user'}</td>
                        <td>{item.amount_scope || 'period'}</td>
                        <td className="text-right">{formatCurrency(item.amount_cents)}</td>
                        <td>
                          <div className="pill-row">
                            {item.taxable_fed ? (
                              <span className="badge badge-info">Fed</span>
                            ) : null}
                            {item.taxable_ca ? <span className="badge badge-info">CA</span> : null}
                            {item.taxable_ny ? <span className="badge badge-info">NY</span> : null}
                            {item.taxable_fica ? (
                              <span className="badge badge-info">FICA</span>
                            ) : null}
                          </div>
                        </td>
                        <td>
                          <div className="pill-row">
                            <span className={conf.className}>{conf.label}</span>
                            <span className={recon.className}>{recon.label}</span>
                          </div>
                        </td>
                        <td>
                          {item.page_number ? (
                            <button
                              type="button"
                              className="btn-link"
                              onClick={() => handleJumpPage(item.page_number)}
                            >
                              p.{item.page_number}
                            </button>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="source-chip"
                            onClick={() => onInspectItem?.(item.id)}
                          >
                            Inspect ↗
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : pages.length === 0 ? (
        <div className="empty-state">
          <p className="empty-state-title">No extracted pages stored</p>
          <p>
            Click Re-extract to run PDF inspection again, or download the raw PDF to view it
            locally.
          </p>
        </div>
      ) : (
        <>
          <div className="page-bar">
            <div className="page-pills" role="navigation" aria-label="PDF pages">
              {pages.map((page, idx) => (
                <button
                  key={page.id ?? page.page_number ?? idx}
                  type="button"
                  className={`page-pill ${idx === selectedPageIdx ? 'page-pill-active' : ''}`}
                  onClick={() => setSelectedPageIdx(idx)}
                >
                  Page {page.page_number ?? idx + 1}
                </button>
              ))}
            </div>
            <div className="toolbar-group">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={selectedPageIdx <= 0}
                onClick={() => setSelectedPageIdx((prev) => Math.max(0, prev - 1))}
              >
                Prev
              </button>
              <span className="doc-count-label">
                Page {activePage?.page_number ?? selectedPageIdx + 1} of {pages.length}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={selectedPageIdx >= pages.length - 1}
                onClick={() => setSelectedPageIdx((prev) => Math.min(pages.length - 1, prev + 1))}
              >
                Next
              </button>
            </div>
          </div>

          <section className="inspector-section" aria-label="Extracted page text">
            <div className="section-header-row">
              <h3 className="section-title">
                Extracted Text (Page {activePage?.page_number ?? selectedPageIdx + 1})
              </h3>
              <span className="doc-count-label">
                {String(activePage?.raw_text || '').length.toLocaleString()} chars
              </span>
            </div>
            <pre className="extracted-text">
              {activePage?.raw_text ? activePage.raw_text : '(No text extracted on this page)'}
            </pre>
          </section>

          <section className="inspector-section" aria-label="Detected tables">
            <div className="section-header-row">
              <h3 className="section-title">Detected Tables ({activeTables.length})</h3>
            </div>
            {activeTables.length === 0 ? (
              <div className="meta-card">
                <span className="doc-count-label">No tables detected on this page.</span>
              </div>
            ) : (
              <div className="tables-stack">
                {activeTables.map((table, tableIdx) => {
                  const rows = Array.isArray(table) ? table : [];
                  if (rows.length === 0) {
                    return null;
                  }
                  const headerRow = Array.isArray(rows[0]) ? rows[0] : [];
                  const bodyRows = rows.slice(1);
                  return (
                    <div key={tableIdx} className="table-card">
                      <div className="table-card-header">
                        Table {tableIdx + 1} · {rows.length} row{rows.length === 1 ? '' : 's'}
                      </div>
                      <div className="table-scroll">
                        <table className="data-table">
                          {headerRow.length > 0 ? (
                            <thead>
                              <tr>
                                {headerRow.map((cell, cellIdx) => (
                                  <th key={cellIdx} scope="col">
                                    {cell !== null && cell !== undefined ? String(cell) : ''}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                          ) : null}
                          <tbody>
                            {bodyRows.map((row, rowIdx) => {
                              const cells = Array.isArray(row) ? row : [row];
                              return (
                                <tr key={rowIdx}>
                                  {cells.map((cell, cellIdx) => (
                                    <td key={cellIdx}>
                                      {cell !== null && cell !== undefined ? String(cell) : ''}
                                    </td>
                                  ))}
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}
    </section>
  );
}
