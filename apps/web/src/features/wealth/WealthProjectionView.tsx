import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import RestartAltIcon from '@mui/icons-material/RestartAlt';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import Paper from '@mui/material/Paper';
import Slider from '@mui/material/Slider';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import {
  computeWealthProjectionSeries,
  type WealthExpenseMode,
  type WealthOwnerScope,
  type WealthProjectionResponse,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getErrorMessage,
  getWealthProjection,
  isUnauthorizedError,
  type OwnerLabels,
} from '../../api/client';
import { ResponsiveTableBox } from '../../shared/components/UiPrimitives';
import { formatCurrency, formatDollarsInput, parseDollarsToCents } from '../../shared/formatters';
import { formatCompactCurrency } from './wealth-helpers';
import ImportVestingPdfModal from '../rsu/ImportVestingPdfModal';
import WealthProjectionChart from './WealthProjectionChart';

export interface WealthProjectionViewProps {
  owner: WealthOwnerScope;
  includeHalfJoint: boolean;
  deductCardsFromAccessible: boolean;
  ownerLabels: OwnerLabels;
  onUnauthorized?: () => void;
}

export default function WealthProjectionView({
  owner,
  includeHalfJoint,
  deductCardsFromAccessible,
  ownerLabels,
  onUnauthorized,
}: WealthProjectionViewProps) {
  const [baseline, setBaseline] = useState<WealthProjectionResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<'stacked' | 'accessible'>('stacked');
  const [annualNetPaycheckInput, setAnnualNetPaycheckInput] = useState('0');
  const [annualRetContribInput, setAnnualRetContribInput] = useState('0');
  const [rsuMultiplierPct, setRsuMultiplierPct] = useState(100);
  const [expectedReturnPct, setExpectedReturnPct] = useState(6);
  const [salaryGrowthPct, setSalaryGrowthPct] = useState(0);
  const [expenseMode, setExpenseMode] = useState<WealthExpenseMode>('off');
  const [customMonthlyExpInput, setCustomMonthlyExpInput] = useState('0');

  const [reloadNonce, setReloadNonce] = useState(0);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const reqRef = useRef(0);

  const applyBaselineToControls = useCallback((res: WealthProjectionResponse) => {
    setAnnualNetPaycheckInput(
      formatDollarsInput(res.paycheck_provenance.auto_annual_net_paycheck_cents),
    );
    setAnnualRetContribInput(
      formatDollarsInput(res.paycheck_provenance.auto_annual_retirement_contrib_cents),
    );
    setRsuMultiplierPct(res.assumptions.rsu_price_multiplier_pct);
    setExpectedReturnPct(res.assumptions.expected_annual_return_pct);
    setSalaryGrowthPct(res.assumptions.salary_growth_pct);
    setExpenseMode(res.assumptions.expense_mode);
    setCustomMonthlyExpInput(
      formatDollarsInput(res.expense_provenance.estimated_monthly_expense_cents),
    );
  }, []);

  useEffect(() => {
    let active = true;
    const reqId = ++reqRef.current;

    const run = async () => {
      try {
        const res = await getWealthProjection({
          owner,
          include_half_joint: includeHalfJoint,
          deduct_cards_from_accessible: deductCardsFromAccessible,
          horizon_years: 4,
        });
        if (!active || reqId !== reqRef.current) return;
        setBaseline(res);
        setError(null);
        applyBaselineToControls(res);
      } catch (err: unknown) {
        if (!active || reqId !== reqRef.current) return;
        if (isUnauthorizedError(err)) {
          onUnauthorized?.();
          return;
        }
        setError(getErrorMessage(err, 'Failed to load 4-year wealth projection.'));
      } finally {
        if (active && reqId === reqRef.current) {
          setLoading(false);
        }
      }
    };

    run().catch(() => {
      // handled inside run
    });

    return () => {
      active = false;
    };
  }, [
    applyBaselineToControls,
    deductCardsFromAccessible,
    includeHalfJoint,
    onUnauthorized,
    owner,
    reloadNonce,
  ]);

  const parsedPaycheckCents = useMemo(() => {
    const cleaned = annualNetPaycheckInput.replaceAll('$', '').replaceAll(',', '').trim();
    if (!cleaned || !Number.isFinite(Number(cleaned))) return 0;
    return Math.max(0, parseDollarsToCents(cleaned));
  }, [annualNetPaycheckInput]);

  const parsedRetContribCents = useMemo(() => {
    const cleaned = annualRetContribInput.replaceAll('$', '').replaceAll(',', '').trim();
    if (!cleaned || !Number.isFinite(Number(cleaned))) return 0;
    return Math.max(0, parseDollarsToCents(cleaned));
  }, [annualRetContribInput]);

  const effectiveMonthlyExpenseCents = useMemo(() => {
    if (expenseMode === 'off') return 0;
    if (expenseMode === 'history') {
      return baseline?.expense_provenance.estimated_monthly_expense_cents ?? 0;
    }
    const cleaned = customMonthlyExpInput.replaceAll('$', '').replaceAll(',', '').trim();
    if (!cleaned || !Number.isFinite(Number(cleaned))) return 0;
    return Math.max(0, parseDollarsToCents(cleaned));
  }, [baseline, customMonthlyExpInput, expenseMode]);

  const computed = useMemo(() => {
    if (!baseline) return null;
    return computeWealthProjectionSeries({
      asOfDate: baseline.as_of_date,
      horizonYears: baseline.horizon_years,
      startingAccessibleCents: baseline.starting.accessible_cents,
      startingRetirementInvestableCents: baseline.starting.retirement_investable_cents,
      startingRealEstateOtherNetCents: baseline.starting.real_estate_other_net_cents,
      annualNetPaycheckCents: parsedPaycheckCents,
      annualRetirementContribCents: parsedRetContribCents,
      rsuPriceMultiplierPct: rsuMultiplierPct,
      expectedAnnualReturnPct: expectedReturnPct,
      salaryGrowthPct,
      expenseMode,
      monthlyExpenseCents: effectiveMonthlyExpenseCents,
      rsuScheduleBase: baseline.rsu_schedule_base,
      rsuBeyondHorizonAfterTaxCents: baseline.rsu_beyond_horizon_after_tax_cents,
    });
  }, [
    baseline,
    effectiveMonthlyExpenseCents,
    expectedReturnPct,
    expenseMode,
    parsedPaycheckCents,
    parsedRetContribCents,
    rsuMultiplierPct,
    salaryGrowthPct,
  ]);

  if (loading && !baseline) {
    return (
      <Paper sx={{ p: 4, textAlign: 'center' }} data-testid="wealth-projection-loading">
        <CircularProgress size={26} />
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
          Building 4-year wealth projection...
        </Typography>
      </Paper>
    );
  }

  if (error) {
    return (
      <Alert
        severity="error"
        action={
          <Button
            color="inherit"
            size="small"
            onClick={() => {
              setLoading(true);
              setError(null);
              setReloadNonce((n) => n + 1);
            }}
          >
            Retry
          </Button>
        }
      >
        {error}
      </Alert>
    );
  }

  if (!baseline || !computed) {
    return null;
  }

  const startPt = computed.points[0]!;
  const endPt = computed.points[computed.points.length - 1]!;
  const totalVestedRsuNetCents = computed.points
    .slice(1)
    .reduce((sum, pt) => sum + pt.vested_rsu_after_tax_cents, 0);

  const headlineStart =
    viewMode === 'accessible' ? startPt.accessible_end_cents : startPt.total_end_cents;
  const headlineEnd =
    viewMode === 'accessible' ? endPt.accessible_end_cents : endPt.total_end_cents;
  const headlineDelta = headlineEnd - headlineStart;

  const ownerScopeLabel =
    owner === 'overall'
      ? 'Overall Household'
      : `${ownerLabels[owner] || owner}${includeHalfJoint && (owner === 'user' || owner === 'spouse') ? ` + 50% ${ownerLabels.joint}` : ''}`;

  const showUnscheduledRsuCallout =
    baseline.rsu_unscheduled_simplefin_cents > 0 &&
    baseline.starting.unvested_rsu_after_tax_cents === 0;

  return (
    <Stack spacing={2} data-testid="wealth-projection-view" sx={{ minWidth: 0 }}>
      {importNotice ? (
        <Alert severity="success" onClose={() => setImportNotice(null)}>
          {importNotice}
        </Alert>
      ) : null}

      {showUnscheduledRsuCallout ? (
        <Alert
          severity="warning"
          data-testid="unscheduled-rsu-callout"
          action={
            <Button
              color="inherit"
              size="small"
              variant="outlined"
              startIcon={<CloudUploadIcon />}
              onClick={() => setImportModalOpen(true)}
              data-testid="unscheduled-rsu-upload-btn"
            >
              Upload Shareworks PDF
            </Button>
          }
        >
          <strong>{formatCurrency(baseline.rsu_unscheduled_simplefin_cents)}</strong> in unvested
          RSUs detected in synced Shareworks accounts, but no future vesting schedule is loaded.
          Upload a Shareworks Vesting Schedule or Account Summary PDF to include future vests in
          your {baseline.horizon_years}-year forecast.
        </Alert>
      ) : null}

      {computed.hasCashFlowDeficit ? (
        <Alert severity="warning" data-testid="wealth-projection-deficit-alert">
          Projected annual expenses exceed net take-home paychecks + vested RSUs in at least one
          year, driving projected Readily Accessible Wealth negative.
        </Alert>
      ) : null}

      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: {
            xs: 'minmax(0, 1fr)',
            lg: '340px minmax(0, 1fr)',
          },
          gap: 2,
          alignItems: 'start',
        }}
      >
        {/* Left Panel: Auto-Seeded Assumptions */}
        <Card sx={{ minWidth: 0 }}>
          <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
            <Stack spacing={2}>
              <Stack
                direction="row"
                spacing={1}
                sx={{ justifyContent: 'space-between', alignItems: 'center' }}
              >
                <Box>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                    Projection Inputs
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {ownerScopeLabel} · {baseline.horizon_years}Y horizon
                  </Typography>
                </Box>
                <Button
                  size="small"
                  variant="text"
                  startIcon={<RestartAltIcon />}
                  onClick={() => applyBaselineToControls(baseline)}
                >
                  Reset
                </Button>
              </Stack>

              <Divider />

              <TextField
                label="Annual Net Take-Home Paychecks ($)"
                size="small"
                value={annualNetPaycheckInput}
                onChange={(e) => setAnnualNetPaycheckInput(e.target.value)}
                helperText={
                  baseline.paycheck_provenance.has_data
                    ? `Auto-estimated from ${baseline.paycheck_provenance.payslip_count} payslip(s) (${baseline.paycheck_provenance.source_tax_year}) after modeled tax.`
                    : 'No payslips found yet — enter expected annual take-home pay.'
                }
                fullWidth
              />

              <TextField
                label="Annual 401(k) / HSA Contributions ($)"
                size="small"
                value={annualRetContribInput}
                onChange={(e) => setAnnualRetContribInput(e.target.value)}
                helperText="Employee contributions added to Retirement & HSA each year."
                fullWidth
              />

              <Box>
                <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                    RSU Stock Price Scenario
                  </Typography>
                  <Typography variant="caption" className="mono-value" sx={{ fontWeight: 700 }}>
                    {rsuMultiplierPct}%{rsuMultiplierPct === 100 ? ' (Current)' : ''}
                  </Typography>
                </Stack>
                <Slider
                  size="small"
                  min={50}
                  max={200}
                  step={5}
                  value={rsuMultiplierPct}
                  onChange={(_e, val) => setRsuMultiplierPct(Number(val))}
                  aria-label="RSU stock price scenario percent"
                />
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                  {formatCompactCurrency(totalVestedRsuNetCents)} after-tax RSUs vesting over{' '}
                  {baseline.horizon_years} years
                </Typography>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<CloudUploadIcon />}
                  onClick={() => setImportModalOpen(true)}
                  sx={{ mt: 1 }}
                  data-testid="projection-import-rsu-btn"
                >
                  Import Shareworks PDF
                </Button>
              </Box>

              <Box>
                <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                    Expected Annual Return (Investable)
                  </Typography>
                  <Typography variant="caption" className="mono-value" sx={{ fontWeight: 700 }}>
                    {expectedReturnPct.toFixed(1)}%
                  </Typography>
                </Stack>
                <Slider
                  size="small"
                  min={0}
                  max={12}
                  step={0.5}
                  value={expectedReturnPct}
                  onChange={(_e, val) => setExpectedReturnPct(Number(val))}
                  aria-label="Expected annual investment return percent"
                />
              </Box>

              <Box>
                <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                    Annual Salary Growth
                  </Typography>
                  <Typography variant="caption" className="mono-value" sx={{ fontWeight: 700 }}>
                    {salaryGrowthPct.toFixed(1)}%
                  </Typography>
                </Stack>
                <Slider
                  size="small"
                  min={0}
                  max={10}
                  step={0.5}
                  value={salaryGrowthPct}
                  onChange={(_e, val) => setSalaryGrowthPct(Number(val))}
                  aria-label="Annual salary growth percent"
                />
              </Box>

              <Divider />

              <Stack spacing={1}>
                <Typography variant="caption" sx={{ fontWeight: 700, textTransform: 'uppercase' }}>
                  Expenses Modeling (Optional)
                </Typography>
                <ToggleButtonGroup
                  size="small"
                  exclusive
                  fullWidth
                  value={expenseMode}
                  onChange={(_e, next: WealthExpenseMode | null) => {
                    if (next) setExpenseMode(next);
                  }}
                  aria-label="Expense modeling mode"
                >
                  <ToggleButton value="off" data-testid="proj-exp-off">
                    Off ($0)
                  </ToggleButton>
                  <ToggleButton
                    value="history"
                    disabled={!baseline.expense_provenance.has_history}
                    data-testid="proj-exp-history"
                  >
                    Tx History
                  </ToggleButton>
                  <ToggleButton value="custom" data-testid="proj-exp-custom">
                    Custom
                  </ToggleButton>
                </ToggleButtonGroup>

                {expenseMode === 'history' ? (
                  <Alert severity="info" sx={{ py: 0.75 }}>
                    <Stack spacing={0.5}>
                      <Typography variant="caption">
                        Using{' '}
                        <strong className="mono-value">
                          {formatCurrency(
                            baseline.expense_provenance.estimated_monthly_expense_cents,
                          )}
                          /mo
                        </strong>{' '}
                        from {baseline.expense_provenance.transaction_count} settled spending
                        outflow(s) across {baseline.expense_provenance.observed_days} days
                        (confidence: {baseline.expense_provenance.confidence}).
                      </Typography>
                      {(baseline.expense_provenance.excluded_count ?? 0) > 0 ||
                      (baseline.expense_provenance.refund_offset_cents ?? 0) > 0 ? (
                        <Typography variant="caption" color="text.secondary">
                          {(baseline.expense_provenance.excluded_count ?? 0) > 0
                            ? `Excluded ${baseline.expense_provenance.excluded_count} transfer, card-payment, investment, tax, or pending outflow(s)`
                            : ''}
                          {(baseline.expense_provenance.excluded_count ?? 0) > 0 &&
                          (baseline.expense_provenance.refund_offset_cents ?? 0) > 0
                            ? ' · '
                            : ''}
                          {(baseline.expense_provenance.refund_offset_cents ?? 0) > 0
                            ? `Netted ${formatCompactCurrency(baseline.expense_provenance.refund_offset_cents ?? 0)} in card refunds`
                            : ''}
                          .
                        </Typography>
                      ) : null}
                      {baseline.expense_provenance.top_merchants &&
                      baseline.expense_provenance.top_merchants.length > 0 ? (
                        <Box sx={{ pt: 0.25 }} data-testid="proj-exp-top-merchants">
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ fontWeight: 700, display: 'block' }}
                          >
                            Top included outflows ({baseline.expense_provenance.observed_days}d):
                          </Typography>
                          {baseline.expense_provenance.top_merchants.map((m) => (
                            <Stack
                              key={m.label}
                              direction="row"
                              spacing={1}
                              sx={{ justifyContent: 'space-between' }}
                            >
                              <Typography variant="caption" noWrap sx={{ maxWidth: 175 }}>
                                {m.label}
                                {m.count > 1 ? ` (${m.count}×)` : ''}
                              </Typography>
                              <Typography variant="caption" className="mono-value">
                                {formatCompactCurrency(m.total_cents)}
                              </Typography>
                            </Stack>
                          ))}
                        </Box>
                      ) : null}
                    </Stack>
                  </Alert>
                ) : expenseMode === 'custom' ? (
                  <TextField
                    label="Custom Monthly Expenses ($)"
                    size="small"
                    value={customMonthlyExpInput}
                    onChange={(e) => setCustomMonthlyExpInput(e.target.value)}
                    fullWidth
                  />
                ) : (
                  <Typography variant="caption" color="text.secondary">
                    {baseline.expense_provenance.has_history
                      ? 'Expenses excluded (showing gross accumulation). Switch to Tx History or Custom to subtract spending.'
                      : 'Need at least 14 days of synced non-transfer outflows for auto-estimation; choose Custom to enter monthly expenses.'}
                  </Typography>
                )}
              </Stack>
            </Stack>
          </CardContent>
        </Card>

        {/* Right Panel: KPIs + Stacked SVG Chart + Year-by-Year Table */}
        <Stack spacing={2} sx={{ minWidth: 0 }}>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1.5}
            sx={{ justifyContent: 'space-between', alignItems: { xs: 'flex-start', sm: 'center' } }}
          >
            <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
              <Chip
                label={`Real Estate / Long-Term Debt held flat (${formatCompactCurrency(baseline.starting.real_estate_other_net_cents)})`}
                variant="outlined"
                size="small"
              />
            </Stack>
            <ToggleButtonGroup
              size="small"
              exclusive
              value={viewMode}
              onChange={(_e, next: 'stacked' | 'accessible' | null) => {
                if (next) setViewMode(next);
              }}
              aria-label="Projection chart scope"
            >
              <ToggleButton value="stacked" data-testid="proj-view-stacked">
                Stacked (All + Unvested RSU)
              </ToggleButton>
              <ToggleButton value="accessible" data-testid="proj-view-accessible">
                Accessible Only
              </ToggleButton>
            </ToggleButtonGroup>
          </Stack>

          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: {
                xs: 'minmax(0, 1fr)',
                sm: 'repeat(3, minmax(0, 1fr))',
              },
              gap: 1.5,
            }}
          >
            <Card>
              <CardContent sx={{ p: 1.75, '&:last-child': { pb: 1.75 } }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  TODAY ({baseline.as_of_date})
                </Typography>
                <Typography variant="h5" className="mono-value" sx={{ fontWeight: 700, mt: 0.25 }}>
                  {formatCurrency(headlineStart)}
                </Typography>
                <Typography variant="caption" color="text.secondary" className="mono-value">
                  {viewMode === 'accessible'
                    ? `Total Owned: ${formatCompactCurrency(startPt.total_end_cents)}`
                    : `Accessible ${formatCompactCurrency(startPt.accessible_end_cents)} · Ret ${formatCompactCurrency(startPt.retirement_long_term_end_cents)}`}
                </Typography>
              </CardContent>
            </Card>

            <Card sx={{ borderColor: 'primary.main' }}>
              <CardContent sx={{ p: 1.75, '&:last-child': { pb: 1.75 } }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  PROJECTED +{baseline.horizon_years} YEARS ({endPt.label})
                </Typography>
                <Typography
                  variant="h5"
                  className="mono-value"
                  color="primary.main"
                  sx={{ fontWeight: 700, mt: 0.25 }}
                >
                  {formatCurrency(headlineEnd)}
                </Typography>
                <Typography variant="caption" color="text.secondary" className="mono-value">
                  {viewMode === 'accessible'
                    ? `Total Owned: ${formatCompactCurrency(endPt.total_end_cents)}`
                    : `Accessible ${formatCompactCurrency(endPt.accessible_end_cents)} · Ret ${formatCompactCurrency(endPt.retirement_long_term_end_cents)}`}
                </Typography>
              </CardContent>
            </Card>

            <Card>
              <CardContent sx={{ p: 1.75, '&:last-child': { pb: 1.75 } }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  {baseline.horizon_years}-YEAR NET GROWTH
                </Typography>
                <Typography
                  variant="h5"
                  className="mono-value"
                  sx={{
                    fontWeight: 700,
                    mt: 0.25,
                    color: headlineDelta >= 0 ? 'success.main' : 'error.main',
                  }}
                >
                  {formatCurrency(headlineDelta, { showSign: true })}
                </Typography>
                <Typography variant="caption" color="text.secondary" className="mono-value">
                  Includes +{formatCompactCurrency(totalVestedRsuNetCents)} net RSUs ·{' '}
                  {formatCompactCurrency(endPt.remaining_unvested_rsu_after_tax_cents)} unvested
                  left
                </Typography>
              </CardContent>
            </Card>
          </Box>

          <Card>
            <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
              <WealthProjectionChart points={computed.points} viewMode={viewMode} />
            </CardContent>
          </Card>

          <Card>
            <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
              <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 1.25 }}>
                Year-by-Year Breakdown
              </Typography>
              <ResponsiveTableBox>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Period</TableCell>
                      <TableCell align="right">+ Net Paychecks</TableCell>
                      <TableCell align="right">+ Vested RSUs (Net)</TableCell>
                      <TableCell align="right">− Expenses</TableCell>
                      <TableCell align="right">+ Inv. Growth</TableCell>
                      <TableCell align="right">Accessible End</TableCell>
                      <TableCell align="right">Total Owned End</TableCell>
                      <TableCell align="right">Unvested Left</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {computed.points.slice(1).map((pt) => (
                      <TableRow key={pt.year_index}>
                        <TableCell>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {pt.label}
                          </Typography>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            className="mono-value"
                          >
                            {pt.period_start} → {pt.period_end}
                          </Typography>
                        </TableCell>
                        <TableCell align="right" className="mono-value">
                          {formatCurrency(pt.net_paycheck_cents, { showSign: true })}
                        </TableCell>
                        <TableCell align="right" className="mono-value">
                          {formatCurrency(pt.vested_rsu_after_tax_cents, { showSign: true })}
                        </TableCell>
                        <TableCell align="right" className="mono-value">
                          {pt.expenses_cents > 0
                            ? `-${formatCurrency(pt.expenses_cents)}`
                            : '$0.00'}
                        </TableCell>
                        <TableCell align="right" className="mono-value">
                          {formatCurrency(pt.total_growth_cents, { showSign: true })}
                        </TableCell>
                        <TableCell align="right" className="mono-value">
                          <strong>{formatCurrency(pt.accessible_end_cents)}</strong>
                        </TableCell>
                        <TableCell align="right" className="mono-value">
                          <strong>{formatCurrency(pt.total_end_cents)}</strong>
                        </TableCell>
                        <TableCell align="right" className="mono-value">
                          {formatCurrency(pt.remaining_unvested_rsu_after_tax_cents)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </ResponsiveTableBox>
            </CardContent>
          </Card>
        </Stack>
      </Box>

      <ImportVestingPdfModal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        ownerLabels={ownerLabels}
        onUnauthorized={onUnauthorized}
        onImported={(res) => {
          setImportModalOpen(false);
          setImportNotice(
            `Imported ${res.imported_vests_count} projected vest${res.imported_vests_count === 1 ? '' : 's'} across ${res.imported_grants_count} grant${res.imported_grants_count === 1 ? '' : 's'} (${res.total_unvested_shares} shares).`,
          );
          setReloadNonce((n) => n + 1);
        }}
      />
    </Stack>
  );
}
