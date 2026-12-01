import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccountRecord,
  LineItemAuditRecord,
  LineItemProvenanceResponse,
  LineItemRecord,
  OwnerRole,
} from '../../../shared/types';
import {
  confirmLineItem,
  getErrorMessage,
  getLineItemProvenance,
  overrideLineItem,
  saveLabelMapping,
} from '../api';
import {
  formatCurrency,
  formatDollarsInput,
  formatTimestamp,
  getConfidenceBadge,
  getReconciliationBadge,
  parseDollarsToCents,
} from '../formatters';

const OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const LINE_ITEM_CATEGORIES = [
  'wage_regular',
  'wage_imputed',
  'employer_benefit_nontaxable',
  'pretax_401k',
  'pretax_hsa',
  'pretax_sec125',
  'pretax_commuter',
  'taxable_wages_fed',
  'taxable_wages_ca',
  'taxable_wages_ny',
  'taxable_wages_medicare',
  'taxable_wages_oasdi',
  'withholding_fed',
  'withholding_fed_extra',
  'withholding_ca',
  'withholding_ny',
  'withholding_oasdi',
  'withholding_medicare',
  'withholding_casdi',
  'rsu_income',
  'rsu_withholding_total',
  'interest_taxable',
  'interest_us_treasury',
  'dividend_ordinary',
  'dividend_qualified',
  'cap_gain_short_term',
  'cap_gain_long_term',
  'foreign_tax_paid',
  'other_income_misc',
];

type LineItemWithOptionalQuote = LineItemRecord & {
  source_quote?: string | null;
};

type AccountWithOptionalName = AccountRecord & {
  account_name?: string | null;
};

type AuditEntry = LineItemAuditRecord & {
  field_name?: string;
  old_value?: unknown;
  new_value?: unknown;
  changed_at?: string;
  changed_by?: string;
};

type ProvenanceData = Omit<LineItemProvenanceResponse, 'line_item' | 'account' | 'audit_trail'> & {
  line_item: LineItemWithOptionalQuote;
  account: AccountWithOptionalName | null;
  audit_trail: AuditEntry[];
};

interface AuditDiff {
  field: string;
  oldValue: string;
  newValue: string;
}

function formatOwner(owner: OwnerRole | string | null | undefined): string {
  if (!owner) {
    return 'Unknown';
  }
  return OWNER_LABELS[owner] || owner;
}

function formatAuditFieldValue(fieldName: string, value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (fieldName === 'amount_cents' && typeof value === 'number') {
    return formatCurrency(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  return String(value);
}

function extractAuditChanges(entry: AuditEntry): AuditDiff[] {
  if (entry.field_name) {
    return [
      {
        field: entry.field_name,
        oldValue: formatAuditFieldValue(entry.field_name, entry.old_value),
        newValue: formatAuditFieldValue(entry.field_name, entry.new_value),
      },
    ];
  }
  const before =
    entry.before_json && typeof entry.before_json === 'object' ? entry.before_json : {};
  const after = entry.after_json && typeof entry.after_json === 'object' ? entry.after_json : {};
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
  const diffs: AuditDiff[] = [];
  for (const key of keys) {
    if (before[key] !== after[key]) {
      diffs.push({
        field: key,
        oldValue: formatAuditFieldValue(key, before[key]),
        newValue: formatAuditFieldValue(key, after[key]),
      });
    }
  }
  return diffs;
}

export interface ProvenanceDrawerProps {
  itemId: number | null;
  revealPii: boolean;
  onClose: () => void;
  onJumpToPdfPage?: (docId: string, pageNum: number) => void;
  onItemUpdated?: (item: LineItemRecord) => void | Promise<void>;
}

export default function ProvenanceDrawer({
  itemId,
  revealPii,
  onClose,
  onJumpToPdfPage,
  onItemUpdated,
}: ProvenanceDrawerProps) {
  const [provenance, setProvenance] = useState<ProvenanceData | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionSuccess, setActionSuccess] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [amountInput, setAmountInput] = useState('0.00');
  const [category, setCategory] = useState('other_income_misc');
  const [taxableFed, setTaxableFed] = useState(true);
  const [taxableCa, setTaxableCa] = useState(true);
  const [taxableNy, setTaxableNy] = useState(false);
  const [taxableFica, setTaxableFica] = useState(false);
  const [excludeItem, setExcludeItem] = useState(false);
  const [reason, setReason] = useState('');
  const [saveMapping, setSaveMapping] = useState(false);
  const [mappingInstitution, setMappingInstitution] = useState('');

  const reqIdRef = useRef(0);
  const hasItem = itemId !== null && itemId !== undefined;
  const busy = confirming || submitting;

  const syncFormFromProvenance = useCallback((data: ProvenanceData) => {
    const item = data?.line_item;
    if (!item) {
      return;
    }
    setAmountInput(formatDollarsInput(item.amount_cents));
    setCategory(item.category || 'other_income_misc');
    setTaxableFed(Boolean(item.taxable_fed));
    setTaxableCa(Boolean(item.taxable_ca));
    setTaxableNy(Boolean(item.taxable_ny));
    setTaxableFica(Boolean(item.taxable_fica));
    setExcludeItem(
      item.confidence_status === 'excluded' || item.reconciliation_status === 'excluded_user',
    );
    setReason('');
    setSaveMapping(false);
    setMappingInstitution(data?.document?.institution || data?.account?.institution || '');
  }, []);

  const fetchProvenance = useCallback(
    async ({ resetMessages = false }: { resetMessages?: boolean } = {}) => {
      if (itemId === null || itemId === undefined) {
        return;
      }
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setLoadError('');
      if (resetMessages) {
        setActionError('');
        setActionSuccess('');
      }
      try {
        const data = await getLineItemProvenance(itemId, { reveal: Boolean(revealPii) });
        if (reqId !== reqIdRef.current) {
          return;
        }
        setProvenance(data);
        syncFormFromProvenance(data);
      } catch (err: unknown) {
        if (reqId !== reqIdRef.current) {
          return;
        }
        setLoadError(getErrorMessage(err, 'Failed to load line item provenance.'));
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [itemId, revealPii, syncFormFromProvenance],
  );

  useEffect(() => {
    if (!hasItem) {
      reqIdRef.current += 1;
      setProvenance(null);
      setLoadError('');
      setActionError('');
      setActionSuccess('');
      return;
    }
    fetchProvenance({ resetMessages: true });
  }, [hasItem, fetchProvenance]);

  useEffect(() => {
    if (!hasItem) {
      return undefined;
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busy) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasItem, busy, onClose]);

  const categoryOptions = useMemo(() => {
    const currentCat = provenance?.line_item?.category;
    if (currentCat && !LINE_ITEM_CATEGORIES.includes(currentCat)) {
      return [currentCat, ...LINE_ITEM_CATEGORIES];
    }
    return LINE_ITEM_CATEGORIES;
  }, [provenance?.line_item?.category]);

  if (itemId === null || itemId === undefined) {
    return null;
  }

  const lineItem = provenance?.line_item || null;
  const doc = provenance?.document || null;
  const account = provenance?.account || null;
  const auditTrail = Array.isArray(provenance?.audit_trail) ? provenance.audit_trail : [];

  const confBadge = lineItem ? getConfidenceBadge(lineItem.confidence_status) : null;
  const reconBadge = lineItem ? getReconciliationBadge(lineItem.reconciliation_status) : null;
  const sourceQuote = lineItem ? (lineItem.source_quote ?? lineItem.raw_line ?? '') : '';

  async function handleConfirm() {
    if (!lineItem || busy || itemId === null) {
      return;
    }
    setConfirming(true);
    setActionError('');
    setActionSuccess('');
    try {
      const result = await confirmLineItem(itemId);
      await fetchProvenance({ resetMessages: false });
      setActionSuccess('Extracted value confirmed.');
      if (typeof onItemUpdated === 'function' && result?.line_item) {
        await onItemUpdated(result.line_item);
      }
    } catch (err: unknown) {
      setActionError(getErrorMessage(err, 'Failed to confirm line item.'));
    } finally {
      setConfirming(false);
    }
  }

  async function handleOverrideSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lineItem || busy || itemId === null) {
      return;
    }

    const trimmedAmount = String(amountInput ?? '')
      .replaceAll('$', '')
      .replaceAll(',', '')
      .trim();
    const numericAmount = Number(trimmedAmount);
    if (!trimmedAmount || Number.isNaN(numericAmount) || !Number.isFinite(numericAmount)) {
      setActionError('Please enter a valid dollar amount.');
      return;
    }

    const trimmedInstitution = mappingInstitution.trim();
    if (saveMapping && !trimmedInstitution) {
      setActionError('Institution name is required to save a persistent label mapping.');
      return;
    }

    const amountCents = parseDollarsToCents(trimmedAmount);
    const effectiveReason = reason.trim() || 'Manual override';

    setSubmitting(true);
    setActionError('');
    setActionSuccess('');
    try {
      const result = await overrideLineItem(itemId, {
        amount_cents: amountCents,
        category,
        taxable_fed: taxableFed,
        taxable_ca: taxableCa,
        taxable_ny: taxableNy,
        taxable_fica: taxableFica,
        exclude: excludeItem,
        reason: effectiveReason,
      });

      if (saveMapping) {
        await saveLabelMapping({
          institution: trimmedInstitution,
          raw_label: lineItem.label || '',
          mapped_category: category,
          taxable_fed: taxableFed,
          taxable_ca: taxableCa,
          taxable_ny: taxableNy,
          taxable_fica: taxableFica,
          explanation: effectiveReason,
        });
      }

      await fetchProvenance({ resetMessages: false });
      setActionSuccess(
        saveMapping
          ? 'Override applied and persistent label mapping saved.'
          : 'Line item override saved.',
      );
      if (typeof onItemUpdated === 'function' && result?.line_item) {
        await onItemUpdated(result.line_item);
      }
    } catch (err: unknown) {
      setActionError(getErrorMessage(err, 'Failed to save override.'));
    } finally {
      setSubmitting(false);
    }
  }

  function handleJumpToPdf() {
    if (typeof onJumpToPdfPage === 'function' && doc?.id) {
      onJumpToPdfPage(doc.id, lineItem?.page_number || 1);
    }
  }

  return (
    <div
      className="modal-backdrop drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <aside
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="provenance-drawer-title"
      >
        <div className="modal-header drawer-header">
          <div>
            <div className="section-kicker">Line Item Provenance</div>
            <h2 id="provenance-drawer-title" className="modal-title">
              {lineItem ? lineItem.label : `Line Item #${itemId}`}
            </h2>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            disabled={busy}
            aria-label="Close provenance drawer"
          >
            Close
          </button>
        </div>

        <div className="drawer-body">
          {loadError ? (
            <div className="alert alert-error" role="alert">
              <span>{loadError}</span>
            </div>
          ) : null}

          {actionError ? (
            <div className="alert alert-error" role="alert">
              <span>{actionError}</span>
            </div>
          ) : null}

          {actionSuccess ? (
            <div className="alert alert-success" role="status">
              <span>{actionSuccess}</span>
            </div>
          ) : null}

          {loading && !lineItem ? (
            <div className="empty-state">
              <p className="empty-state-title">Loading provenance...</p>
            </div>
          ) : null}

          {lineItem ? (
            <>
              {/* 1. Calm Hero Amount & Status */}
              <section className="drawer-section" aria-labelledby="prov-section-picked">
                <div className="drawer-hero-amount mono-value">
                  {formatCurrency(lineItem.amount_cents)}
                </div>
                <div className="field-hint">
                  {lineItem.label} · <span className="mono-value">{lineItem.category}</span> ·{' '}
                  {formatOwner(lineItem.owner)} · {lineItem.amount_scope || 'period'}
                </div>

                <div className="doc-item-badges">
                  {confBadge ? (
                    <span className={confBadge.className}>{confBadge.label}</span>
                  ) : null}
                  {reconBadge ? (
                    <span className={reconBadge.className}>{reconBadge.label}</span>
                  ) : null}
                  <span className="badge">Tier: {lineItem.parser_tier || 'tier1'}</span>
                </div>

                {lineItem.confidence_status === 'needs_confirmation' ? (
                  <div className="alert alert-warning">
                    <span>This value requires confirmation before full confidence is granted.</span>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={handleConfirm}
                      disabled={busy}
                    >
                      {confirming ? 'Confirming...' : 'Confirm Extracted Value'}
                    </button>
                  </div>
                ) : null}
              </section>

              {/* 2. Quote-First Source Evidence & Taxability */}
              <section className="drawer-section" aria-labelledby="prov-section-evidence">
                <div className="section-header-row">
                  <h3 id="prov-section-evidence" className="section-title">
                    Source Evidence
                  </h3>
                  {doc?.id && typeof onJumpToPdfPage === 'function' ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={handleJumpToPdf}
                    >
                      View Page {lineItem.page_number || 1} in PDF Inspector ↗
                    </button>
                  ) : null}
                </div>

                <div className="field-group">
                  <span className="field-label">
                    Verbatim Source Quote {provenance?.masked ? '(PII Masked)' : '(Unmasked)'}
                  </span>
                  <pre className="source-quote-box">
                    {sourceQuote || 'No verbatim source quote recorded for this line item.'}
                  </pre>
                </div>

                {lineItem.explanation ? (
                  <div className="alert alert-info">
                    <span>{lineItem.explanation}</span>
                  </div>
                ) : null}

                {lineItem.reconciliation_note ? (
                  <div className="alert alert-warning">
                    <span>Reconciliation note: {lineItem.reconciliation_note}</span>
                  </div>
                ) : null}

                <div className="field-group">
                  <span className="field-label">Jurisdiction Taxability</span>
                  <div className="doc-item-badges">
                    <span className={lineItem.taxable_fed ? 'badge badge-extracted' : 'badge'}>
                      Fed: {lineItem.taxable_fed ? 'Taxable' : 'Non-taxable'}
                    </span>
                    <span className={lineItem.taxable_ca ? 'badge badge-extracted' : 'badge'}>
                      CA: {lineItem.taxable_ca ? 'Taxable' : 'Non-taxable'}
                    </span>
                    <span className={lineItem.taxable_ny ? 'badge badge-extracted' : 'badge'}>
                      NY: {lineItem.taxable_ny ? 'Taxable' : 'Non-taxable'}
                    </span>
                    <span className={lineItem.taxable_fica ? 'badge badge-extracted' : 'badge'}>
                      FICA: {lineItem.taxable_fica ? 'Taxable' : 'Non-taxable'}
                    </span>
                  </div>
                </div>

                {doc ? (
                  <div className="meta-grid">
                    <div className="meta-card">
                      <div className="meta-card-label">Source Document</div>
                      <div className="meta-card-value">{doc.original_filename}</div>
                    </div>
                    <div className="meta-card">
                      <div className="meta-card-label">Institution</div>
                      <div className="meta-card-value">{doc.institution || '—'}</div>
                    </div>
                    <div className="meta-card">
                      <div className="meta-card-label">Tax Year / Page</div>
                      <div className="meta-card-value">
                        {doc.tax_year !== null && doc.tax_year !== undefined ? doc.tax_year : '—'} ·{' '}
                        {lineItem.page_number ? `Page ${lineItem.page_number}` : 'N/A'}
                      </div>
                    </div>
                  </div>
                ) : null}

                {account ? (
                  <div className="field-group">
                    <span className="field-label">Linked Account</span>
                    <div className="meta-grid">
                      <div className="meta-card">
                        <div className="meta-card-label">Account</div>
                        <div className="meta-card-value">
                          {account.account_name || account.account_label || '—'}
                          {account.account_last4 ? ` (····${account.account_last4})` : ''}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Tax Wrapper</div>
                        <div className="meta-card-value">{account.tax_wrapper || '—'}</div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Account Owner</div>
                        <div className="meta-card-value">{formatOwner(account.owner)}</div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </section>

              {/* 3. Collapsible Override Disclosure */}
              <details
                className="disclosure-panel"
                open={lineItem.confidence_status === 'needs_confirmation'}
              >
                <summary className="disclosure-summary" id="prov-section-override">
                  Adjust Amount, Category, or Taxability
                </summary>
                <div className="disclosure-body">
                  <form className="form-stack" onSubmit={handleOverrideSubmit} noValidate>
                    <div className="meta-grid">
                      <div className="field-group">
                        <label className="field-label" htmlFor="override-amount-dollars">
                          Amount ($)
                        </label>
                        <input
                          id="override-amount-dollars"
                          className="text-input"
                          type="text"
                          inputMode="decimal"
                          value={amountInput}
                          onChange={(e) => setAmountInput(e.target.value)}
                          disabled={busy}
                          required
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor="override-category-select">
                          Category
                        </label>
                        <select
                          id="override-category-select"
                          className="select-input"
                          value={category}
                          onChange={(e) => setCategory(e.target.value)}
                          disabled={busy}
                        >
                          {categoryOptions.map((cat) => (
                            <option key={cat} value={cat}>
                              {cat}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="field-group">
                      <span className="field-label">Jurisdiction Flags &amp; Exclusion</span>
                      <div className="toolbar-group">
                        <label className="checkbox-label">
                          <input
                            type="checkbox"
                            checked={taxableFed}
                            onChange={(e) => setTaxableFed(e.target.checked)}
                            disabled={busy}
                          />
                          <span>Federal</span>
                        </label>
                        <label className="checkbox-label">
                          <input
                            type="checkbox"
                            checked={taxableCa}
                            onChange={(e) => setTaxableCa(e.target.checked)}
                            disabled={busy}
                          />
                          <span>California</span>
                        </label>
                        <label className="checkbox-label">
                          <input
                            type="checkbox"
                            checked={taxableNy}
                            onChange={(e) => setTaxableNy(e.target.checked)}
                            disabled={busy}
                          />
                          <span>New York</span>
                        </label>
                        <label className="checkbox-label">
                          <input
                            type="checkbox"
                            checked={taxableFica}
                            onChange={(e) => setTaxableFica(e.target.checked)}
                            disabled={busy}
                          />
                          <span>FICA</span>
                        </label>
                        <label className="checkbox-label">
                          <input
                            type="checkbox"
                            checked={excludeItem}
                            onChange={(e) => setExcludeItem(e.target.checked)}
                            disabled={busy}
                          />
                          <span>Exclude from totals</span>
                        </label>
                      </div>
                    </div>

                    <div className="field-group">
                      <label className="field-label" htmlFor="override-reason-input">
                        Reason
                      </label>
                      <input
                        id="override-reason-input"
                        className="text-input"
                        type="text"
                        placeholder="Explain why this value or category was adjusted"
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        disabled={busy}
                      />
                    </div>

                    <div className="field-group">
                      <label className="checkbox-label">
                        <input
                          type="checkbox"
                          checked={saveMapping}
                          onChange={(e) => setSaveMapping(e.target.checked)}
                          disabled={busy}
                        />
                        <span>Also save persistent label mapping for this institution</span>
                      </label>

                      {saveMapping && !(doc?.institution || account?.institution) ? (
                        <input
                          className="text-input"
                          type="text"
                          placeholder="Institution name (e.g., Employer, Fidelity)"
                          value={mappingInstitution}
                          onChange={(e) => setMappingInstitution(e.target.value)}
                          disabled={busy}
                          aria-label="Institution for persistent label mapping"
                        />
                      ) : null}
                    </div>

                    <div className="modal-actions">
                      <button type="submit" className="btn btn-primary" disabled={busy}>
                        {submitting ? 'Saving Override...' : 'Save Override'}
                      </button>
                    </div>
                  </form>
                </div>
              </details>

              {/* 4. Audit Trail */}
              <section className="drawer-section" aria-labelledby="prov-section-audit">
                <h3 id="prov-section-audit" className="section-title">
                  Override Audit Trail
                </h3>

                {auditTrail.length === 0 ? (
                  <p className="field-hint">No manual overrides or confirmations recorded yet.</p>
                ) : (
                  <div className="table-card">
                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>When</th>
                            <th>By</th>
                            <th>Changes</th>
                            <th>Reason</th>
                          </tr>
                        </thead>
                        <tbody>
                          {auditTrail.map((entry, idx) => {
                            const timestamp = entry.changed_at || entry.created_at;
                            const actor =
                              entry.changed_by ||
                              entry.username ||
                              (entry.user_id ? `User #${entry.user_id}` : 'System');
                            const changes = extractAuditChanges(entry);
                            return (
                              <tr key={entry.id ?? idx}>
                                <td>{formatTimestamp(timestamp)}</td>
                                <td>{actor}</td>
                                <td>
                                  {changes.length > 0 ? (
                                    <div>
                                      {changes.map((c) => (
                                        <div key={c.field}>
                                          <span className="mono-value">{c.field}</span>:{' '}
                                          {c.oldValue} &rarr; {c.newValue}
                                        </div>
                                      ))}
                                    </div>
                                  ) : (
                                    <span className="badge">{entry.action || 'updated'}</span>
                                  )}
                                </td>
                                <td>{entry.reason || '—'}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </section>
            </>
          ) : null}
        </div>
      </aside>
    </div>
  );
}
