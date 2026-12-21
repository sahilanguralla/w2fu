import React, { useMemo, useState } from 'react';
import type {
  AmountScope,
  OwnerRole,
  TaxWaterfallResponse,
  WaterfallLineItem,
  WaterfallStage,
} from '../../../shared/types';
import { confirmLineItem, getErrorMessage } from '../api';
import { formatCurrency, getConfidenceBadge, getReconciliationBadge } from '../formatters';

const OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const SCOPE_LABELS: Record<string, string> = {
  ytd: 'YTD',
  period: 'Period',
  informational: 'Informational',
};

function formatOwner(owner: OwnerRole | string | null | undefined): string {
  if (!owner) {
    return 'Joint';
  }
  return OWNER_LABELS[owner] || owner;
}

function formatScope(scope: AmountScope | string | null | undefined): string {
  if (!scope) {
    return '';
  }
  return SCOPE_LABELS[scope] || scope;
}

function getJurisdictionPills(item: WaterfallLineItem): string[] {
  const pills: string[] = [];
  if (item.taxable_fed) {
    pills.push('Fed');
  }
  if (item.taxable_ca) {
    pills.push('CA');
  }
  if (item.taxable_ny) {
    pills.push('NY');
  }
  if (item.taxable_fica) {
    pills.push('FICA');
  }
  return pills;
}

export type WaterfallFilterMode = 'all' | 'needs_review';

export interface WaterfallSectionProps {
  waterfall: TaxWaterfallResponse | null;
  loading: boolean;
  filterMode?: WaterfallFilterMode;
  onFilterModeChange?: (mode: WaterfallFilterMode) => void;
  onInspectItem?: (itemId: number) => void;
  onOpenDocument?: (docId: string, pageNumber: number | null) => void;
  onItemConfirmed?: () => void | Promise<void>;
}

export default function WaterfallSection({
  waterfall,
  loading,
  filterMode,
  onFilterModeChange,
  onInspectItem,
  onOpenDocument,
  onItemConfirmed,
}: WaterfallSectionProps) {
  const [stageOverrides, setStageOverrides] = useState<Record<string, boolean>>({});
  const [internalFilter, setInternalFilter] = useState<WaterfallFilterMode>('all');
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [confirmError, setConfirmError] = useState('');

  const activeFilter: WaterfallFilterMode = filterMode ?? internalFilter;
  function updateFilter(next: WaterfallFilterMode) {
    setInternalFilter(next);
    onFilterModeChange?.(next);
  }

  const stages = useMemo(
    () => (Array.isArray(waterfall?.stages) ? waterfall.stages : []),
    [waterfall],
  );

  const totalItemsCount = useMemo(
    () => stages.reduce((sum, st) => sum + (Array.isArray(st.items) ? st.items.length : 0), 0),
    [stages],
  );

  const totalNeedsReviewCount = useMemo(
    () =>
      stages.reduce(
        (sum, st) =>
          sum +
          (Array.isArray(st.items)
            ? st.items.filter((it) => it?.confidence_status === 'needs_confirmation').length
            : 0),
        0,
      ),
    [stages],
  );

  const visibleStages = useMemo(() => {
    if (activeFilter !== 'needs_review') {
      return stages;
    }
    return stages
      .map((st) => ({
        ...st,
        items: (Array.isArray(st.items) ? st.items : []).filter(
          (it) => it?.confidence_status === 'needs_confirmation',
        ),
      }))
      .filter((st) => st.items.length > 0);
  }, [stages, activeFilter]);

  const maxStageTotalCents = useMemo(() => {
    let maxVal = 1;
    for (const st of visibleStages) {
      const absVal = Math.abs(Number(st?.active_total_cents || 0));
      if (absVal > maxVal) {
        maxVal = absVal;
      }
    }
    return maxVal;
  }, [visibleStages]);

  function isStageExpanded(stage: WaterfallStage): boolean {
    if (activeFilter === 'needs_review') {
      return true;
    }
    if (Object.prototype.hasOwnProperty.call(stageOverrides, stage.stage_key)) {
      return Boolean(stageOverrides[stage.stage_key]);
    }
    const items = Array.isArray(stage.items) ? stage.items : [];
    return items.some((it) => it?.confidence_status === 'needs_confirmation');
  }

  function toggleStage(stage: WaterfallStage) {
    const currentlyExpanded = isStageExpanded(stage);
    setStageOverrides((prev) => ({
      ...prev,
      [stage.stage_key]: !currentlyExpanded,
    }));
  }

  function setAllExpanded(expanded: boolean) {
    const next: Record<string, boolean> = {};
    for (const st of stages) {
      next[st.stage_key] = expanded;
    }
    setStageOverrides(next);
  }

  async function handleInlineConfirm(itemId: number) {
    setConfirmingId(itemId);
    setConfirmError('');
    try {
      await confirmLineItem(itemId);
      await onItemConfirmed?.();
    } catch (err: unknown) {
      setConfirmError(getErrorMessage(err, 'Failed to confirm line item.'));
    } finally {
      setConfirmingId(null);
    }
  }

  return (
    <section className="panel waterfall-section" aria-label="Income and tax waterfall">
      <div className="section-header-row waterfall-section-header">
        <div>
          <span className="section-kicker">Reconciliation Waterfall</span>
          <h2 className="section-title">Line-Item Derivation &amp; Provenance</h2>
        </div>

        <div className="toolbar-group">
          {loading ? <span className="badge">Refreshing...</span> : null}
          {stages.length > 0 ? (
            <>
              <div className="segmented" role="group" aria-label="Waterfall item filter">
                <button
                  type="button"
                  data-testid="wf-filter-all"
                  className={`segmented-btn ${activeFilter === 'all' ? 'segmented-btn-active' : ''}`}
                  onClick={() => updateFilter('all')}
                >
                  All Items ({totalItemsCount})
                </button>
                <button
                  type="button"
                  data-testid="wf-filter-needs-review"
                  className={`segmented-btn ${
                    activeFilter === 'needs_review' ? 'segmented-btn-active' : ''
                  }`}
                  onClick={() => updateFilter('needs_review')}
                >
                  Needs Review ({totalNeedsReviewCount})
                </button>
              </div>
              {activeFilter === 'all' ? (
                <>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={() => setAllExpanded(true)}
                  >
                    Expand All
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => setAllExpanded(false)}
                  >
                    Collapse All
                  </button>
                </>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      {confirmError ? (
        <div className="alert alert-error" role="alert">
          <span>{confirmError}</span>
          <button
            type="button"
            className="alert-close"
            onClick={() => setConfirmError('')}
            aria-label="Dismiss error"
          >
            ×
          </button>
        </div>
      ) : null}

      {loading && stages.length === 0 ? (
        <div className="empty-state">
          <p className="empty-state-title">Loading waterfall stages...</p>
        </div>
      ) : stages.length === 0 ? (
        <div className="empty-state">
          <p className="empty-state-title">No parsed line items for this tax year</p>
          <p>Parse synced or uploaded statements to populate the reconciliation waterfall.</p>
        </div>
      ) : visibleStages.length === 0 ? (
        <div className="empty-state">
          <p className="empty-state-title">All line items confirmed</p>
          <p>No items currently require confirmation for this tax year.</p>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => updateFilter('all')}
          >
            Show All Items ({totalItemsCount})
          </button>
        </div>
      ) : (
        <div className="waterfall-stages">
          {visibleStages.map((stage) => {
            const items = Array.isArray(stage.items) ? stage.items : [];
            const expanded = isStageExpanded(stage);
            const activeCents = Math.abs(Number(stage.active_total_cents || 0));
            const pctValue = Math.min(
              100,
              Math.max(
                activeCents > 0 ? 4 : 0,
                Math.round((activeCents / maxStageTotalCents) * 100),
              ),
            );
            const needsReviewCount = items.filter(
              (it) => it?.confidence_status === 'needs_confirmation',
            ).length;

            return (
              <div key={stage.stage_key} className="table-card waterfall-stage">
                <button
                  type="button"
                  className="waterfall-stage-toggle"
                  aria-expanded={expanded}
                  onClick={() => toggleStage(stage)}
                >
                  <span className="waterfall-stage-title-group">
                    <span className="waterfall-chevron" aria-hidden="true">
                      {expanded ? '▾' : '▸'}
                    </span>
                    <span className="waterfall-stage-title">{stage.title}</span>
                    <span className="badge">
                      {items.length} item{items.length === 1 ? '' : 's'}
                    </span>
                    {needsReviewCount > 0 ? (
                      <span className="badge badge-scanned">{needsReviewCount} needs review</span>
                    ) : null}
                  </span>
                  <span className="waterfall-stage-total-group">
                    <progress
                      className="wf-progress"
                      value={pctValue}
                      max={100}
                      aria-hidden="true"
                    />
                    <span className="waterfall-stage-total mono-value">
                      Active: {formatCurrency(stage.active_total_cents)}
                    </span>
                  </span>
                </button>

                {expanded ? (
                  items.length === 0 ? (
                    <div className="waterfall-stage-empty">
                      No line items categorized under this stage.
                    </div>
                  ) : (
                    <div className="table-scroll">
                      <table className="data-table waterfall-table">
                        <thead>
                          <tr>
                            <th>Line Item</th>
                            <th>Owner &amp; Taxability</th>
                            <th className="text-right">Amount</th>
                            <th>Source</th>
                          </tr>
                        </thead>
                        <tbody>
                          {items.map((item) => {
                            const isActive = item.reconciliation_status === 'active';
                            const needsConfirm = item.confidence_status === 'needs_confirmation';
                            const confBadge = getConfidenceBadge(item.confidence_status);
                            const reconBadge = getReconciliationBadge(item.reconciliation_status);
                            const jurPills = getJurisdictionPills(item);
                            const scopeLabel = formatScope(item.amount_scope);
                            const inspectLabel = item.page_number
                              ? `Source p.${item.page_number} ↗`
                              : 'Source ↗';

                            return (
                              <tr
                                key={item.id}
                                className={
                                  isActive ? 'waterfall-row' : 'waterfall-row waterfall-row-dimmed'
                                }
                              >
                                <td>
                                  <div className="waterfall-item-label">
                                    {item.label || item.category}
                                  </div>
                                  <div className="waterfall-item-category mono-value">
                                    {item.category}
                                  </div>
                                  {item.reconciliation_note ? (
                                    <div className="waterfall-item-note">
                                      {item.reconciliation_note}
                                    </div>
                                  ) : null}
                                  {item.explanation ? (
                                    <div className="waterfall-item-explanation">
                                      {item.explanation}
                                    </div>
                                  ) : null}
                                </td>
                                <td>
                                  <div className="doc-item-badges">
                                    <span className="badge badge-year">
                                      {formatOwner(item.owner)}
                                    </span>
                                    {scopeLabel ? (
                                      <span className="badge">{scopeLabel}</span>
                                    ) : null}
                                    {jurPills.length > 0 ? (
                                      jurPills.map((jur) => (
                                        <span key={jur} className="badge">
                                          {jur}
                                        </span>
                                      ))
                                    ) : (
                                      <span className="badge badge-muted">Excluded</span>
                                    )}
                                    <span className={confBadge.className}>{confBadge.label}</span>
                                    {!isActive ? (
                                      <span className={reconBadge.className}>
                                        {reconBadge.label}
                                      </span>
                                    ) : null}
                                  </div>
                                </td>
                                <td className="mono-value waterfall-amount-cell">
                                  {formatCurrency(item.amount_cents)}
                                </td>
                                <td>
                                  <div className="waterfall-actions">
                                    {needsConfirm ? (
                                      <button
                                        type="button"
                                        data-testid={`inline-confirm-${item.id}`}
                                        className="btn btn-primary btn-xs"
                                        disabled={confirmingId === item.id}
                                        onClick={() => handleInlineConfirm(item.id)}
                                      >
                                        {confirmingId === item.id ? 'Confirming...' : 'Confirm'}
                                      </button>
                                    ) : null}
                                    <button
                                      type="button"
                                      className="source-chip"
                                      onClick={() => onInspectItem && onInspectItem(item.id)}
                                    >
                                      {inspectLabel}
                                    </button>
                                    {item.document_id ? (
                                      <button
                                        type="button"
                                        className="btn btn-ghost btn-xs"
                                        onClick={() =>
                                          onOpenDocument &&
                                          onOpenDocument(item.document_id, item.page_number)
                                        }
                                        title={item.document_filename || 'Open PDF'}
                                      >
                                        PDF p.{item.page_number || 1}
                                      </button>
                                    ) : null}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
