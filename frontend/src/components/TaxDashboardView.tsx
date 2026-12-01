import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AnnualTaxesResult,
  QuarterlyModePlan,
  QuarterlyPlanResult,
  TaxSummaryResponse,
  TaxWaterfallResponse,
} from '../../../shared/types';
import {
  addEstimatedPayment,
  deleteEstimatedPayment,
  getErrorMessage,
  getTaxSummary,
  getTaxWaterfall,
} from '../api';
import {
  buildTaxEngineYearOptions,
  formatCurrency,
  formatDollarsInput,
  formatPercent,
  parseDollarsToCents,
} from '../formatters';
import WaterfallSection from './WaterfallSection';

interface JurisdictionMeta {
  key: string;
  stateCode: string | null;
  label: string;
  defaultWeights: string;
}

function legacyKeyForState(code: string): string {
  if (code === 'CA') {
    return 'california';
  }
  if (code === 'NY') {
    return 'new_york';
  }
  return code;
}

function buildJurisdictionMetaList(
  annual: AnnualTaxesResult | null,
  quarterly: QuarterlyPlanResult | null,
): JurisdictionMeta[] {
  const list: JurisdictionMeta[] = [
    { key: 'federal', stateCode: null, label: 'Federal', defaultWeights: '25/25/25/25' },
  ];
  const statesMap = annual?.states || {};
  const qJurs = quarterly?.jurisdictions || {};
  const rawActive = Array.isArray(quarterly?.active_states)
    ? quarterly.active_states
    : Array.isArray(annual?.active_states)
      ? annual.active_states
      : [...(annual?.california ? ['CA'] : []), ...(annual?.new_york ? ['NY'] : [])];

  for (const stCode of rawActive) {
    const key = legacyKeyForState(stCode);
    const stObj = statesMap[stCode] || qJurs[key];
    const label =
      stCode === 'CA' ? 'California' : stCode === 'NY' ? 'New York' : stObj?.state_name || stCode;
    const defaultWeights = stCode === 'CA' ? '30/40/0/30' : '25/25/25/25';
    list.push({ key, stateCode: stCode, label, defaultWeights });
  }
  return list;
}

const QUARTER_STATUS_BADGES: Record<string, { label: string; className: string }> = {
  covered: { label: 'Covered', className: 'badge badge-extracted' },
  upcoming: { label: 'Upcoming', className: 'badge badge-scanned' },
  past_due_shortfall: { label: 'Past Due Shortfall', className: 'badge badge-error' },
};

const WARNING_SEVERITY_CLASSES: Record<string, string> = {
  error: 'alert alert-error',
  warning: 'alert alert-warning',
  info: 'alert alert-info',
};

const RULE_LABELS: Record<string, string> = {
  '110pct_prior': '110% Prior Year',
  '100pct_prior': '100% Prior Year',
  '90pct_current': '90% Current Year',
  ca_1m_90pct_current: '90% Current Year (CA $1M+ Rule)',
  '100pct_current': '100% Current Year Projected',
};

function normalizeTaxYear(taxYear: number | string | null | undefined): number {
  if (typeof taxYear === 'number' && Number.isInteger(taxYear)) {
    return taxYear;
  }
  const parsed = Number.parseInt(String(taxYear ?? ''), 10);
  if (Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2099) {
    return parsed;
  }
  return new Date().getFullYear();
}

function formatWeightsLabel(weights: string[] | undefined, fallback: string): string {
  if (!Array.isArray(weights) || weights.length !== 4) {
    return fallback;
  }
  return weights
    .map((w) => {
      const pct = Number(w) * 100;
      return Number.isNaN(pct) ? '0' : String(Math.round(pct));
    })
    .join('/');
}

function formatRuleLabel(ruleUsed: string | null | undefined): string {
  if (!ruleUsed) {
    return '—';
  }
  return RULE_LABELS[ruleUsed] || ruleUsed;
}

function getQuarterBadge(status: string | null | undefined): { label: string; className: string } {
  if (status && QUARTER_STATUS_BADGES[status]) {
    return QUARTER_STATUS_BADGES[status];
  }
  return { label: status || 'Unknown', className: 'badge' };
}

interface SummaryMetricRowData {
  label: string;
  value: string;
  emphasize?: boolean;
}

function SummaryMetricRow({
  label,
  value,
  emphasize = false,
  detail = false,
}: SummaryMetricRowData & { detail?: boolean }) {
  const cls = emphasize
    ? 'summary-row summary-row-emphasis'
    : detail
      ? 'summary-row summary-row-detail'
      : 'summary-row';
  return (
    <div className={cls}>
      <span className="summary-row-label">{label}</span>
      <span className="summary-row-value mono-value">{value}</span>
    </div>
  );
}

interface ExpandableSummaryCardProps {
  title: string;
  badgeText?: string;
  headlineRows: SummaryMetricRowData[];
  detailRows: SummaryMetricRowData[];
  expanded: boolean;
  onToggle: () => void;
}

function ExpandableSummaryCard({
  title,
  badgeText,
  headlineRows,
  detailRows,
  expanded,
  onToggle,
}: ExpandableSummaryCardProps) {
  return (
    <article className="panel summary-card">
      <div className="summary-card-header">
        <h3 className="section-title">{title}</h3>
        {badgeText ? <span className="badge badge-year">{badgeText}</span> : null}
      </div>
      <div className="summary-rows">
        {headlineRows.map((row) => (
          <SummaryMetricRow
            key={row.label}
            label={row.label}
            value={row.value}
            emphasize={Boolean(row.emphasize)}
          />
        ))}
        {expanded
          ? detailRows.map((row) => (
              <SummaryMetricRow
                key={row.label}
                label={row.label}
                value={row.value}
                emphasize={Boolean(row.emphasize)}
                detail
              />
            ))
          : null}
      </div>
      {detailRows.length > 0 ? (
        <div>
          <button type="button" className="btn btn-ghost btn-xs" onClick={onToggle}>
            {expanded
              ? 'Hide full calculation ▴'
              : `Show full calculation (+${detailRows.length} lines) ▾`}
          </button>
        </div>
      ) : null}
    </article>
  );
}

function ModePlanBlock({ title, plan }: { title: string; plan: QuarterlyModePlan | undefined }) {
  if (!plan) {
    return null;
  }
  const quarters = Array.isArray(plan.quarters) ? plan.quarters : [];

  return (
    <div className="quarterly-mode-card">
      <div className="quarterly-mode-header">
        <h4 className="section-title">{title}</h4>
        <span className="badge badge-info">{formatRuleLabel(plan.rule_used)}</span>
      </div>

      <div className="meta-grid quarterly-mode-metrics">
        <div className="meta-card">
          <div className="meta-card-label">Annual Target</div>
          <div className="meta-card-value mono-value">
            {formatCurrency(plan.annual_target_cents)}
          </div>
        </div>
        <div className="meta-card">
          <div className="meta-card-label">Cumulative Catch-Up</div>
          <div className="meta-card-value mono-value">
            {formatCurrency(plan.cumulative_catchup_cents)}
          </div>
        </div>
        <div className="meta-card">
          <div className="meta-card-label">Even Remaining Split</div>
          <div className="meta-card-value mono-value">
            {formatCurrency(plan.even_remaining_split_cents)}
          </div>
        </div>
      </div>

      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th>Quarter</th>
              <th>Weight</th>
              <th className="text-right">Req. Cum</th>
              <th className="text-right">Credited Cum</th>
              <th className="text-right">Shortfall</th>
              <th className="text-right">Catch-Up</th>
              <th className="text-right">Even Split</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {quarters.map((q) => {
              const badge = getQuarterBadge(q.status);
              return (
                <tr key={q.quarter}>
                  <td>
                    <div>Q{q.quarter}</div>
                    <div className="field-hint mono-value">{q.due_date}</div>
                  </td>
                  <td className="mono-value">
                    {formatPercent(q.weight, { digits: 0, isFraction: true })}
                  </td>
                  <td className="text-right mono-value">
                    {formatCurrency(q.required_cumulative_cents)}
                  </td>
                  <td className="text-right mono-value">
                    {formatCurrency(q.credited_cumulative_cents)}
                  </td>
                  <td className="text-right mono-value">
                    {formatCurrency(q.cumulative_shortfall_cents)}
                  </td>
                  <td className="text-right mono-value">
                    {formatCurrency(q.cumulative_catchup_cents)}
                  </td>
                  <td className="text-right mono-value">
                    {formatCurrency(q.even_remaining_split_cents)}
                  </td>
                  <td>
                    <span className={badge.className}>{badge.label}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

type QuarterlyViewMode = 'safe_harbor' | 'projected_actual' | 'side_by_side';

export interface TaxDashboardViewProps {
  taxYear: number;
  onTaxYearChange?: (year: number) => void;
  onInspectItem?: (itemId: number) => void;
  onOpenDocument?: (docId: string, pageNumber: number | null) => void;
  onOpenAutoFiling?: () => void;
  refreshToken: number;
}

export default function TaxDashboardView({
  taxYear,
  onTaxYearChange,
  onInspectItem,
  onOpenDocument,
  onOpenAutoFiling,
  refreshToken,
}: TaxDashboardViewProps) {
  const effectiveYear = normalizeTaxYear(taxYear);
  const yearOptions = buildTaxEngineYearOptions(effectiveYear);

  const [priceInput, setPriceInput] = useState('');
  const [appliedPriceCents, setAppliedPriceCents] = useState<number | null>(null);
  const [rsuFedRate, setRsuFedRate] = useState('0.22');
  const [includeProjectedRsus, setIncludeProjectedRsus] = useState(true);
  const [scheduleAi, setScheduleAi] = useState(false);

  const [quarterlyViewMode, setQuarterlyViewMode] = useState<QuarterlyViewMode>('safe_harbor');
  const [activeQuarterlyJur, setActiveQuarterlyJur] = useState('federal');
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});

  const [summary, setSummary] = useState<TaxSummaryResponse | null>(null);
  const [waterfall, setWaterfall] = useState<TaxWaterfallResponse | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [loadingWaterfall, setLoadingWaterfall] = useState(false);
  const [error, setError] = useState('');

  // Inline Add Estimated Payment form state
  const [pmtJurisdiction, setPmtJurisdiction] = useState('federal');
  const [pmtDate, setPmtDate] = useState(`${effectiveYear}-04-15`);
  const [pmtQuarter, setPmtQuarter] = useState('');
  const [pmtAmountInput, setPmtAmountInput] = useState('');
  const [pmtNotes, setPmtNotes] = useState('');
  const [pmtError, setPmtError] = useState('');
  const [submittingPmt, setSubmittingPmt] = useState(false);

  // Two-step inline delete confirmation state
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const summaryReqIdRef = useRef(0);
  const waterfallReqIdRef = useRef(0);

  useEffect(() => {
    setPmtDate(`${effectiveYear}-04-15`);
    setConfirmDeleteId(null);
  }, [effectiveYear]);

  const loadSummary = useCallback(async () => {
    const reqId = ++summaryReqIdRef.current;
    setLoadingSummary(true);
    setError('');
    try {
      const data = await getTaxSummary(effectiveYear, {
        scenario_price_cents: appliedPriceCents,
        schedule_ai: scheduleAi,
        rsu_fed_rate: rsuFedRate,
        include_projected_rsus: includeProjectedRsus,
      });
      if (reqId === summaryReqIdRef.current) {
        setSummary(data);
      }
    } catch (err: unknown) {
      if (reqId === summaryReqIdRef.current) {
        setError(getErrorMessage(err, 'Failed to load tax summary.'));
      }
    } finally {
      if (reqId === summaryReqIdRef.current) {
        setLoadingSummary(false);
      }
    }
  }, [effectiveYear, appliedPriceCents, scheduleAi, rsuFedRate, includeProjectedRsus]);

  const loadWaterfall = useCallback(async () => {
    const reqId = ++waterfallReqIdRef.current;
    setLoadingWaterfall(true);
    try {
      const data = await getTaxWaterfall(effectiveYear);
      if (reqId === waterfallReqIdRef.current) {
        setWaterfall(data);
      }
    } catch (err: unknown) {
      if (reqId === waterfallReqIdRef.current) {
        setError(
          (prev) => prev || getErrorMessage(err, 'Failed to load reconciliation waterfall.'),
        );
      }
    } finally {
      if (reqId === waterfallReqIdRef.current) {
        setLoadingWaterfall(false);
      }
    }
  }, [effectiveYear]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary, refreshToken]);

  useEffect(() => {
    loadWaterfall();
  }, [loadWaterfall, refreshToken]);

  function commitPriceInput(rawValue: string) {
    const trimmed = String(rawValue ?? '').trim();
    if (!trimmed) {
      setAppliedPriceCents(null);
      return;
    }
    const cents = parseDollarsToCents(trimmed);
    setAppliedPriceCents(cents);
    setPriceInput(formatDollarsInput(cents));
  }

  function handlePriceSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    commitPriceInput(priceInput);
  }

  function handleResetPrice() {
    setPriceInput('');
    setAppliedPriceCents(null);
  }

  function handleRefreshAll() {
    loadSummary();
    loadWaterfall();
  }

  async function handleAddPayment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPmtError('');
    const trimmedDate = pmtDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
      setPmtError('Enter a valid payment date (YYYY-MM-DD).');
      return;
    }
    const trimmedAmount = pmtAmountInput.trim();
    const amountCents = parseDollarsToCents(trimmedAmount);
    if (!trimmedAmount || amountCents <= 0) {
      setPmtError('Enter a payment amount greater than $0.00.');
      return;
    }

    const payload = {
      tax_year: effectiveYear,
      jurisdiction: pmtJurisdiction,
      payment_date: trimmedDate,
      amount_cents: amountCents,
      quarter: pmtQuarter ? Number.parseInt(pmtQuarter, 10) : null,
      notes: pmtNotes.trim() || null,
    };

    setSubmittingPmt(true);
    try {
      await addEstimatedPayment(payload);
      setPmtAmountInput('');
      setPmtNotes('');
      setPmtQuarter('');
      await loadSummary();
    } catch (err: unknown) {
      setPmtError(getErrorMessage(err, 'Failed to add estimated payment.'));
    } finally {
      setSubmittingPmt(false);
    }
  }

  async function handleDeletePayment(paymentId: number) {
    setDeletingId(paymentId);
    setPmtError('');
    try {
      await deleteEstimatedPayment(paymentId);
      setConfirmDeleteId(null);
      await loadSummary();
    } catch (err: unknown) {
      setPmtError(getErrorMessage(err, 'Failed to delete estimated payment.'));
    } finally {
      setDeletingId(null);
    }
  }

  const annual = summary?.annual || null;
  const combined = annual?.combined;
  const federal = annual?.federal;
  const california = annual?.california || null;
  const newYork = annual?.new_york || null;
  const statesMap = annual?.states || {};
  const activeStatesList = Array.isArray(annual?.active_states)
    ? annual.active_states
    : [...(california ? ['CA'] : []), ...(newYork ? ['NY'] : [])];
  const hasCA = activeStatesList.includes('CA') && Boolean(california);
  const payroll = annual?.payroll;
  const quarterly = summary?.quarterly || null;
  const stateSummary = summary?.state_summary || null;
  const jurisdictionMetaList = useMemo(
    () => buildJurisdictionMetaList(annual, quarterly),
    [annual, quarterly],
  );
  const combinedHintParts = [
    'Federal',
    ...activeStatesList.map((st) => statesMap[st]?.state_name || st),
  ];
  const warnings = Array.isArray(summary?.reconciliation_warnings)
    ? summary.reconciliation_warnings
    : [];
  const estimatedPayments = Array.isArray(summary?.estimated_payments)
    ? summary.estimated_payments
    : [];

  useEffect(() => {
    if (
      activeQuarterlyJur !== 'all' &&
      !jurisdictionMetaList.some((j) => j.key === activeQuarterlyJur)
    ) {
      setActiveQuarterlyJur('all');
    }
    if (
      !jurisdictionMetaList.some(
        (j) => j.key === pmtJurisdiction || j.stateCode === pmtJurisdiction,
      )
    ) {
      setPmtJurisdiction('federal');
    }
  }, [activeQuarterlyJur, pmtJurisdiction, jurisdictionMetaList]);

  function toggleSummaryCard(key: string) {
    setExpandedCards((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  return (
    <div className="dashboard-view">
      {/* Control Toolbar */}
      <section className="panel dashboard-toolbar" aria-label="Tax calculation controls">
        <div className="toolbar-group">
          <div className="field-group toolbar-field">
            <label className="field-label" htmlFor="dashboard-tax-year">
              Tax Year
            </label>
            <select
              id="dashboard-tax-year"
              className="select-input tax-year-select"
              value={effectiveYear}
              onChange={(e) => onTaxYearChange && onTaxYearChange(Number(e.target.value))}
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </div>

          <form className="toolbar-group" onSubmit={handlePriceSubmit}>
            <div className="field-group toolbar-field">
              <label className="field-label" htmlFor="rsu-price-override">
                RSU Stock Price ($)
              </label>
              <div className="toolbar-group">
                <input
                  id="rsu-price-override"
                  type="text"
                  inputMode="decimal"
                  className="text-input toolbar-price-input"
                  placeholder="Default"
                  value={priceInput}
                  onChange={(e) => setPriceInput(e.target.value)}
                  onBlur={() => commitPriceInput(priceInput)}
                />
                <button type="submit" className="btn btn-secondary btn-sm">
                  Apply
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={handleResetPrice}
                  disabled={!priceInput && appliedPriceCents === null}
                >
                  Reset
                </button>
              </div>
            </div>
          </form>

          <div className="field-group toolbar-field">
            <label className="field-label" htmlFor="rsu-fed-supp-rate">
              RSU Fed Supp Rate
            </label>
            <select
              id="rsu-fed-supp-rate"
              className="select-input"
              value={rsuFedRate}
              onChange={(e) => setRsuFedRate(e.target.value)}
            >
              <option value="0.22">22%</option>
              <option value="0.37">37%</option>
            </select>
          </div>
        </div>

        <div className="toolbar-group">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={includeProjectedRsus}
              onChange={(e) => setIncludeProjectedRsus(e.target.checked)}
            />
            <span>Include Scheduled RSU Vests</span>
          </label>

          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={scheduleAi}
              onChange={(e) => setScheduleAi(e.target.checked)}
            />
            <span>Schedule AI (IRS 2210 / FTB 5805)</span>
          </label>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleRefreshAll}
            disabled={loadingSummary || loadingWaterfall}
          >
            {loadingSummary || loadingWaterfall ? 'Refreshing...' : 'Refresh'}
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onOpenAutoFiling && onOpenAutoFiling()}
          >
            Preview Auto-Filing
          </button>
        </div>
      </section>

      {error ? (
        <div className="alert alert-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="alert-close"
            onClick={() => setError('')}
            aria-label="Dismiss error"
          >
            ×
          </button>
        </div>
      ) : null}

      {/* Combined & Per-Jurisdiction Tax Summary Cards */}
      {loadingSummary && !annual ? (
        <section className="panel inspector-pane">
          <div className="empty-state">
            <p className="empty-state-title">Calculating {effectiveYear} tax projection...</p>
          </div>
        </section>
      ) : annual ? (
        <section className="dashboard-section" aria-label="Annual tax summary">
          <div className="hero-kpi-grid">
            <div className="hero-kpi">
              <div className="section-kicker">Combined {effectiveYear} Income Tax</div>
              <div className="hero-kpi-val mono-value">
                {formatCurrency(combined?.total_income_tax_cents)}
              </div>
              <div className="field-hint">{combinedHintParts.join(' + ')}</div>
            </div>
            <div className="hero-kpi">
              <div className="section-kicker">Combined Withheld + Excess OASDI</div>
              <div className="hero-kpi-val mono-value">
                {formatCurrency(combined?.total_withheld_cents)}
              </div>
              <div className="field-hint">Includes paycheck, RSU, and OASDI credits</div>
            </div>
            <div className="hero-kpi hero-kpi-accent">
              <div className="section-kicker">Combined Balance Due / (Refund)</div>
              <div className="hero-kpi-val mono-value">
                {formatCurrency(combined?.total_balance_due_cents, { showSign: true })}
              </div>
              <div className="field-hint">Net remaining after withholding &amp; credits</div>
            </div>
          </div>

          {warnings.length > 0 ? (
            <section className="dashboard-alerts" aria-label="Tax reconciliation alerts">
              {warnings.map((w, idx) => {
                const sevClass = WARNING_SEVERITY_CLASSES[w.severity] || 'alert alert-info';
                return (
                  <div key={`${w.code || 'warn'}-${idx}`} className={sevClass} role="status">
                    <div>
                      <strong>{w.title}</strong>
                      <div>{w.message}</div>
                    </div>
                  </div>
                );
              })}
            </section>
          ) : null}

          {stateSummary ? (
            <div className="state-status-strip">
              <span className="badge badge-info">
                State Mode: {stateSummary.mode === 'custom' ? 'Custom' : 'Auto-Detect'}
              </span>
              {activeStatesList.length > 0 ? (
                activeStatesList.map((stCode) => {
                  const stObj = statesMap[stCode];
                  const roleTag = stObj?.role === 'resident' ? 'Resident' : 'Non-Resident';
                  const noteTag = !stObj?.has_income_tax
                    ? 'No Income Tax'
                    : stObj?.needs_configuration
                      ? 'Configure Rate in Settings'
                      : roleTag;
                  return (
                    <span
                      key={stCode}
                      className={`badge ${stObj?.needs_configuration ? 'badge-warning' : 'badge-extracted'}`}
                    >
                      {stCode}: {noteTag}
                    </span>
                  );
                })
              ) : (
                <span className="badge badge-muted">
                  No state detected yet — upload W-2/payslip or set state in Settings
                </span>
              )}
            </div>
          ) : null}

          <div className="summary-cards-grid">
            <ExpandableSummaryCard
              title="Federal (Form 1040)"
              badgeText={`Due: ${formatCurrency(federal?.balance_due_cents, { showSign: true })}`}
              expanded={Boolean(expandedCards.federal)}
              onToggle={() => toggleSummaryCard('federal')}
              headlineRows={[
                { label: 'Federal AGI', value: formatCurrency(federal?.agi_cents) },
                {
                  label: 'Total Federal Tax',
                  value: formatCurrency(federal?.total_tax_cents),
                  emphasize: true,
                },
                { label: 'Federal Withheld', value: formatCurrency(federal?.withheld_cents) },
                {
                  label: 'Balance Due / (Refund)',
                  value: formatCurrency(federal?.balance_due_cents, { showSign: true }),
                  emphasize: true,
                },
              ]}
              detailRows={[
                { label: 'Wages', value: formatCurrency(federal?.wages_cents) },
                {
                  label: 'Standard Deduction',
                  value: formatCurrency(federal?.std_deduction_cents),
                },
                { label: 'Taxable Income', value: formatCurrency(federal?.taxable_income_cents) },
                {
                  label: 'Ordinary Income Tax',
                  value: formatCurrency(federal?.ordinary_tax_cents),
                },
                { label: 'LTCG / Qual. Div Tax', value: formatCurrency(federal?.ltcg_tax_cents) },
                {
                  label: 'Additional Medicare Tax',
                  value: formatCurrency(federal?.addl_medicare_tax_cents),
                },
                {
                  label: 'Net Investment Income Tax (NIIT)',
                  value: formatCurrency(federal?.niit_tax_cents),
                },
                {
                  label: 'Foreign Tax Credit Applied',
                  value: formatCurrency(federal?.foreign_tax_credit_applied_cents),
                },
                {
                  label: 'Excess OASDI Credit',
                  value: formatCurrency(federal?.excess_oasdi_credit_cents),
                },
              ]}
            />

            {activeStatesList.map((stCode) => {
              if (stCode === 'CA' && california) {
                return (
                  <ExpandableSummaryCard
                    key="CA"
                    title="California (FTB Form 540)"
                    badgeText={`Due: ${formatCurrency(california.balance_due_cents, { showSign: true })}`}
                    expanded={Boolean(expandedCards.california)}
                    onToggle={() => toggleSummaryCard('california')}
                    headlineRows={[
                      { label: 'CA AGI', value: formatCurrency(california.agi_cents) },
                      {
                        label: 'Total CA Income Tax',
                        value: formatCurrency(california.total_tax_cents),
                        emphasize: true,
                      },
                      { label: 'CA Withheld', value: formatCurrency(california.withheld_cents) },
                      {
                        label: 'Balance Due / (Refund)',
                        value: formatCurrency(california.balance_due_cents, { showSign: true }),
                        emphasize: true,
                      },
                    ]}
                    detailRows={[
                      {
                        label: 'HSA Add-Back (Non-Conformity)',
                        value: formatCurrency(california.hsa_addback_cents),
                      },
                      {
                        label: 'CA Commuter Add-Back',
                        value: formatCurrency(california.ca_commuter_addback_cents),
                      },
                      {
                        label: 'Standard Deduction',
                        value: formatCurrency(california.std_deduction_cents),
                      },
                      {
                        label: 'Taxable Income',
                        value: formatCurrency(california.taxable_income_cents),
                      },
                      {
                        label: 'Schedule Y Tax',
                        value: formatCurrency(california.schedule_y_tax_cents),
                      },
                      {
                        label: 'Personal Exemption Credit',
                        value: formatCurrency(california.personal_exemption_credit_cents),
                      },
                      {
                        label: 'Mental Health Services Tax',
                        value: formatCurrency(california.mental_health_tax_cents),
                      },
                      {
                        label: 'Other State Tax Credit (OSTC)',
                        value: formatCurrency(california.ostc_cents),
                      },
                      { label: 'CASDI Tax', value: formatCurrency(california.casdi_tax_cents) },
                      {
                        label: 'CASDI Withheld',
                        value: formatCurrency(california.casdi_withheld_cents),
                      },
                    ]}
                  />
                );
              }
              if (stCode === 'NY' && newYork) {
                return (
                  <ExpandableSummaryCard
                    key="NY"
                    title="New York (IT-203 Non-Resident)"
                    badgeText={`Due: ${formatCurrency(newYork.balance_due_cents, { showSign: true })}`}
                    expanded={Boolean(expandedCards.new_york)}
                    onToggle={() => toggleSummaryCard('new_york')}
                    headlineRows={[
                      {
                        label: 'NY-Sourced Wages',
                        value: formatCurrency(newYork.ny_sourced_wages_cents),
                      },
                      {
                        label: 'Allocated NY Tax',
                        value: formatCurrency(newYork.total_tax_cents),
                        emphasize: true,
                      },
                      { label: 'NY Withheld', value: formatCurrency(newYork.withheld_cents) },
                      {
                        label: 'Balance Due / (Refund)',
                        value: formatCurrency(newYork.balance_due_cents, { showSign: true }),
                        emphasize: true,
                      },
                    ]}
                    detailRows={[
                      {
                        label: 'NY Income Allocation',
                        value: formatPercent(newYork.ny_income_pct, {
                          digits: 2,
                          isFraction: true,
                        }),
                      },
                      {
                        label: 'NY Base Total Tax',
                        value: formatCurrency(newYork.base_total_tax_cents),
                      },
                    ]}
                  />
                );
              }
              const stData = statesMap[stCode];
              if (!stData || !('sdi_tax_cents' in stData)) {
                return null;
              }
              const roleLabel = stData.role === 'resident' ? 'Resident' : 'Non-Resident';
              const badgeLabel = !stData.has_income_tax
                ? 'No Income Tax ($0)'
                : stData.needs_configuration
                  ? `Est: ${formatCurrency(stData.balance_due_cents, { showSign: true })}`
                  : `Due: ${formatCurrency(stData.balance_due_cents, { showSign: true })}`;
              return (
                <ExpandableSummaryCard
                  key={stCode}
                  title={`${stData.state_name || stCode} (${stCode} · ${roleLabel})`}
                  badgeText={badgeLabel}
                  expanded={Boolean(expandedCards[stCode])}
                  onToggle={() => toggleSummaryCard(stCode)}
                  headlineRows={[
                    { label: `${stCode} AGI / Sourced`, value: formatCurrency(stData.agi_cents) },
                    {
                      label: `Total ${stCode} Tax`,
                      value: formatCurrency(stData.total_tax_cents),
                      emphasize: true,
                    },
                    { label: `${stCode} Withheld`, value: formatCurrency(stData.withheld_cents) },
                    {
                      label: 'Balance Due / (Refund)',
                      value: formatCurrency(stData.balance_due_cents, { showSign: true }),
                      emphasize: true,
                    },
                  ]}
                  detailRows={[
                    {
                      label: 'Standard Deduction',
                      value: formatCurrency(stData.std_deduction_cents),
                    },
                    { label: 'Taxable Income', value: formatCurrency(stData.taxable_income_cents) },
                    {
                      label: 'Effective Rate',
                      value: formatPercent(stData.effective_rate || 0, {
                        digits: 2,
                        isFraction: true,
                      }),
                    },
                    { label: 'SDI / Local Tax', value: formatCurrency(stData.sdi_tax_cents) },
                    {
                      label: 'Engine Mode',
                      value: stData.notes || stData.engine_type || 'Standard',
                    },
                  ]}
                />
              );
            })}

            <ExpandableSummaryCard
              title={
                hasCA
                  ? 'Payroll Taxes (OASDI / Medicare / CASDI)'
                  : 'Payroll Taxes (OASDI / Medicare)'
              }
              badgeText={`Excess OASDI: ${formatCurrency(payroll?.excess_oasdi_withheld_cents)}`}
              expanded={Boolean(expandedCards.payroll)}
              onToggle={() => toggleSummaryCard('payroll')}
              headlineRows={[
                { label: 'Total OASDI Tax', value: formatCurrency(payroll?.total_oasdi_tax_cents) },
                { label: 'OASDI Withheld', value: formatCurrency(payroll?.oasdi_withheld_cents) },
                {
                  label: 'Excess OASDI Withheld',
                  value: formatCurrency(payroll?.excess_oasdi_withheld_cents),
                  emphasize: true,
                },
                {
                  label: 'Total Medicare Tax',
                  value: formatCurrency(payroll?.total_medicare_tax_cents),
                },
              ]}
              detailRows={[
                {
                  label: 'Medicare Withheld',
                  value: formatCurrency(payroll?.medicare_withheld_cents),
                },
                ...(hasCA
                  ? [
                      {
                        label: 'Total CASDI Tax',
                        value: formatCurrency(payroll?.total_casdi_tax_cents),
                      },
                      {
                        label: 'CASDI Withheld',
                        value: formatCurrency(payroll?.casdi_withheld_cents),
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        </section>
      ) : null}

      {/* Quarterly Safe Harbor vs Projected Actual */}
      {quarterly ? (
        <section className="panel inspector-pane" aria-label="Quarterly estimated tax plan">
          <div className="section-header-row">
            <div>
              <span className="section-kicker">Quarterly Estimated Taxes</span>
              <h2 className="section-title">
                Safe Harbor vs. Projected Actual (as of {quarterly.as_of_date})
              </h2>
            </div>

            <div className="segmented" role="group" aria-label="Quarterly comparison view">
              <button
                type="button"
                className={`segmented-btn ${
                  quarterlyViewMode === 'safe_harbor' ? 'segmented-btn-active' : ''
                }`}
                onClick={() => setQuarterlyViewMode('safe_harbor')}
              >
                Safe Harbor
              </button>
              <button
                type="button"
                className={`segmented-btn ${
                  quarterlyViewMode === 'projected_actual' ? 'segmented-btn-active' : ''
                }`}
                onClick={() => setQuarterlyViewMode('projected_actual')}
              >
                Projected Actual
              </button>
              <button
                type="button"
                className={`segmented-btn ${
                  quarterlyViewMode === 'side_by_side' ? 'segmented-btn-active' : ''
                }`}
                onClick={() => setQuarterlyViewMode('side_by_side')}
              >
                Side-by-Side
              </button>
            </div>
          </div>

          <div className="pill-row" role="tablist" aria-label="Quarterly jurisdiction selector">
            {jurisdictionMetaList.map(({ key, label, defaultWeights }) => {
              const jur = quarterly.jurisdictions?.[key];
              if (!jur) {
                return null;
              }
              const weightsLabel = formatWeightsLabel(jur.quarterly_weights, defaultWeights);
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={activeQuarterlyJur === key}
                  className={`filter-pill ${
                    activeQuarterlyJur === key ? 'filter-pill-active' : ''
                  }`}
                  onClick={() => setActiveQuarterlyJur(key)}
                >
                  {label} ({weightsLabel})
                </button>
              );
            })}
            <button
              type="button"
              role="tab"
              aria-selected={activeQuarterlyJur === 'all'}
              className={`filter-pill ${activeQuarterlyJur === 'all' ? 'filter-pill-active' : ''}`}
              onClick={() => setActiveQuarterlyJur('all')}
            >
              All Jurisdictions
            </button>
          </div>

          {quarterly.prior_year_missing ? (
            <div className="alert alert-warning" role="status">
              <span>Prior-year return unconfirmed — Safe Harbor defaults to 90% current year</span>
            </div>
          ) : null}

          {quarterly.ca_high_income_rule_applied ? (
            <div className="alert alert-warning" role="status">
              <span>CA $1M+ AGI rule active — 110% prior-year disabled</span>
            </div>
          ) : null}

          <div className="quarterly-jurisdictions">
            {jurisdictionMetaList
              .filter(({ key }) => activeQuarterlyJur === 'all' || activeQuarterlyJur === key)
              .map(({ key, label, defaultWeights }) => {
                const jur = quarterly.jurisdictions?.[key];
                if (!jur) {
                  return null;
                }
                const weightsLabel = formatWeightsLabel(jur.quarterly_weights, defaultWeights);
                const showSafeHarbor =
                  quarterlyViewMode === 'side_by_side' || quarterlyViewMode === 'safe_harbor';
                const showProjected =
                  quarterlyViewMode === 'side_by_side' || quarterlyViewMode === 'projected_actual';
                const schedAiQuarters = Array.isArray(jur.schedule_ai?.quarters)
                  ? jur.schedule_ai.quarters
                  : [];

                return (
                  <div key={key} className="table-card quarterly-jurisdiction-card">
                    <div className="table-card-header section-header-row">
                      <span>
                        {label} ({weightsLabel})
                      </span>
                      <span className="mono-value">
                        Current Tax: {formatCurrency(jur.current_total_tax_cents)} | Withheld:{' '}
                        {formatCurrency(jur.withheld_cents)} | Direct Paid:{' '}
                        {formatCurrency(jur.direct_payments_total_cents)}
                      </span>
                    </div>

                    <div
                      className={
                        quarterlyViewMode === 'side_by_side'
                          ? 'quarterly-grid quarterly-grid-two-col'
                          : 'quarterly-grid'
                      }
                    >
                      {showSafeHarbor ? (
                        <ModePlanBlock title="Safe Harbor" plan={jur.safe_harbor} />
                      ) : null}
                      {showProjected ? (
                        <ModePlanBlock title="Projected Actual" plan={jur.projected_actual} />
                      ) : null}
                    </div>

                    {quarterly.schedule_ai_enabled && jur.schedule_ai ? (
                      <div className="schedule-ai-block">
                        <div className="section-header-row schedule-ai-header">
                          <h4 className="section-title">
                            Schedule AI Annualized Installment Method
                          </h4>
                          {!jur.schedule_ai.has_dated_events ? (
                            <span className="badge">
                              No dated income events — mirrors Safe Harbor
                            </span>
                          ) : null}
                        </div>
                        <div className="table-scroll">
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th>Quarter</th>
                                <th>Period</th>
                                <th>Factor</th>
                                <th className="text-right">Annualized AGI</th>
                                <th className="text-right">Annualized Tax</th>
                                <th className="text-right">Ann. Cum</th>
                                <th className="text-right">Effective Cum</th>
                                <th className="text-right">Credited Cum</th>
                                <th className="text-right">Shortfall</th>
                              </tr>
                            </thead>
                            <tbody>
                              {schedAiQuarters.map((sq) => (
                                <tr key={sq.quarter}>
                                  <td>Q{sq.quarter}</td>
                                  <td className="mono-value">
                                    {sq.period_start} to {sq.period_end}
                                  </td>
                                  <td className="mono-value">{sq.annualization_factor}x</td>
                                  <td className="text-right mono-value">
                                    {formatCurrency(sq.annualized_agi_cents)}
                                  </td>
                                  <td className="text-right mono-value">
                                    {formatCurrency(sq.annualized_total_tax_cents)}
                                  </td>
                                  <td className="text-right mono-value">
                                    {formatCurrency(sq.annualized_cumulative_cents)}
                                  </td>
                                  <td className="text-right mono-value">
                                    {formatCurrency(sq.effective_cumulative_cents)}
                                  </td>
                                  <td className="text-right mono-value">
                                    {formatCurrency(sq.credited_cumulative_cents)}
                                  </td>
                                  <td className="text-right mono-value">
                                    {formatCurrency(sq.cumulative_shortfall_cents)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
          </div>
        </section>
      ) : null}

      {/* Estimated Direct Payments */}
      <section className="panel inspector-pane" aria-label="Estimated direct tax payments">
        <div className="section-header-row">
          <div>
            <span className="section-kicker">Direct Payments</span>
            <h2 className="section-title">Estimated Tax Payments ({effectiveYear})</h2>
          </div>
        </div>

        <form className="estimated-payment-form" onSubmit={handleAddPayment} noValidate>
          <div className="field-group">
            <label className="field-label" htmlFor="pmt-jurisdiction">
              Jurisdiction
            </label>
            <select
              id="pmt-jurisdiction"
              className="select-input"
              value={pmtJurisdiction}
              onChange={(e) => setPmtJurisdiction(e.target.value)}
              disabled={submittingPmt}
            >
              {jurisdictionMetaList.map(({ key, label }) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="pmt-date">
              Payment Date
            </label>
            <input
              id="pmt-date"
              type="date"
              className="text-input"
              value={pmtDate}
              onChange={(e) => setPmtDate(e.target.value)}
              disabled={submittingPmt}
              required
            />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="pmt-quarter">
              Quarter
            </label>
            <select
              id="pmt-quarter"
              className="select-input"
              value={pmtQuarter}
              onChange={(e) => setPmtQuarter(e.target.value)}
              disabled={submittingPmt}
            >
              <option value="">Auto (from date)</option>
              <option value="1">Q1</option>
              <option value="2">Q2</option>
              <option value="3">Q3</option>
              <option value="4">Q4</option>
            </select>
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="pmt-amount">
              Amount ($)
            </label>
            <input
              id="pmt-amount"
              type="text"
              inputMode="decimal"
              className="text-input"
              placeholder="e.g. 5000.00"
              value={pmtAmountInput}
              onChange={(e) => setPmtAmountInput(e.target.value)}
              disabled={submittingPmt}
              required
            />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="pmt-notes">
              Notes
            </label>
            <input
              id="pmt-notes"
              type="text"
              className="text-input"
              placeholder="Optional memo"
              value={pmtNotes}
              onChange={(e) => setPmtNotes(e.target.value)}
              disabled={submittingPmt}
            />
          </div>

          <div className="field-group estimated-payment-submit">
            <button type="submit" className="btn btn-primary" disabled={submittingPmt}>
              {submittingPmt ? 'Adding...' : 'Add Payment'}
            </button>
          </div>
        </form>

        {pmtError ? (
          <div className="alert alert-error" role="alert">
            <span>{pmtError}</span>
          </div>
        ) : null}

        {estimatedPayments.length === 0 ? (
          <div className="waterfall-stage-empty">
            No direct estimated tax payments recorded for {effectiveYear}.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Jurisdiction</th>
                  <th>Payment Date</th>
                  <th>Quarter</th>
                  <th className="text-right">Amount</th>
                  <th>Notes</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {estimatedPayments.map((pmt) => {
                  const isConfirming = confirmDeleteId === pmt.id;
                  const isDeleting = deletingId === pmt.id;
                  const jurLabel =
                    jurisdictionMetaList.find((j) => j.key === pmt.jurisdiction)?.label ||
                    pmt.jurisdiction;

                  return (
                    <tr key={pmt.id}>
                      <td>{jurLabel}</td>
                      <td className="mono-value">{pmt.payment_date}</td>
                      <td className="mono-value">{pmt.quarter ? `Q${pmt.quarter}` : 'Auto'}</td>
                      <td className="text-right mono-value">{formatCurrency(pmt.amount_cents)}</td>
                      <td>{pmt.notes || '—'}</td>
                      <td>
                        {isConfirming ? (
                          <div className="toolbar-group">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => handleDeletePayment(pmt.id)}
                              disabled={isDeleting}
                            >
                              {isDeleting ? 'Deleting...' : 'Confirm Delete'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => setConfirmDeleteId(null)}
                              disabled={isDeleting}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setConfirmDeleteId(pmt.id)}
                          >
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Waterfall Section */}
      <WaterfallSection
        waterfall={waterfall}
        loading={loadingWaterfall}
        onInspectItem={onInspectItem}
        onOpenDocument={onOpenDocument}
      />
    </div>
  );
}
