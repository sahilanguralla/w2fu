import AddIcon from '@mui/icons-material/Add';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import RefreshIcon from '@mui/icons-material/Refresh';
import TuneIcon from '@mui/icons-material/Tune';
import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Checkbox from '@mui/material/Checkbox';
import Chip, { type ChipProps } from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Collapse from '@mui/material/Collapse';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import InputLabel from '@mui/material/InputLabel';
import LinearProgress from '@mui/material/LinearProgress';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import type {
  AnnualTaxesResult,
  EarnerJurisdictionMetrics,
  EarnerScope,
  QuarterBackfillAllocation,
  QuarterlyModePlan,
  QuarterlyPlanResult,
  TaxSummaryResponse,
  TaxWaterfallResponse,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteEstimatedPayment,
  getErrorMessage,
  getTaxSummary,
  getTaxWaterfall,
  refreshRsuPrices,
} from '../../api/client';
import {
  KpiCard,
  ResponsiveTableBox,
  SectionHeader,
  StatusChip,
} from '../../shared/components/UiPrimitives';
import {
  formatCurrency,
  formatDollarsInput,
  formatPercent,
  parseDollarsToCents,
} from '../../shared/formatters';
import EstimatedPaymentModal from './EstimatedPaymentModal';
import {
  buildAnnualPenaltyOverview,
  computeCoveragePercent,
  countNeedsConfirmationItems,
  countQuarterlyActionItems,
  formatBalanceBadge,
  hasActiveScenarioOverrides,
  resolveEarnerOverpaymentSummary,
} from './overview-helpers';
import WaterfallSection, { type WaterfallFilterMode } from './WaterfallSection';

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

const QUARTER_STATUS_META: Record<string, { label: string; color: ChipProps['color'] }> = {
  covered: { label: 'Covered', color: 'success' },
  backfilled: { label: 'Backfilled', color: 'info' },
  upcoming: { label: 'Upcoming', color: 'warning' },
  past_due_shortfall: { label: 'Past Due Shortfall', color: 'error' },
};

function formatBackfillNote(row: {
  status?: string;
  raw_cumulative_shortfall_cents?: number;
  backfilled_cents?: number;
  backfilled_by?: QuarterBackfillAllocation[];
}): string | null {
  const allocations = Array.isArray(row.backfilled_by) ? row.backfilled_by : [];
  if (allocations.length > 0 && Number(row.backfilled_cents || 0) > 0) {
    const sources = allocations
      .map((a) => `Q${a.quarter} (${formatCurrency(a.amount_cents)})`)
      .join(', ');
    return `Backfilled ${formatCurrency(row.backfilled_cents)} from ${sources}`;
  }
  if (row.status === 'backfilled' && Number(row.raw_cumulative_shortfall_cents || 0) > 0) {
    return 'Cured by excess payment in a later quarter';
  }
  return null;
}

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

function getQuarterStatusMeta(status: string | null | undefined): {
  label: string;
  color: ChipProps['color'];
} {
  if (status && QUARTER_STATUS_META[status]) {
    return QUARTER_STATUS_META[status];
  }
  return { label: status || 'Unknown', color: 'default' };
}

function mapWarningSeverity(severity: string | undefined): 'error' | 'warning' | 'info' {
  if (severity === 'error' || severity === 'warning' || severity === 'info') {
    return severity;
  }
  return 'info';
}

function mapBalanceBadgeColor(className: string): ChipProps['color'] {
  if (className.includes('badge-extracted')) {
    return 'success';
  }
  if (className.includes('badge-scanned') || className.includes('badge-warning')) {
    return 'warning';
  }
  if (className.includes('badge-error')) {
    return 'error';
  }
  if (className.includes('badge-info')) {
    return 'info';
  }
  return 'default';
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
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: 2,
        py: 0.5,
      }}
    >
      <Typography
        variant={detail ? 'caption' : 'body2'}
        color={emphasize ? 'text.primary' : 'text.secondary'}
        sx={{ fontWeight: emphasize ? 700 : 400 }}
      >
        {label}
      </Typography>
      <Typography
        variant={detail ? 'caption' : 'body2'}
        className="mono-value"
        sx={{
          fontWeight: emphasize ? 700 : 500,
          textAlign: 'right',
          whiteSpace: 'nowrap',
        }}
      >
        {value}
      </Typography>
    </Box>
  );
}

interface ExpandableSummaryCardProps {
  title: string;
  badgeText?: string;
  badgeColor?: ChipProps['color'];
  coveragePct?: number;
  headlineRows: SummaryMetricRowData[];
  detailRows: SummaryMetricRowData[];
  expanded: boolean;
  onToggle: () => void;
}

function ExpandableSummaryCard({
  title,
  badgeText,
  badgeColor = 'default',
  coveragePct,
  headlineRows,
  detailRows,
  expanded,
  onToggle,
}: ExpandableSummaryCardProps) {
  return (
    <Card component="article">
      <CardContent sx={{ p: 2.25, '&:last-child': { pb: 2.25 } }}>
        <Stack spacing={1.5}>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 1,
              flexWrap: 'wrap',
            }}
          >
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              {title}
            </Typography>
            {badgeText ? <StatusChip label={badgeText} color={badgeColor} /> : null}
          </Box>

          {typeof coveragePct === 'number' ? (
            <Box>
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  mb: 0.5,
                }}
              >
                <Typography variant="caption" color="text.secondary">
                  Covered by withholding
                </Typography>
                <Typography variant="caption" className="mono-value" sx={{ fontWeight: 700 }}>
                  {coveragePct}%
                </Typography>
              </Box>
              <LinearProgress
                className="coverage-progress"
                variant="determinate"
                value={coveragePct}
                aria-label={`${title} withholding coverage`}
                sx={{ height: 7, borderRadius: 4 }}
              />
            </Box>
          ) : null}

          <Stack divider={<Divider flexItem />}>
            {headlineRows.map((row) => (
              <SummaryMetricRow
                key={row.label}
                label={row.label}
                value={row.value}
                emphasize={Boolean(row.emphasize)}
              />
            ))}
          </Stack>

          {detailRows.length > 0 ? (
            <>
              <Collapse in={expanded} unmountOnExit>
                <Divider sx={{ mb: 1 }} />
                <Stack spacing={0.25}>
                  {detailRows.map((row) => (
                    <SummaryMetricRow
                      key={row.label}
                      label={row.label}
                      value={row.value}
                      emphasize={Boolean(row.emphasize)}
                      detail
                    />
                  ))}
                </Stack>
              </Collapse>
              <Box>
                <Button
                  type="button"
                  variant="text"
                  size="small"
                  endIcon={expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                  onClick={onToggle}
                  sx={{ px: 0.5 }}
                >
                  {expanded
                    ? 'Hide full calculation'
                    : `Show full calculation (+${detailRows.length} lines)`}
                </Button>
              </Box>
            </>
          ) : null}
        </Stack>
      </CardContent>
    </Card>
  );
}

function ModePlanBlock({ title, plan }: { title: string; plan: QuarterlyModePlan | undefined }) {
  if (!plan) {
    return null;
  }
  const quarters = Array.isArray(plan.quarters) ? plan.quarters : [];
  const showPenaltyCol = quarters.some((q) => q.penalty_saved_cents !== undefined);

  return (
    <Card className="quarterly-mode-card">
      <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
        <Stack spacing={2}>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 1,
              flexWrap: 'wrap',
            }}
          >
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              {title}
            </Typography>
            <Chip label={formatRuleLabel(plan.rule_used)} color="info" size="small" />
          </Box>

          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' },
              gap: 1.5,
            }}
          >
            <KpiCard label="Annual Target" value={formatCurrency(plan.annual_target_cents)} />
            <KpiCard
              label="Cumulative Catch-Up"
              value={formatCurrency(plan.cumulative_catchup_cents)}
            />
            <KpiCard
              label="Even Remaining Split"
              value={formatCurrency(plan.even_remaining_split_cents)}
            />
          </Box>

          <ResponsiveTableBox>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Quarter</TableCell>
                  <TableCell>Weight</TableCell>
                  <TableCell align="right">Req. Cum</TableCell>
                  <TableCell align="right">Credited Cum</TableCell>
                  <TableCell align="right">Shortfall</TableCell>
                  <TableCell align="right">Catch-Up</TableCell>
                  <TableCell align="right">Even Split</TableCell>
                  {showPenaltyCol ? <TableCell align="right">Penalty Saved</TableCell> : null}
                  <TableCell>Status</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {quarters.map((q) => {
                  const statusMeta = getQuarterStatusMeta(q.status);
                  const backfillNote = formatBackfillNote(q);
                  return (
                    <TableRow key={q.quarter} hover>
                      <TableCell>
                        <Typography variant="body2" sx={{ fontWeight: 600 }}>
                          Q{q.quarter}
                        </Typography>
                        <Typography variant="caption" color="text.secondary" className="mono-value">
                          {q.due_date}
                        </Typography>
                      </TableCell>
                      <TableCell className="mono-value">
                        {formatPercent(q.weight, { digits: 0, isFraction: true })}
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        {formatCurrency(q.required_cumulative_cents)}
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        {formatCurrency(q.credited_cumulative_cents)}
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        <Box>{formatCurrency(q.cumulative_shortfall_cents)}</Box>
                        {backfillNote ? (
                          <Typography variant="caption" color="info.main" sx={{ display: 'block' }}>
                            {backfillNote}
                          </Typography>
                        ) : null}
                        {Number(q.backfill_applied_to_prior_cents || 0) > 0 ? (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            className="mono-value"
                            sx={{ display: 'block' }}
                          >
                            {formatCurrency(q.backfill_applied_to_prior_cents)} to prior Q
                          </Typography>
                        ) : null}
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        {formatCurrency(q.cumulative_catchup_cents)}
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        {formatCurrency(q.even_remaining_split_cents)}
                      </TableCell>
                      {showPenaltyCol ? (
                        <TableCell align="right" className="mono-value">
                          <Typography
                            variant="body2"
                            className="mono-value"
                            sx={{ fontWeight: 600, color: 'success.main' }}
                          >
                            {formatCurrency(q.penalty_saved_cents ?? 0)}
                          </Typography>
                          {Number(q.penalty_accrued_cents || 0) > 0 ? (
                            <Typography
                              variant="caption"
                              color="text.secondary"
                              className="mono-value"
                              sx={{ display: 'block' }}
                            >
                              {formatCurrency(q.penalty_accrued_cents)} accrued
                            </Typography>
                          ) : null}
                        </TableCell>
                      ) : null}
                      <TableCell>
                        <StatusChip label={statusMeta.label} color={statusMeta.color} />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </ResponsiveTableBox>
        </Stack>
      </CardContent>
    </Card>
  );
}

export type OverviewSubTab = 'summary' | 'quarterly' | 'waterfall';
type QuarterlyDensity = 'simple' | 'full';
type QuarterlyViewMode = 'safe_harbor' | 'projected_actual' | 'side_by_side';

interface PaymentModalPrefill {
  jurisdiction: string;
  quarter: number | null;
  amountCents: number | null;
}

export interface TaxDashboardViewProps {
  taxYear: number;
  subTab?: OverviewSubTab;
  activeSubTab?: OverviewSubTab;
  onSubTabChange?: (subTab: OverviewSubTab) => void;
  onInspectItem?: (itemId: number) => void;
  onOpenDocument?: (docId: string, pageNumber: number | null) => void;
  refreshToken: number;
}

export default function TaxDashboardView({
  taxYear,
  subTab,
  activeSubTab,
  onSubTabChange,
  onInspectItem,
  onOpenDocument,
  refreshToken,
}: TaxDashboardViewProps) {
  const effectiveYear = normalizeTaxYear(taxYear);

  const [internalSubTab, setInternalSubTab] = useState<OverviewSubTab>(
    subTab ?? activeSubTab ?? 'summary',
  );
  const overviewSubTab = subTab ?? activeSubTab ?? internalSubTab;
  const setOverviewSubTab = useCallback(
    (next: OverviewSubTab) => {
      setInternalSubTab(next);
      onSubTabChange?.(next);
    },
    [onSubTabChange],
  );
  const [earnerScope, setEarnerScope] = useState<EarnerScope>('both');
  const [scenarioOpen, setScenarioOpen] = useState(false);
  const [waterfallFilterMode, setWaterfallFilterMode] = useState<WaterfallFilterMode>('all');

  const [priceInput, setPriceInput] = useState('');
  const [appliedPriceCents, setAppliedPriceCents] = useState<number | null>(null);
  const [pullingLivePrices, setPullingLivePrices] = useState(false);
  const [priceNotice, setPriceNotice] = useState('');
  const [rsuFedRate, setRsuFedRate] = useState('0.22');
  const [includeProjectedRsus, setIncludeProjectedRsus] = useState(true);
  const [scheduleAi, setScheduleAi] = useState(false);

  const [quarterlyDensity, setQuarterlyDensity] = useState<QuarterlyDensity>('simple');
  const [quarterlyViewMode, setQuarterlyViewMode] = useState<QuarterlyViewMode>('safe_harbor');
  const [activeQuarterlyJur, setActiveQuarterlyJur] = useState('federal');
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});

  const [summary, setSummary] = useState<TaxSummaryResponse | null>(null);
  const [waterfall, setWaterfall] = useState<TaxWaterfallResponse | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [loadingWaterfall, setLoadingWaterfall] = useState(false);
  const [error, setError] = useState('');

  // Estimated payment modal + delete state
  const [paymentModalPrefill, setPaymentModalPrefill] = useState<PaymentModalPrefill | null>(null);
  const [pmtError, setPmtError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const summaryReqIdRef = useRef(0);
  const waterfallReqIdRef = useRef(0);

  useEffect(() => {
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
    setPriceNotice('');
  }

  async function handlePullLivePrices() {
    setPullingLivePrices(true);
    setPriceNotice('');
    setError('');
    try {
      const res = await refreshRsuPrices({ apply_to_grants: true, force_refresh: true });
      const quoteCount = Object.keys(res.quotes || {}).length;
      const updatedCount = Array.isArray(res.updated_grant_ids) ? res.updated_grant_ids.length : 0;
      const errList = Array.isArray(res.errors) ? res.errors : [];
      setPriceInput('');
      setAppliedPriceCents(null);
      if (quoteCount === 0 && errList.length === 0) {
        setPriceNotice('No RSU grant tickers found to refresh.');
      } else if (errList.length > 0) {
        setPriceNotice(
          `Updated ${updatedCount} grant(s) from ${quoteCount} live quote(s); failed: ${errList
            .map((e) => `${e.ticker} (${e.error})`)
            .join(', ')}.`,
        );
      } else {
        setPriceNotice(
          `Pulled live market pricing for ${quoteCount} ticker(s) and updated ${updatedCount} grant(s).`,
        );
      }
      await loadSummary();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to pull live RSU stock prices.'));
    } finally {
      setPullingLivePrices(false);
    }
  }

  function handleRefreshAll() {
    loadSummary();
    loadWaterfall();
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
  const earnerBreakdown = summary?.earner_breakdown || null;
  const activeEarner = earnerBreakdown ? earnerBreakdown[earnerScope] : null;
  const earnerOverpaymentSummary = useMemo(
    () => resolveEarnerOverpaymentSummary(earnerBreakdown),
    [earnerBreakdown],
  );
  const activeStandingEarners = useMemo(
    () => (earnerOverpaymentSummary?.earners || []).filter((e) => e.is_active),
    [earnerOverpaymentSummary],
  );
  const annualPenaltyOverview = useMemo(() => buildAnnualPenaltyOverview(quarterly), [quarterly]);
  const earnerJurisdictionRows: EarnerJurisdictionMetrics[] = useMemo(() => {
    if (!activeEarner || !earnerBreakdown) {
      return [];
    }
    const rows: EarnerJurisdictionMetrics[] = [activeEarner.total, activeEarner.federal];
    for (const stCode of earnerBreakdown.active_states) {
      const stRow = activeEarner.states?.[stCode];
      if (stRow) {
        rows.push(stRow);
      }
    }
    return rows;
  }, [activeEarner, earnerBreakdown]);
  const stateSummary = summary?.state_summary || null;
  const jurisdictionMetaList = useMemo(
    () => buildJurisdictionMetaList(annual, quarterly),
    [annual, quarterly],
  );
  const paymentModalJurisdictions = useMemo(
    () => jurisdictionMetaList.map(({ key, label }) => ({ key, label })),
    [jurisdictionMetaList],
  );
  const combinedHintParts = [
    'Federal',
    ...activeStatesList.map((st) => statesMap[st]?.state_name || st),
  ];
  const warnings = Array.isArray(summary?.reconciliation_warnings)
    ? summary.reconciliation_warnings
    : [];
  const estimatedPayments = useMemo(
    () => (Array.isArray(summary?.estimated_payments) ? summary.estimated_payments : []),
    [summary?.estimated_payments],
  );
  const totalDirectPaymentsCents = useMemo(
    () => estimatedPayments.reduce((sum, p) => sum + Number(p?.amount_cents || 0), 0),
    [estimatedPayments],
  );

  const needsReviewCount = useMemo(() => countNeedsConfirmationItems(waterfall), [waterfall]);
  const quarterlyActionCount = useMemo(
    () => countQuarterlyActionItems(quarterly, scheduleAi),
    [quarterly, scheduleAi],
  );
  const scenarioActive = hasActiveScenarioOverrides({
    appliedPriceCents,
    rsuFedRate,
    includeProjectedRsus,
    scheduleAi,
  });

  useEffect(() => {
    if (
      activeQuarterlyJur !== 'all' &&
      !jurisdictionMetaList.some((j) => j.key === activeQuarterlyJur)
    ) {
      setActiveQuarterlyJur('all');
    }
  }, [activeQuarterlyJur, jurisdictionMetaList]);

  function toggleSummaryCard(key: string) {
    setExpandedCards((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function handleSwitchDensity(nextDensity: QuarterlyDensity) {
    setQuarterlyDensity(nextDensity);
    if (nextDensity === 'simple' && quarterlyViewMode === 'side_by_side') {
      setQuarterlyViewMode('safe_harbor');
    }
  }

  const combinedBalanceDueCents = Number(combined?.total_balance_due_cents || 0);

  return (
    <Stack spacing={2.5}>
      {/* Focused Sub-Navigation + Collapsible Scenario Controls */}
      <Paper
        component="section"
        className="overview-subnav-bar"
        aria-label="Overview sections and controls"
        sx={{
          px: 2,
          py: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 1.5,
        }}
      >
        <Tabs
          value={overviewSubTab}
          onChange={(_event, value: OverviewSubTab) => setOverviewSubTab(value)}
          variant="scrollable"
          scrollButtons="auto"
          aria-label="Overview subsections"
          sx={{ minHeight: 42 }}
        >
          <Tab
            value="summary"
            className="subnav-tab"
            label="Annual Summary"
            sx={{ minHeight: 42, py: 0.75 }}
          />
          <Tab
            value="quarterly"
            className="subnav-tab"
            sx={{ minHeight: 42, py: 0.75 }}
            label={
              <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                <span>Quarterly &amp; Payments</span>
                {quarterlyActionCount > 0 ? (
                  <Chip label={`${quarterlyActionCount} due`} color="warning" size="small" />
                ) : null}
              </Stack>
            }
          />
          <Tab
            value="waterfall"
            className="subnav-tab"
            sx={{ minHeight: 42, py: 0.75 }}
            label={
              <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                <span>Waterfall</span>
                {needsReviewCount > 0 ? (
                  <Chip label={needsReviewCount} color="warning" size="small" />
                ) : null}
              </Stack>
            }
          />
        </Tabs>

        <Stack
          direction="row"
          spacing={1}
          useFlexGap
          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
        >
          <Button
            type="button"
            variant="outlined"
            size="small"
            data-testid="scenario-toggle"
            aria-expanded={scenarioOpen}
            startIcon={<TuneIcon fontSize="small" />}
            endIcon={
              scenarioOpen ? (
                <ExpandLessIcon fontSize="small" />
              ) : (
                <ExpandMoreIcon fontSize="small" />
              )
            }
            onClick={() => setScenarioOpen((prev) => !prev)}
          >
            <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
              <span>Scenario Controls</span>
              {scenarioActive ? (
                <Chip className="scenario-active-badge" label="Active" color="info" size="small" />
              ) : null}
            </Stack>
          </Button>
          <Button
            type="button"
            variant="text"
            size="small"
            startIcon={<RefreshIcon fontSize="small" />}
            onClick={handleRefreshAll}
            disabled={loadingSummary || loadingWaterfall}
          >
            {loadingSummary || loadingWaterfall ? 'Refreshing...' : 'Refresh'}
          </Button>
        </Stack>
      </Paper>

      <Collapse in={scenarioOpen} unmountOnExit>
        <Paper component="section" aria-label="Tax calculation controls" sx={{ p: 2 }}>
          <Stack
            direction={{ xs: 'column', lg: 'row' }}
            spacing={2.5}
            useFlexGap
            sx={{ alignItems: { xs: 'stretch', lg: 'flex-start' }, flexWrap: 'wrap' }}
          >
            <Box component="form" onSubmit={handlePriceSubmit}>
              <Stack spacing={0.75}>
                <Stack
                  direction="row"
                  spacing={1}
                  useFlexGap
                  sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                >
                  <TextField
                    id="rsu-price-override"
                    label="RSU Stock Price ($)"
                    type="text"
                    placeholder="Default"
                    size="small"
                    value={priceInput}
                    onChange={(e) => setPriceInput(e.target.value)}
                    onBlur={() => commitPriceInput(priceInput)}
                    slotProps={{ htmlInput: { inputMode: 'decimal' } }}
                    sx={{ width: 168 }}
                  />
                  <Button type="submit" variant="outlined" size="small">
                    Apply
                  </Button>
                  <Button
                    type="button"
                    variant="text"
                    size="small"
                    onClick={handleResetPrice}
                    disabled={!priceInput && appliedPriceCents === null}
                  >
                    Reset
                  </Button>
                  <Button
                    type="button"
                    data-testid="scenario-pull-live-prices"
                    variant="outlined"
                    size="small"
                    onClick={handlePullLivePrices}
                    disabled={pullingLivePrices}
                  >
                    {pullingLivePrices ? 'Pulling Prices...' : 'Pull Live Prices'}
                  </Button>
                </Stack>
                {priceNotice ? (
                  <Typography variant="caption" color="text.secondary">
                    {priceNotice}
                  </Typography>
                ) : null}
              </Stack>
            </Box>

            <FormControl size="small" sx={{ minWidth: 170 }}>
              <InputLabel id="rsu-fed-supp-rate-label">RSU Fed Supp Rate</InputLabel>
              <Select
                labelId="rsu-fed-supp-rate-label"
                id="rsu-fed-supp-rate"
                data-testid="rsu-fed-supp-rate"
                label="RSU Fed Supp Rate"
                value={rsuFedRate}
                onChange={(e) => setRsuFedRate(String(e.target.value))}
              >
                <MenuItem value="0.22">22%</MenuItem>
                <MenuItem value="0.37">37%</MenuItem>
              </Select>
            </FormControl>

            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={{ xs: 0.5, sm: 2 }}
              sx={{ alignItems: { xs: 'flex-start', sm: 'center' } }}
            >
              <FormControlLabel
                control={
                  <Checkbox
                    size="small"
                    checked={includeProjectedRsus}
                    onChange={(_event, checked) => setIncludeProjectedRsus(checked)}
                  />
                }
                label={<Typography variant="body2">Include Scheduled RSU Vests</Typography>}
              />
              <FormControlLabel
                control={
                  <Checkbox
                    size="small"
                    checked={scheduleAi}
                    onChange={(_event, checked) => setScheduleAi(checked)}
                  />
                }
                label={<Typography variant="body2">Schedule AI (IRS 2210 / FTB 5805)</Typography>}
              />
            </Stack>
          </Stack>
        </Paper>
      </Collapse>

      {error ? (
        <Alert severity="error" role="alert" onClose={() => setError('')}>
          {error}
        </Alert>
      ) : null}

      {/* SUB-TAB 1: ANNUAL SUMMARY */}
      {overviewSubTab === 'summary' ? (
        loadingSummary && !annual ? (
          <Card>
            <CardContent sx={{ py: 6, textAlign: 'center' }}>
              <CircularProgress size={28} sx={{ mb: 1.5 }} />
              <Typography variant="subtitle1">
                Calculating {effectiveYear} tax projection...
              </Typography>
            </CardContent>
          </Card>
        ) : annual ? (
          <Stack component="section" spacing={2.5} aria-label="Annual tax summary">
            {earnerBreakdown && activeEarner ? (
              <Card
                component="section"
                aria-label="Income and tax breakdown by earner"
                data-testid="earner-breakdown-panel"
              >
                <CardContent sx={{ p: { xs: 2, sm: 2.5 } }}>
                  <Stack spacing={2.5}>
                    <Box
                      sx={{
                        display: 'flex',
                        alignItems: { xs: 'flex-start', sm: 'center' },
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 1.5,
                      }}
                    >
                      <Box>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{
                            textTransform: 'uppercase',
                            letterSpacing: '0.06em',
                            fontWeight: 700,
                          }}
                        >
                          Income &amp; Tax Breakdown
                        </Typography>
                        <Stack
                          direction="row"
                          spacing={1}
                          useFlexGap
                          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                        >
                          <Typography variant="h6" sx={{ lineHeight: 1.25 }}>
                            {activeEarner.display_name} · {effectiveYear}
                          </Typography>
                          {earnerScope !== 'both' ? (
                            <Chip
                              label={`${activeEarner.income_share_pct}% of projected household income`}
                              color="info"
                              size="small"
                            />
                          ) : null}
                        </Stack>
                      </Box>

                      <ToggleButtonGroup
                        exclusive
                        size="small"
                        value={earnerScope}
                        onChange={(_event, nextScope: EarnerScope | null) => {
                          if (nextScope) {
                            setEarnerScope(nextScope);
                          }
                        }}
                        aria-label="Earner view selector"
                      >
                        <ToggleButton value="both" data-testid="earner-scope-both">
                          Both
                        </ToggleButton>
                        <ToggleButton value="user" data-testid="earner-scope-user">
                          {earnerBreakdown.user.display_name || 'Primary'}
                        </ToggleButton>
                        <ToggleButton value="spouse" data-testid="earner-scope-spouse">
                          {earnerBreakdown.spouse.display_name || 'Spouse'}
                        </ToggleButton>
                      </ToggleButtonGroup>
                    </Box>

                    <Box
                      sx={{
                        display: 'grid',
                        gridTemplateColumns: {
                          xs: '1fr',
                          sm: 'repeat(2, 1fr)',
                          lg: 'repeat(4, 1fr)',
                        },
                        gap: 2,
                      }}
                    >
                      <KpiCard
                        label="Earned YTD"
                        value={formatCurrency(activeEarner.earned_ytd_cents)}
                        hint={`Wages ${formatCurrency(activeEarner.wages_ytd_cents)}${
                          activeEarner.investment_income_ytd_cents !== 0
                            ? ` · Invest ${formatCurrency(activeEarner.investment_income_ytd_cents)}`
                            : ''
                        }${
                          activeEarner.rsu_vested_cents > 0
                            ? ` · Vested RSU ${formatCurrency(activeEarner.rsu_vested_cents)}`
                            : ''
                        }`}
                      />
                      <KpiCard
                        label={`Projected ${effectiveYear} Income`}
                        value={formatCurrency(activeEarner.projected_income_cents)}
                        hint={
                          activeEarner.projected_remaining_wages_cents > 0 ||
                          activeEarner.projected_remaining_rsu_cents > 0
                            ? [
                                activeEarner.projected_remaining_wages_cents > 0
                                  ? `+${formatCurrency(activeEarner.projected_remaining_wages_cents)} (${activeEarner.remaining_paychecks} paychecks)`
                                  : null,
                                activeEarner.projected_remaining_rsu_cents > 0
                                  ? `+${formatCurrency(activeEarner.projected_remaining_rsu_cents)} proj. RSU`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')
                            : activeEarner.has_w2
                              ? 'Finalized via W-2'
                              : 'Matches YTD actuals'
                        }
                      />
                      <KpiCard
                        label="Taxes Paid YTD"
                        value={formatCurrency(activeEarner.total.taxes_paid_ytd_cents)}
                        hint={`Withheld ${formatCurrency(activeEarner.total.withheld_ytd_cents)}${
                          activeEarner.total.direct_payments_cents > 0
                            ? ` · Direct ${formatCurrency(activeEarner.total.direct_payments_cents)}`
                            : ''
                        }`}
                      />
                      <KpiCard
                        label="Projected Tax Payments"
                        value={formatCurrency(activeEarner.total.projected_tax_payments_cents)}
                        highlight
                        valueColor={
                          activeEarner.total.projected_balance_due_cents > 0 ? 'warning' : 'success'
                        }
                        hint={`Est. ${earnerScope === 'both' ? 'tax' : 'share'} ${formatCurrency(
                          activeEarner.total.projected_tax_liability_cents,
                        )} · ${
                          activeEarner.total.projected_balance_due_cents > 0
                            ? `Underpaid ${formatCurrency(activeEarner.total.projected_balance_due_cents)}`
                            : activeEarner.total.projected_balance_due_cents < 0
                              ? `Overpaid ${formatCurrency(
                                  Math.abs(activeEarner.total.projected_balance_due_cents),
                                )}`
                              : 'Settled ($0.00)'
                        }`}
                      />
                    </Box>

                    {earnerOverpaymentSummary && activeStandingEarners.length > 0 ? (
                      <Box data-testid="earner-overpayment-summary">
                        <Box
                          sx={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: 1,
                            mb: 1,
                          }}
                        >
                          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                            Who Overpaid vs. Underpaid
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            Based on each earner&apos;s income contribution in each jurisdiction to
                            guide withholding adjustments
                          </Typography>
                        </Box>

                        <Box
                          sx={{
                            display: 'grid',
                            gridTemplateColumns: {
                              xs: '1fr',
                              md: activeStandingEarners.length > 1 ? 'repeat(2, 1fr)' : '1fr',
                            },
                            gap: 1.5,
                          }}
                        >
                          {activeStandingEarners.map((standing) => {
                            const isOverpaid = standing.status === 'overpaid';
                            const isUnderpaid = standing.status === 'underpaid';
                            const statusLabel = isOverpaid
                              ? 'Overpaid'
                              : isUnderpaid
                                ? 'Underpaid'
                                : 'Settled';
                            const statusColor: ChipProps['color'] = isOverpaid
                              ? 'success'
                              : isUnderpaid
                                ? 'warning'
                                : 'default';
                            const primaryAmountText = isOverpaid
                              ? `Overpaid ${formatCurrency(standing.overpaid_cents)}`
                              : isUnderpaid
                                ? `Underpaid ${formatCurrency(standing.underpaid_cents)}`
                                : 'Settled ($0.00)';
                            const jurStandings = [
                              standing.federal,
                              ...earnerBreakdown.active_states
                                .map((st) => standing.states[st])
                                .filter((row): row is NonNullable<typeof row> => Boolean(row)),
                            ];
                            return (
                              <Paper
                                key={standing.scope}
                                variant="outlined"
                                data-testid={`earner-standing-${standing.scope}`}
                                sx={{
                                  p: 1.75,
                                  borderColor: isUnderpaid
                                    ? 'warning.main'
                                    : isOverpaid
                                      ? 'success.main'
                                      : 'divider',
                                }}
                              >
                                <Stack spacing={1}>
                                  <Box
                                    sx={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 1,
                                    }}
                                  >
                                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                                      {standing.display_name}
                                    </Typography>
                                    <StatusChip label={statusLabel} color={statusColor} />
                                  </Box>

                                  <Typography
                                    variant="h6"
                                    className="mono-value"
                                    sx={{
                                      fontWeight: 700,
                                      color: isOverpaid
                                        ? 'success.main'
                                        : isUnderpaid
                                          ? 'warning.main'
                                          : 'text.primary',
                                    }}
                                  >
                                    {primaryAmountText}
                                  </Typography>

                                  <Typography variant="caption" color="text.secondary">
                                    Projected payments{' '}
                                    <Box component="span" className="mono-value">
                                      {formatCurrency(standing.projected_tax_payments_cents)}
                                    </Box>{' '}
                                    vs.{' '}
                                    <Box component="span" className="mono-value">
                                      {formatCurrency(standing.projected_tax_liability_cents)}
                                    </Box>{' '}
                                    tax share · {standing.income_share_pct}% of household income
                                  </Typography>

                                  <Stack
                                    direction="row"
                                    spacing={0.75}
                                    useFlexGap
                                    sx={{ flexWrap: 'wrap' }}
                                  >
                                    {jurStandings.map((js) => {
                                      const isNoIncomeSettled =
                                        js.status === 'settled' && js.income_share_pct === '0.00';
                                      const jsText =
                                        js.status === 'overpaid'
                                          ? `${js.label}: Overpaid ${formatCurrency(js.overpaid_cents)}`
                                          : js.status === 'underpaid'
                                            ? `${js.label}: Underpaid ${formatCurrency(js.underpaid_cents)}`
                                            : isNoIncomeSettled
                                              ? `${js.label}: $0.00 (no income)`
                                              : `${js.label}: $0.00`;
                                      const jsColor: ChipProps['color'] =
                                        js.status === 'overpaid'
                                          ? 'success'
                                          : js.status === 'underpaid'
                                            ? 'warning'
                                            : 'default';
                                      return (
                                        <Chip
                                          key={js.jurisdiction}
                                          label={jsText}
                                          size="small"
                                          variant="outlined"
                                          color={jsColor}
                                        />
                                      );
                                    })}
                                  </Stack>
                                </Stack>
                              </Paper>
                            );
                          })}
                        </Box>

                        {activeStandingEarners.length === 2 ? (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ display: 'block', mt: 1 }}
                          >
                            {(() => {
                              const overpaid = activeStandingEarners.find(
                                (e) => e.status === 'overpaid',
                              );
                              const underpaid = activeStandingEarners.find(
                                (e) => e.status === 'underpaid',
                              );
                              const netAbs = formatCurrency(
                                Math.abs(earnerOverpaymentSummary.household_net_balance_due_cents),
                              );
                              const netLabel =
                                earnerOverpaymentSummary.household_status === 'underpaid'
                                  ? `net household balance due: ${netAbs}`
                                  : earnerOverpaymentSummary.household_status === 'overpaid'
                                    ? `net household refund: ${netAbs}`
                                    : 'net household balance: $0.00';
                              const directNote =
                                earnerOverpaymentSummary.joint_direct_payments_cents > 0
                                  ? ` Includes ${formatCurrency(
                                      earnerOverpaymentSummary.joint_direct_payments_cents,
                                    )} in joint direct estimated payments.`
                                  : '';
                              if (
                                earnerOverpaymentSummary.cross_earner_offset_cents > 0 &&
                                overpaid &&
                                underpaid
                              ) {
                                return `${overpaid.display_name}'s ${formatCurrency(
                                  overpaid.overpaid_cents,
                                )} overpayment offsets ${formatCurrency(
                                  earnerOverpaymentSummary.cross_earner_offset_cents,
                                )} of ${underpaid.display_name}'s ${formatCurrency(
                                  underpaid.underpaid_cents,
                                )} underpayment on your joint return (${netLabel}).${directNote}`;
                              }
                              if (earnerOverpaymentSummary.overpaid_earners.length === 2) {
                                return `Both earners overpaid relative to their income share (${netLabel}).${directNote}`;
                              }
                              if (earnerOverpaymentSummary.underpaid_earners.length === 2) {
                                return `Both earners underpaid relative to their income share (${netLabel}).${directNote}`;
                              }
                              return `Combined joint standing (${netLabel}).${directNote}`;
                            })()}
                          </Typography>
                        ) : null}
                      </Box>
                    ) : null}

                    <Box>
                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: 1,
                          mb: 1,
                        }}
                      >
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                          Taxes Paid &amp; Projected Payments by Jurisdiction (
                          {activeEarner.display_name})
                        </Typography>
                        <Typography variant="caption" color="text.secondary">
                          As of {earnerBreakdown.as_of_date}
                        </Typography>
                      </Box>

                      <ResponsiveTableBox>
                        <Table size="small">
                          <TableHead>
                            <TableRow>
                              <TableCell>Jurisdiction</TableCell>
                              <TableCell align="right">Taxes Paid YTD</TableCell>
                              <TableCell align="right">Projected Remaining WH</TableCell>
                              <TableCell align="right">Projected Payments</TableCell>
                              <TableCell align="right">
                                Est. {effectiveYear} Tax{earnerScope !== 'both' ? ' Share' : ''}
                              </TableCell>
                              <TableCell align="right">Projected Due / (Refund)</TableCell>
                            </TableRow>
                          </TableHead>
                          <TableBody>
                            {earnerJurisdictionRows.map((row) => {
                              const isTotal = row.jurisdiction === 'total';
                              return (
                                <TableRow
                                  key={row.jurisdiction}
                                  hover
                                  sx={
                                    isTotal
                                      ? {
                                          bgcolor: 'action.hover',
                                          '& td': { fontWeight: 700 },
                                        }
                                      : undefined
                                  }
                                >
                                  <TableCell>
                                    <Box>{row.label}</Box>
                                    {earnerScope !== 'both' &&
                                    !isTotal &&
                                    row.income_share_pct !== undefined ? (
                                      <Typography
                                        variant="caption"
                                        color="text.secondary"
                                        className="mono-value"
                                        sx={{ display: 'block' }}
                                      >
                                        {row.income_share_pct}% share
                                      </Typography>
                                    ) : null}
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    {formatCurrency(row.taxes_paid_ytd_cents)}
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    {formatCurrency(row.projected_remaining_withholding_cents)}
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    {formatCurrency(row.projected_tax_payments_cents)}
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    {formatCurrency(row.projected_tax_liability_cents)}
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    <Box>
                                      {formatCurrency(row.projected_balance_due_cents, {
                                        showSign: true,
                                      })}
                                    </Box>
                                    {row.projected_balance_due_cents !== 0 ? (
                                      <Typography
                                        variant="caption"
                                        sx={{
                                          display: 'block',
                                          color:
                                            row.projected_balance_due_cents > 0
                                              ? 'warning.main'
                                              : 'success.main',
                                        }}
                                      >
                                        {row.projected_balance_due_cents > 0
                                          ? 'Underpaid'
                                          : 'Overpaid'}
                                      </Typography>
                                    ) : null}
                                  </TableCell>
                                </TableRow>
                              );
                            })}
                          </TableBody>
                        </Table>
                      </ResponsiveTableBox>
                    </Box>

                    {earnerScope !== 'both' &&
                    (earnerBreakdown.joint_investment_income_cents !== 0 ||
                      earnerBreakdown.joint_direct_payments_cents > 0) ? (
                      <Typography variant="caption" color="text.secondary">
                        Household joint items shown in the Both view:
                        {earnerBreakdown.joint_investment_income_cents !== 0
                          ? ` ${formatCurrency(earnerBreakdown.joint_investment_income_cents)} joint investment income`
                          : ''}
                        {earnerBreakdown.joint_investment_income_cents !== 0 &&
                        earnerBreakdown.joint_direct_payments_cents > 0
                          ? ' ·'
                          : ''}
                        {earnerBreakdown.joint_direct_payments_cents > 0
                          ? ` ${formatCurrency(earnerBreakdown.joint_direct_payments_cents)} direct estimated payments`
                          : ''}
                        .
                      </Typography>
                    ) : null}
                  </Stack>
                </CardContent>
              </Card>
            ) : null}

            {/* Combined Hero KPI Grid */}
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: '1fr', md: 'repeat(3, 1fr)' },
                gap: 2,
              }}
            >
              <KpiCard
                label={`Combined ${effectiveYear} Income Tax`}
                value={formatCurrency(combined?.total_income_tax_cents)}
                hint={combinedHintParts.join(' + ')}
              />
              <KpiCard
                label="Combined Withheld + Excess OASDI"
                value={formatCurrency(combined?.total_withheld_cents)}
                hint={`Includes paycheck, RSU, and OASDI credits${
                  totalDirectPaymentsCents > 0
                    ? ` · + ${formatCurrency(totalDirectPaymentsCents)} direct payments in Quarterly`
                    : ''
                }`}
              />
              <KpiCard
                label="Combined Balance Due / (Refund)"
                value={formatCurrency(combined?.total_balance_due_cents, { showSign: true })}
                highlight
                valueColor={combinedBalanceDueCents > 0 ? 'warning' : 'success'}
                hint={
                  totalDirectPaymentsCents > 0
                    ? 'Before direct estimated payments'
                    : 'Net remaining after withholding & credits'
                }
              />
            </Box>

            {/* Potential Underpayment Penalty for Not Paying Within the Year */}
            {annualPenaltyOverview ? (
              <Card
                component="section"
                aria-label="Potential underpayment penalty for not paying within the year"
                data-testid="annual-penalty-panel"
              >
                <CardContent sx={{ p: { xs: 2, sm: 2.5 } }}>
                  <Stack spacing={2}>
                    <Box
                      sx={{
                        display: 'flex',
                        alignItems: { xs: 'flex-start', sm: 'center' },
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 1.5,
                      }}
                    >
                      <Box>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{
                            textTransform: 'uppercase',
                            letterSpacing: '0.06em',
                            fontWeight: 700,
                          }}
                        >
                          Underpayment Penalty Risk (IRS 2210 / State)
                        </Typography>
                        <Typography variant="h6" sx={{ lineHeight: 1.25 }}>
                          Potential Penalty for Not Paying Within {effectiveYear}
                        </Typography>
                      </Box>

                      <Stack
                        direction="row"
                        spacing={1}
                        useFlexGap
                        sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                      >
                        <StatusChip
                          label={
                            annualPenaltyOverview.hasPenaltyRisk
                              ? `Est. Penalty: ${formatCurrency(
                                  annualPenaltyOverview.totalPotentialPenaltyCents,
                                )}`
                              : 'No Penalty Expected ($0.00)'
                          }
                          color={annualPenaltyOverview.hasPenaltyRisk ? 'error' : 'success'}
                        />
                        <Button
                          type="button"
                          variant="outlined"
                          size="small"
                          data-testid="annual-penalty-open-quarterly"
                          onClick={() => setOverviewSubTab('quarterly')}
                        >
                          View Quarterly Schedule →
                        </Button>
                      </Stack>
                    </Box>

                    {annualPenaltyOverview.hasPenaltyRisk ? (
                      <>
                        <Box
                          sx={{
                            display: 'grid',
                            gridTemplateColumns: {
                              xs: '1fr',
                              sm: 'repeat(2, 1fr)',
                              lg: 'repeat(4, 1fr)',
                            },
                            gap: 2,
                          }}
                        >
                          <KpiCard
                            label="Est. Potential Penalty"
                            value={formatCurrency(annualPenaltyOverview.totalPotentialPenaltyCents)}
                            highlight
                            valueColor="error"
                            hint={`If remaining dues wait until ${annualPenaltyOverview.filingDueDate} filing`}
                          />
                          <KpiCard
                            label="Avoidable by Paying Early"
                            value={formatCurrency(annualPenaltyOverview.totalAvoidableCents)}
                            valueColor="success"
                            hint="Saved by paying remaining shortfalls before deadlines"
                          />
                          <KpiCard
                            label="Already Accrued (Past Due)"
                            value={formatCurrency(annualPenaltyOverview.totalAccruedCents)}
                            valueColor={
                              annualPenaltyOverview.totalAccruedCents > 0 ? 'warning' : 'default'
                            }
                            hint={`Accrued through ${annualPenaltyOverview.asOfDate} on missed/late quarters`}
                          />
                          <KpiCard
                            label="Remaining Safe Harbor Shortfall"
                            value={formatCurrency(
                              annualPenaltyOverview.totalRemainingShortfallCents,
                            )}
                            valueColor={
                              annualPenaltyOverview.totalRemainingShortfallCents > 0
                                ? 'warning'
                                : 'default'
                            }
                            hint={`Basis: ${
                              annualPenaltyOverview.basis === 'schedule_ai'
                                ? 'Schedule AI'
                                : 'Safe Harbor'
                            }`}
                          />
                        </Box>

                        {annualPenaltyOverview.rows.length > 0 ? (
                          <ResponsiveTableBox>
                            <Table size="small">
                              <TableHead>
                                <TableRow>
                                  <TableCell>Jurisdiction</TableCell>
                                  <TableCell align="right">Rate (APR)</TableCell>
                                  <TableCell>Status</TableCell>
                                  <TableCell align="right">Safe Harbor Shortfall</TableCell>
                                  <TableCell align="right">Accrued to Date</TableCell>
                                  <TableCell align="right">Avoidable</TableCell>
                                  <TableCell align="right">Est. Penalty If Unpaid</TableCell>
                                </TableRow>
                              </TableHead>
                              <TableBody>
                                {annualPenaltyOverview.rows.map((row) => {
                                  const rowStatusLabel = row.isExempt
                                    ? 'Exempt'
                                    : row.safeHarborMet
                                      ? 'Safe Harbor Met'
                                      : 'Penalty Risk';
                                  const rowStatusColor: ChipProps['color'] =
                                    row.isExempt || row.safeHarborMet ? 'success' : 'error';
                                  return (
                                    <TableRow key={row.key} hover>
                                      <TableCell sx={{ fontWeight: 600 }}>{row.label}</TableCell>
                                      <TableCell align="right" className="mono-value">
                                        {formatPercent(row.annualRate, {
                                          digits: 1,
                                          isFraction: true,
                                        })}
                                      </TableCell>
                                      <TableCell>
                                        <StatusChip label={rowStatusLabel} color={rowStatusColor} />
                                      </TableCell>
                                      <TableCell align="right" className="mono-value">
                                        {formatCurrency(row.remainingShortfallCents)}
                                      </TableCell>
                                      <TableCell align="right" className="mono-value">
                                        {formatCurrency(row.accruedCents)}
                                      </TableCell>
                                      <TableCell
                                        align="right"
                                        className="mono-value"
                                        sx={{ color: 'success.main', fontWeight: 600 }}
                                      >
                                        {formatCurrency(row.avoidableCents)}
                                      </TableCell>
                                      <TableCell
                                        align="right"
                                        className="mono-value"
                                        sx={{
                                          fontWeight: 700,
                                          color:
                                            row.potentialPenaltyCents > 0
                                              ? 'error.main'
                                              : 'text.primary',
                                        }}
                                      >
                                        {formatCurrency(row.potentialPenaltyCents)}
                                      </TableCell>
                                    </TableRow>
                                  );
                                })}
                              </TableBody>
                            </Table>
                          </ResponsiveTableBox>
                        ) : null}

                        {annualPenaltyOverview.isTaxYearStillOpen ? (
                          <Typography variant="caption" color="text.secondary">
                            Note: Extra paycheck withholding completed by Dec 31, {effectiveYear} is
                            treated by the IRS and states as paid evenly across all 4 quarters
                            (which can reduce or eliminate accrued underpayment penalties), whereas
                            direct estimated payments stop accrual from the date paid.
                          </Typography>
                        ) : null}
                      </>
                    ) : (
                      <Stack spacing={1.25}>
                        <Alert severity="success" role="status">
                          No underpayment penalty expected ($0.00) if you wait until{' '}
                          {annualPenaltyOverview.filingDueDate} to pay any remaining balance — all
                          active jurisdictions meet Safe Harbor or fall below statutory de minimis
                          thresholds.
                        </Alert>
                        {annualPenaltyOverview.rows.length > 0 ? (
                          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                            {annualPenaltyOverview.rows.map((row) => (
                              <StatusChip
                                key={row.key}
                                label={`${row.label}: ${
                                  row.isExempt ? row.exemptReason || 'Exempt' : 'Safe Harbor Met'
                                }`}
                                color="success"
                              />
                            ))}
                          </Stack>
                        ) : null}
                      </Stack>
                    )}
                  </Stack>
                </CardContent>
              </Card>
            ) : null}

            {needsReviewCount > 0 ? (
              <Alert
                severity="warning"
                className="review-callout"
                role="status"
                action={
                  <Button
                    type="button"
                    color="inherit"
                    size="small"
                    variant="outlined"
                    onClick={() => {
                      setWaterfallFilterMode('needs_review');
                      setOverviewSubTab('waterfall');
                    }}
                  >
                    Review Now →
                  </Button>
                }
              >
                <strong>
                  {needsReviewCount} extracted line item{needsReviewCount === 1 ? '' : 's'}
                </strong>{' '}
                need confirmation to lock your {effectiveYear} estimate.
              </Alert>
            ) : null}

            {warnings.length > 0 ? (
              <Stack component="section" spacing={1.5} aria-label="Tax reconciliation alerts">
                {warnings.map((w) => (
                  <Alert
                    key={`${w.code || 'warn'}-${w.title}-${w.message}`}
                    severity={mapWarningSeverity(w.severity)}
                    role="status"
                  >
                    <AlertTitle>{w.title}</AlertTitle>
                    {w.message}
                  </Alert>
                ))}
              </Stack>
            ) : null}

            {stateSummary ? (
              <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                <Chip
                  label={`State Mode: ${stateSummary.mode === 'custom' ? 'Custom' : 'Auto-Detect'}`}
                  color="info"
                  size="small"
                />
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
                      <StatusChip
                        key={stCode}
                        label={`${stCode}: ${noteTag}`}
                        color={stObj?.needs_configuration ? 'warning' : 'success'}
                      />
                    );
                  })
                ) : (
                  <Chip
                    label="No state detected yet — upload W-2/payslip or set state in Settings"
                    size="small"
                    variant="outlined"
                  />
                )}
              </Stack>
            ) : null}

            {/* Expandable Jurisdiction Summary Cards */}
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: '1fr', md: 'repeat(2, 1fr)' },
                gap: 2,
              }}
            >
              {(() => {
                const fedBadge = formatBalanceBadge(federal?.balance_due_cents);
                return (
                  <ExpandableSummaryCard
                    title="Federal (Form 1040)"
                    badgeText={fedBadge.text}
                    badgeColor={mapBalanceBadgeColor(fedBadge.className)}
                    coveragePct={computeCoveragePercent(
                      federal?.withheld_cents,
                      federal?.total_tax_cents,
                    )}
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
                      {
                        label: 'Taxable Income',
                        value: formatCurrency(federal?.taxable_income_cents),
                      },
                      {
                        label: 'Ordinary Income Tax',
                        value: formatCurrency(federal?.ordinary_tax_cents),
                      },
                      {
                        label: 'LTCG / Qual. Div Tax',
                        value: formatCurrency(federal?.ltcg_tax_cents),
                      },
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
                );
              })()}

              {activeStatesList.map((stCode) => {
                if (stCode === 'CA' && california) {
                  const caBadge = formatBalanceBadge(california.balance_due_cents);
                  return (
                    <ExpandableSummaryCard
                      key="CA"
                      title="California (FTB Form 540)"
                      badgeText={caBadge.text}
                      badgeColor={mapBalanceBadgeColor(caBadge.className)}
                      coveragePct={computeCoveragePercent(
                        california.withheld_cents,
                        california.total_tax_cents,
                      )}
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
                  const nyBadge = formatBalanceBadge(newYork.balance_due_cents);
                  return (
                    <ExpandableSummaryCard
                      key="NY"
                      title="New York (IT-203 Non-Resident)"
                      badgeText={nyBadge.text}
                      badgeColor={mapBalanceBadgeColor(nyBadge.className)}
                      coveragePct={computeCoveragePercent(
                        newYork.withheld_cents,
                        newYork.total_tax_cents,
                      )}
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
                const stDue = Number(stData.balance_due_cents || 0);
                const stBadge = formatBalanceBadge(stDue);
                const badgeLabel = !stData.has_income_tax
                  ? 'No Income Tax ($0)'
                  : stData.needs_configuration
                    ? `Est: ${formatCurrency(stDue, { showSign: true })}`
                    : stBadge.text;
                const badgeColor: ChipProps['color'] = !stData.has_income_tax
                  ? 'success'
                  : stData.needs_configuration
                    ? 'warning'
                    : mapBalanceBadgeColor(stBadge.className);
                return (
                  <ExpandableSummaryCard
                    key={stCode}
                    title={`${stData.state_name || stCode} (${stCode} · ${roleLabel})`}
                    badgeText={badgeLabel}
                    badgeColor={badgeColor}
                    coveragePct={
                      stData.has_income_tax
                        ? computeCoveragePercent(stData.withheld_cents, stData.total_tax_cents)
                        : undefined
                    }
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
                      {
                        label: 'Taxable Income',
                        value: formatCurrency(stData.taxable_income_cents),
                      },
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
                badgeColor="info"
                expanded={Boolean(expandedCards.payroll)}
                onToggle={() => toggleSummaryCard('payroll')}
                headlineRows={[
                  {
                    label: 'Total OASDI Tax',
                    value: formatCurrency(payroll?.total_oasdi_tax_cents),
                  },
                  {
                    label: 'OASDI Withheld',
                    value: formatCurrency(payroll?.oasdi_withheld_cents),
                  },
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
            </Box>
          </Stack>
        ) : null
      ) : null}

      {/* SUB-TAB 2: QUARTERLY & DIRECT PAYMENTS */}
      {overviewSubTab === 'quarterly' ? (
        <Stack spacing={2.5}>
          {quarterly ? (
            <Card component="section" aria-label="Quarterly estimated tax plan">
              <CardContent sx={{ p: { xs: 2, sm: 2.5 } }}>
                <Stack spacing={2.5}>
                  <SectionHeader
                    kicker="Quarterly Estimated Taxes"
                    title={`Safe Harbor vs. Projected Actual (as of ${quarterly.as_of_date})`}
                    action={
                      <>
                        <ToggleButtonGroup
                          exclusive
                          size="small"
                          value={quarterlyDensity}
                          onChange={(_event, nextDensity: QuarterlyDensity | null) => {
                            if (nextDensity) {
                              handleSwitchDensity(nextDensity);
                            }
                          }}
                          aria-label="Quarterly view density"
                          sx={{ maxWidth: '100%', overflowX: 'auto' }}
                        >
                          <ToggleButton value="simple" data-testid="qtr-density-simple">
                            Simple Cards
                          </ToggleButton>
                          <ToggleButton value="full" data-testid="qtr-density-full">
                            Full Accounting Table
                          </ToggleButton>
                        </ToggleButtonGroup>

                        <ToggleButtonGroup
                          exclusive
                          size="small"
                          value={quarterlyViewMode}
                          onChange={(_event, nextMode: QuarterlyViewMode | null) => {
                            if (nextMode) {
                              setQuarterlyViewMode(nextMode);
                            }
                          }}
                          aria-label="Quarterly comparison view"
                          sx={{ maxWidth: '100%', overflowX: 'auto' }}
                        >
                          <ToggleButton value="safe_harbor">Safe Harbor</ToggleButton>
                          <ToggleButton value="projected_actual">Projected Actual</ToggleButton>
                          {quarterlyDensity === 'full' ? (
                            <ToggleButton value="side_by_side">Side-by-Side</ToggleButton>
                          ) : null}
                        </ToggleButtonGroup>
                      </>
                    }
                  />

                  <Stack
                    direction="row"
                    spacing={1}
                    useFlexGap
                    role="tablist"
                    aria-label="Quarterly jurisdiction selector"
                    sx={{ flexWrap: 'wrap' }}
                  >
                    {jurisdictionMetaList.map(({ key, label, defaultWeights }) => {
                      const jur = quarterly.jurisdictions?.[key];
                      if (!jur) {
                        return null;
                      }
                      const weightsLabel = formatWeightsLabel(
                        jur.quarterly_weights,
                        defaultWeights,
                      );
                      const selected = activeQuarterlyJur === key;
                      return (
                        <Chip
                          key={key}
                          label={`${label} (${weightsLabel})`}
                          role="tab"
                          aria-selected={selected}
                          color={selected ? 'primary' : 'default'}
                          variant={selected ? 'filled' : 'outlined'}
                          onClick={() => setActiveQuarterlyJur(key)}
                        />
                      );
                    })}
                    <Chip
                      label="All Jurisdictions"
                      role="tab"
                      aria-selected={activeQuarterlyJur === 'all'}
                      color={activeQuarterlyJur === 'all' ? 'primary' : 'default'}
                      variant={activeQuarterlyJur === 'all' ? 'filled' : 'outlined'}
                      onClick={() => setActiveQuarterlyJur('all')}
                    />
                  </Stack>

                  {quarterly.prior_year_missing ? (
                    <Alert severity="warning" role="status">
                      Prior-year return unconfirmed — Safe Harbor defaults to 90% current year
                    </Alert>
                  ) : null}

                  {quarterly.ca_high_income_rule_applied ? (
                    <Alert severity="warning" role="status">
                      CA $1M+ AGI rule active — 110% prior-year disabled
                    </Alert>
                  ) : null}

                  {(() => {
                    const selectedJurMeta =
                      activeQuarterlyJur === 'all'
                        ? null
                        : jurisdictionMetaList.find((j) => j.key === activeQuarterlyJur) || null;
                    const selectedJur =
                      activeQuarterlyJur === 'all'
                        ? null
                        : quarterly.jurisdictions?.[activeQuarterlyJur] || null;
                    const jurPenalty = selectedJur?.penalty_estimate || null;
                    const combinedPenalty = quarterly.penalty_summary || null;

                    if (selectedJur && jurPenalty) {
                      if (jurPenalty.is_exempt) {
                        return (
                          <Alert
                            severity="success"
                            role="status"
                            data-testid="quarterly-penalty-savings"
                          >
                            <strong>{selectedJurMeta?.label || selectedJur.state_name}:</strong> No
                            underpayment penalty expected ({jurPenalty.exempt_reason || 'exempt'}).
                          </Alert>
                        );
                      }
                      return (
                        <Box
                          data-testid="quarterly-penalty-savings"
                          sx={{
                            display: 'grid',
                            gridTemplateColumns: {
                              xs: '1fr',
                              sm: 'repeat(2, 1fr)',
                              lg: 'repeat(4, 1fr)',
                            },
                            gap: 2,
                          }}
                        >
                          <KpiCard
                            label="Penalty Saved by Paying Dues"
                            value={formatCurrency(jurPenalty.penalty_saved_by_paying_dues_cents)}
                            highlight
                            valueColor="success"
                            hint={`${formatPercent(jurPenalty.annual_rate, {
                              digits: 1,
                              isFraction: true,
                            })} APR vs. waiting until ${jurPenalty.filing_due_date}`}
                          />
                          <KpiCard
                            label="Already Avoided (Paid)"
                            value={formatCurrency(jurPenalty.already_avoided_by_payments_cents)}
                            hint="Saved by estimated payments already made"
                          />
                          <KpiCard
                            label="Already Accrued (Past Due)"
                            value={formatCurrency(jurPenalty.penalty_accrued_to_date_cents)}
                            valueColor={
                              Number(jurPenalty.penalty_accrued_to_date_cents || 0) > 0
                                ? 'warning'
                                : 'default'
                            }
                            hint={`Accrued through ${quarterly.as_of_date} on late/unpaid dues`}
                          />
                          <KpiCard
                            label="Est. Penalty If Unpaid"
                            value={formatCurrency(jurPenalty.penalty_if_unpaid_until_filing_cents)}
                            valueColor={
                              Number(jurPenalty.penalty_if_unpaid_until_filing_cents || 0) > 0
                                ? 'error'
                                : 'default'
                            }
                            hint={`Total through ${jurPenalty.filing_due_date} if remaining dues wait`}
                          />
                        </Box>
                      );
                    }

                    if (combinedPenalty) {
                      return (
                        <Box
                          data-testid="quarterly-penalty-savings"
                          sx={{
                            display: 'grid',
                            gridTemplateColumns: {
                              xs: '1fr',
                              sm: 'repeat(2, 1fr)',
                              lg: 'repeat(4, 1fr)',
                            },
                            gap: 2,
                          }}
                        >
                          <KpiCard
                            label="Total Penalty Saved by Paying Dues"
                            value={formatCurrency(combinedPenalty.total_penalty_saved_cents)}
                            highlight
                            valueColor="success"
                            hint={`All active jurisdictions vs. waiting until ${combinedPenalty.filing_due_date}`}
                          />
                          <KpiCard
                            label="Already Avoided (Paid)"
                            value={formatCurrency(combinedPenalty.total_already_avoided_cents)}
                            hint="Saved by estimated payments already made"
                          />
                          <KpiCard
                            label="Already Accrued (Past Due)"
                            value={formatCurrency(combinedPenalty.total_penalty_accrued_cents)}
                            valueColor={
                              Number(combinedPenalty.total_penalty_accrued_cents || 0) > 0
                                ? 'warning'
                                : 'default'
                            }
                            hint={`Accrued through ${quarterly.as_of_date}`}
                          />
                          <KpiCard
                            label="Est. Penalty If Unpaid"
                            value={formatCurrency(combinedPenalty.total_penalty_if_unpaid_cents)}
                            valueColor={
                              Number(combinedPenalty.total_penalty_if_unpaid_cents || 0) > 0
                                ? 'error'
                                : 'default'
                            }
                            hint={`Basis: ${
                              combinedPenalty.basis === 'schedule_ai'
                                ? 'Schedule AI'
                                : 'Safe Harbor'
                            }`}
                          />
                        </Box>
                      );
                    }

                    return null;
                  })()}

                  {quarterlyDensity === 'simple' && quarterly.schedule_ai_enabled ? (
                    <Alert
                      severity="info"
                      role="status"
                      action={
                        <Button
                          type="button"
                          color="inherit"
                          size="small"
                          variant="outlined"
                          onClick={() => handleSwitchDensity('full')}
                        >
                          View Schedule AI Table
                        </Button>
                      }
                    >
                      Schedule AI annualization is active for {effectiveYear}.
                    </Alert>
                  ) : null}

                  <Stack spacing={2.5}>
                    {jurisdictionMetaList
                      .filter(
                        ({ key }) => activeQuarterlyJur === 'all' || activeQuarterlyJur === key,
                      )
                      .map(({ key, label, defaultWeights }) => {
                        const jur = quarterly.jurisdictions?.[key];
                        if (!jur) {
                          return null;
                        }
                        const weightsLabel = formatWeightsLabel(
                          jur.quarterly_weights,
                          defaultWeights,
                        );
                        const activePlan =
                          quarterlyViewMode === 'projected_actual'
                            ? jur.projected_actual
                            : jur.safe_harbor;
                        const showSafeHarbor =
                          quarterlyViewMode === 'side_by_side' ||
                          quarterlyViewMode === 'safe_harbor';
                        const showProjected =
                          quarterlyViewMode === 'side_by_side' ||
                          quarterlyViewMode === 'projected_actual';
                        const schedAiQuarters = Array.isArray(jur.schedule_ai?.quarters)
                          ? jur.schedule_ai.quarters
                          : [];

                        if (quarterlyDensity === 'simple') {
                          const quarters = Array.isArray(activePlan?.quarters)
                            ? activePlan.quarters
                            : [];
                          return (
                            <Card key={key}>
                              <Box
                                sx={{
                                  px: 2,
                                  py: 1.5,
                                  borderBottom: 1,
                                  borderColor: 'divider',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  flexWrap: 'wrap',
                                  gap: 1,
                                }}
                              >
                                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                                  {label} ({weightsLabel}) ·{' '}
                                  {formatRuleLabel(activePlan?.rule_used)}
                                </Typography>
                                <Typography
                                  variant="caption"
                                  color="text.secondary"
                                  className="mono-value"
                                >
                                  Target: {formatCurrency(activePlan?.annual_target_cents)} |
                                  Withheld: {formatCurrency(jur.withheld_cents)} | Direct Paid:{' '}
                                  {formatCurrency(jur.direct_payments_total_cents)}
                                </Typography>
                              </Box>

                              <Box
                                className="quarterly-cards-grid"
                                sx={{
                                  p: 2,
                                  display: 'grid',
                                  gridTemplateColumns: {
                                    xs: '1fr',
                                    sm: 'repeat(2, 1fr)',
                                    md: 'repeat(4, 1fr)',
                                  },
                                  gap: 2,
                                }}
                              >
                                {quarters.length === 0 ? (
                                  <Typography variant="body2" color="text.secondary">
                                    No quarterly installments calculated for {label}.
                                  </Typography>
                                ) : (
                                  quarters.map((q) => {
                                    const statusMeta = getQuarterStatusMeta(q.status);
                                    const shortfall = Number(q.cumulative_shortfall_cents || 0);
                                    const penaltySaved = Number(q.penalty_saved_cents || 0);
                                    const penaltyAccrued = Number(q.penalty_accrued_cents || 0);
                                    const backfillNote = formatBackfillNote(q);
                                    const appliedToPrior = Number(
                                      q.backfill_applied_to_prior_cents || 0,
                                    );
                                    const hasAction = shortfall > 0;

                                    return (
                                      <Card
                                        key={q.quarter}
                                        component="article"
                                        sx={
                                          hasAction
                                            ? {
                                                borderColor: 'warning.main',
                                                display: 'flex',
                                                flexDirection: 'column',
                                              }
                                            : { display: 'flex', flexDirection: 'column' }
                                        }
                                      >
                                        <CardContent
                                          sx={{
                                            p: 2,
                                            '&:last-child': { pb: 2 },
                                            flexGrow: 1,
                                            display: 'flex',
                                            flexDirection: 'column',
                                            gap: 1.25,
                                          }}
                                        >
                                          <Box
                                            sx={{
                                              display: 'flex',
                                              alignItems: 'center',
                                              justifyContent: 'space-between',
                                              gap: 1,
                                            }}
                                          >
                                            <Typography
                                              variant="subtitle1"
                                              sx={{ fontWeight: 700 }}
                                            >
                                              Q{q.quarter}
                                            </Typography>
                                            <StatusChip
                                              label={statusMeta.label}
                                              color={statusMeta.color}
                                            />
                                          </Box>

                                          <Typography
                                            variant="caption"
                                            color="text.secondary"
                                            className="mono-value"
                                          >
                                            Due {q.due_date}
                                          </Typography>

                                          <Stack spacing={0.5} sx={{ mt: 0.5 }}>
                                            <Box
                                              sx={{
                                                display: 'flex',
                                                justifyContent: 'space-between',
                                                gap: 1,
                                              }}
                                            >
                                              <Typography variant="body2" color="text.secondary">
                                                Required
                                              </Typography>
                                              <Typography variant="body2" className="mono-value">
                                                {formatCurrency(q.required_cumulative_cents)}
                                              </Typography>
                                            </Box>
                                            <Box
                                              sx={{
                                                display: 'flex',
                                                justifyContent: 'space-between',
                                                gap: 1,
                                              }}
                                            >
                                              <Typography variant="body2" color="text.secondary">
                                                Credited
                                              </Typography>
                                              <Typography variant="body2" className="mono-value">
                                                {formatCurrency(q.credited_cumulative_cents)}
                                              </Typography>
                                            </Box>
                                            <Box
                                              sx={{
                                                display: 'flex',
                                                justifyContent: 'space-between',
                                                gap: 1,
                                              }}
                                            >
                                              <Typography variant="body2" sx={{ fontWeight: 700 }}>
                                                Shortfall
                                              </Typography>
                                              <Typography
                                                variant="body2"
                                                className="mono-value"
                                                sx={{
                                                  fontWeight: 700,
                                                  color:
                                                    shortfall > 0 ? 'warning.main' : 'text.primary',
                                                }}
                                              >
                                                {formatCurrency(shortfall)}
                                              </Typography>
                                            </Box>
                                            {penaltySaved > 0 ? (
                                              <Box
                                                data-testid={`quarter-penalty-saved-${q.quarter}`}
                                                sx={{
                                                  display: 'flex',
                                                  justifyContent: 'space-between',
                                                  gap: 1,
                                                }}
                                              >
                                                <Typography variant="body2" color="text.secondary">
                                                  Penalty Saved
                                                </Typography>
                                                <Typography
                                                  variant="body2"
                                                  className="mono-value"
                                                  sx={{ fontWeight: 700, color: 'success.main' }}
                                                >
                                                  {formatCurrency(penaltySaved)}
                                                  {q.penalty_days_saved
                                                    ? ` (${q.penalty_days_saved}d)`
                                                    : ''}
                                                </Typography>
                                              </Box>
                                            ) : null}
                                          </Stack>

                                          {penaltyAccrued > 0 ? (
                                            <Typography variant="caption" color="warning.main">
                                              Est. accrued to date: {formatCurrency(penaltyAccrued)}
                                            </Typography>
                                          ) : null}

                                          {backfillNote ? (
                                            <Typography
                                              variant="caption"
                                              color="info.main"
                                              data-testid={`quarter-backfill-note-${q.quarter}`}
                                            >
                                              {backfillNote}
                                            </Typography>
                                          ) : null}

                                          {appliedToPrior > 0 ? (
                                            <Typography variant="caption" color="text.secondary">
                                              {formatCurrency(appliedToPrior)} excess applied to
                                              prior shortfall
                                            </Typography>
                                          ) : null}

                                          {hasAction ? (
                                            <Box sx={{ mt: 'auto', pt: 1 }}>
                                              <Button
                                                type="button"
                                                data-testid={`record-q-payment-${q.quarter}`}
                                                variant="contained"
                                                size="small"
                                                fullWidth
                                                onClick={() =>
                                                  setPaymentModalPrefill({
                                                    jurisdiction: key,
                                                    quarter: q.quarter,
                                                    amountCents: shortfall,
                                                  })
                                                }
                                              >
                                                Record Q{q.quarter} Payment
                                              </Button>
                                            </Box>
                                          ) : null}
                                        </CardContent>
                                      </Card>
                                    );
                                  })
                                )}
                              </Box>
                            </Card>
                          );
                        }

                        return (
                          <Card key={key}>
                            <Box
                              sx={{
                                px: 2,
                                py: 1.5,
                                borderBottom: 1,
                                borderColor: 'divider',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                flexWrap: 'wrap',
                                gap: 1,
                              }}
                            >
                              <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                                {label} ({weightsLabel})
                              </Typography>
                              <Typography
                                variant="caption"
                                color="text.secondary"
                                className="mono-value"
                              >
                                Current Tax: {formatCurrency(jur.current_total_tax_cents)} |
                                Withheld: {formatCurrency(jur.withheld_cents)} | Direct Paid:{' '}
                                {formatCurrency(jur.direct_payments_total_cents)}
                              </Typography>
                            </Box>

                            <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
                              <Stack spacing={2.5}>
                                <Box
                                  sx={{
                                    display: 'grid',
                                    gridTemplateColumns:
                                      quarterlyViewMode === 'side_by_side'
                                        ? { xs: '1fr', xl: 'repeat(2, 1fr)' }
                                        : '1fr',
                                    gap: 2,
                                  }}
                                >
                                  {showSafeHarbor ? (
                                    <ModePlanBlock title="Safe Harbor" plan={jur.safe_harbor} />
                                  ) : null}
                                  {showProjected ? (
                                    <ModePlanBlock
                                      title="Projected Actual"
                                      plan={jur.projected_actual}
                                    />
                                  ) : null}
                                </Box>

                                {quarterly.schedule_ai_enabled && jur.schedule_ai ? (
                                  <Stack spacing={1.5}>
                                    <Box
                                      sx={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        flexWrap: 'wrap',
                                        gap: 1,
                                      }}
                                    >
                                      <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                                        Schedule AI Annualized Installment Method
                                      </Typography>
                                      {!jur.schedule_ai.has_dated_events ? (
                                        <Chip
                                          label="No dated income events — mirrors Safe Harbor"
                                          size="small"
                                          variant="outlined"
                                        />
                                      ) : null}
                                    </Box>

                                    <ResponsiveTableBox>
                                      <Table size="small">
                                        <TableHead>
                                          <TableRow>
                                            <TableCell>Quarter</TableCell>
                                            <TableCell>Period</TableCell>
                                            <TableCell>Factor</TableCell>
                                            <TableCell align="right">Annualized AGI</TableCell>
                                            <TableCell align="right">Annualized Tax</TableCell>
                                            <TableCell align="right">Ann. Cum</TableCell>
                                            <TableCell align="right">Effective Cum</TableCell>
                                            <TableCell align="right">Credited Cum</TableCell>
                                            <TableCell align="right">Shortfall</TableCell>
                                            <TableCell align="right">Penalty Saved</TableCell>
                                          </TableRow>
                                        </TableHead>
                                        <TableBody>
                                          {schedAiQuarters.map((sq) => (
                                            <TableRow key={sq.quarter} hover>
                                              <TableCell sx={{ fontWeight: 600 }}>
                                                Q{sq.quarter}
                                              </TableCell>
                                              <TableCell
                                                className="mono-value"
                                                sx={{ whiteSpace: 'nowrap' }}
                                              >
                                                {sq.period_start} to {sq.period_end}
                                              </TableCell>
                                              <TableCell className="mono-value">
                                                {sq.annualization_factor}x
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(sq.annualized_agi_cents)}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(sq.annualized_total_tax_cents)}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(sq.annualized_cumulative_cents)}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(sq.effective_cumulative_cents)}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(sq.credited_cumulative_cents)}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                <Box>
                                                  {formatCurrency(sq.cumulative_shortfall_cents)}
                                                </Box>
                                                {Number(sq.backfilled_cents || 0) > 0 ? (
                                                  <Typography
                                                    variant="caption"
                                                    color="text.secondary"
                                                    className="mono-value"
                                                    sx={{ display: 'block' }}
                                                  >
                                                    -{formatCurrency(sq.backfilled_cents)}{' '}
                                                    backfilled
                                                  </Typography>
                                                ) : null}
                                              </TableCell>
                                              <TableCell
                                                align="right"
                                                className="mono-value"
                                                sx={{ fontWeight: 600, color: 'success.main' }}
                                              >
                                                {formatCurrency(sq.penalty_saved_cents ?? 0)}
                                              </TableCell>
                                            </TableRow>
                                          ))}
                                        </TableBody>
                                      </Table>
                                    </ResponsiveTableBox>
                                  </Stack>
                                ) : null}
                              </Stack>
                            </CardContent>
                          </Card>
                        );
                      })}
                  </Stack>
                </Stack>
              </CardContent>
            </Card>
          ) : null}

          {/* Direct Estimated Payments Ledger */}
          <Card component="section" aria-label="Estimated direct tax payments">
            <CardContent sx={{ p: { xs: 2, sm: 2.5 } }}>
              <Stack spacing={2}>
                <SectionHeader
                  kicker="Direct Payments"
                  title={`Estimated Tax Payments (${effectiveYear})`}
                  action={
                    <Button
                      type="button"
                      variant="contained"
                      size="small"
                      startIcon={<AddIcon fontSize="small" />}
                      onClick={() =>
                        setPaymentModalPrefill({
                          jurisdiction:
                            activeQuarterlyJur !== 'all' ? activeQuarterlyJur : 'federal',
                          quarter: null,
                          amountCents: null,
                        })
                      }
                    >
                      Record Payment
                    </Button>
                  }
                />

                {pmtError ? (
                  <Alert severity="error" role="alert" onClose={() => setPmtError('')}>
                    {pmtError}
                  </Alert>
                ) : null}

                {estimatedPayments.length === 0 ? (
                  <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                    No direct estimated tax payments recorded for {effectiveYear}.
                  </Typography>
                ) : (
                  <ResponsiveTableBox>
                    <Table size="small">
                      <TableHead>
                        <TableRow>
                          <TableCell>Jurisdiction</TableCell>
                          <TableCell>Payment Date</TableCell>
                          <TableCell>Quarter</TableCell>
                          <TableCell align="right">Amount</TableCell>
                          <TableCell>Notes</TableCell>
                          <TableCell>Actions</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {estimatedPayments.map((pmt) => {
                          const isConfirming = confirmDeleteId === pmt.id;
                          const isDeleting = deletingId === pmt.id;
                          const jurLabel =
                            jurisdictionMetaList.find((j) => j.key === pmt.jurisdiction)?.label ||
                            pmt.jurisdiction;

                          return (
                            <TableRow key={pmt.id} hover>
                              <TableCell>{jurLabel}</TableCell>
                              <TableCell className="mono-value">{pmt.payment_date}</TableCell>
                              <TableCell className="mono-value">
                                {pmt.quarter ? `Q${pmt.quarter}` : 'Auto'}
                              </TableCell>
                              <TableCell align="right" className="mono-value">
                                {formatCurrency(pmt.amount_cents)}
                              </TableCell>
                              <TableCell>{pmt.notes || '—'}</TableCell>
                              <TableCell sx={{ whiteSpace: 'nowrap' }}>
                                {isConfirming ? (
                                  <Stack direction="row" spacing={1}>
                                    <Button
                                      type="button"
                                      variant="contained"
                                      color="error"
                                      size="small"
                                      onClick={() => handleDeletePayment(pmt.id)}
                                      disabled={isDeleting}
                                    >
                                      {isDeleting ? 'Deleting...' : 'Confirm Delete'}
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="text"
                                      size="small"
                                      onClick={() => setConfirmDeleteId(null)}
                                      disabled={isDeleting}
                                    >
                                      Cancel
                                    </Button>
                                  </Stack>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="text"
                                    color="error"
                                    size="small"
                                    startIcon={<DeleteOutlinedIcon fontSize="small" />}
                                    onClick={() => setConfirmDeleteId(pmt.id)}
                                  >
                                    Delete
                                  </Button>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </ResponsiveTableBox>
                )}
              </Stack>
            </CardContent>
          </Card>
        </Stack>
      ) : null}

      {/* SUB-TAB 3: WATERFALL */}
      {overviewSubTab === 'waterfall' ? (
        <WaterfallSection
          waterfall={waterfall}
          loading={loadingWaterfall}
          filterMode={waterfallFilterMode}
          onFilterModeChange={setWaterfallFilterMode}
          onInspectItem={onInspectItem}
          onOpenDocument={onOpenDocument}
          onItemConfirmed={handleRefreshAll}
        />
      ) : null}

      <EstimatedPaymentModal
        isOpen={paymentModalPrefill !== null}
        taxYear={effectiveYear}
        jurisdictions={paymentModalJurisdictions}
        initialJurisdiction={paymentModalPrefill?.jurisdiction}
        initialQuarter={paymentModalPrefill?.quarter}
        initialAmountCents={paymentModalPrefill?.amountCents}
        onClose={() => setPaymentModalPrefill(null)}
        onSaved={loadSummary}
      />
    </Stack>
  );
}
