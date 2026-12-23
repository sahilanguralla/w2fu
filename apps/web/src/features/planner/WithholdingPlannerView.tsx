import CalculateIcon from '@mui/icons-material/Calculate';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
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
import type {
  RsuYearProjection,
  WithholdingPlanResponse,
  WithholdingRecommendation,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getErrorMessage,
  type OwnerLabels,
  runWithholdingPlan,
  type RunWithholdingPlanPayload,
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

const RULE_LABELS: Record<string, string> = {
  '110pct_prior': '110% of Prior-Year Tax',
  '100pct_prior': '100% of Prior-Year Tax',
  '90pct_current': '90% of Current-Year Tax',
  '100pct_current': '100% of Current-Year Tax ($0 April Balance)',
};

function formatRuleLabel(rule: string | null | undefined): string {
  if (!rule) {
    return '—';
  }
  return RULE_LABELS[rule] || rule;
}

function formatPayFrequency(periodsPerYear: number | null | undefined): string {
  const num = Number(periodsPerYear || 0);
  if (num === 24) {
    return '24/yr (Semi-Monthly)';
  }
  if (num === 12) {
    return '12/yr (Monthly)';
  }
  if (num > 0) {
    return `${num}/yr`;
  }
  return 'Unknown';
}

function formatElectionsSummary(elections: unknown): string[] {
  if (!elections) {
    return ['Not detected'];
  }
  if (typeof elections === 'string') {
    return [elections];
  }
  if (Array.isArray(elections)) {
    if (elections.length === 0) {
      return ['Not detected'];
    }
    return elections.map((entry: unknown) => {
      if (typeof entry === 'string') {
        return entry;
      }
      if (entry && typeof entry === 'object') {
        const parts = Object.entries(entry as Record<string, unknown>)
          .filter(([k, v]) => k !== 'page_number' && v !== '' && v !== null && v !== undefined)
          .map(([k, v]) => `${k}: ${String(v)}`);
        return parts.length > 0 ? parts.join(' · ') : 'Recorded';
      }
      return String(entry);
    });
  }
  if (typeof elections === 'object') {
    const parts = Object.entries(elections as Record<string, unknown>)
      .filter(([, v]) => v !== '' && v !== null && v !== undefined)
      .map(([k, v]) => `${k}: ${String(v)}`);
    return parts.length > 0 ? parts : ['Not detected'];
  }
  return [String(elections)];
}

type SplitStrategy = 'income_proportional' | 'user_only' | 'spouse_only' | '50_50';
type GoalView = 'safe_harbor' | 'zero_april' | 'both';

function computeSplitUserSharePct(
  strategy: SplitStrategy,
  userSalaryCents: number,
  spouseSalaryCents: number,
  rsuProjection: RsuYearProjection | undefined,
): string {
  if (strategy === 'user_only') {
    return '100';
  }
  if (strategy === 'spouse_only') {
    return '0';
  }
  if (strategy === '50_50') {
    return '50';
  }
  const userRsu = Number(rsuProjection?.user_gross_cents || 0);
  const spouseRsu = Number(rsuProjection?.spouse_gross_cents || 0);
  const userTotal = Math.max(0, userSalaryCents) + Math.max(0, userRsu);
  const spouseTotal = Math.max(0, spouseSalaryCents) + Math.max(0, spouseRsu);
  const combined = userTotal + spouseTotal;
  if (combined <= 0) {
    return '50';
  }
  return ((userTotal / combined) * 100).toFixed(2);
}

function legacyStateKey(code: string): string {
  if (code === 'CA') {
    return 'california';
  }
  if (code === 'NY') {
    return 'new_york';
  }
  return code;
}

interface JurisdictionTargetCardProps {
  title: string;
  jurisdiction: string;
  data: WithholdingRecommendation | undefined;
  paychecks?: { user: number; spouse: number };
  ownerLabels?: OwnerLabels;
}

function JurisdictionTargetCard({
  title,
  jurisdiction,
  data,
  paychecks,
  ownerLabels,
}: JurisdictionTargetCardProps) {
  if (!data) {
    return null;
  }
  const userChecks = Number(paychecks?.user || 24);
  const spouseChecks = Number(paychecks?.spouse || 12);
  const userName = ownerLabels?.user || 'Primary';
  const spouseName = ownerLabels?.spouse || 'Spouse';
  const hasRemainingGap = (data.remaining_gap_cents ?? 0) > 0;

  return (
    <Card>
      <CardHeader
        title={
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 1,
            }}
          >
            <Typography variant="subtitle1">{title}</Typography>
            <StatusChip label={formatRuleLabel(data.rule_used)} color="primary" />
          </Box>
        }
        sx={{ pb: 1 }}
      />
      <Divider />
      <CardContent>
        <Stack spacing={2}>
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: {
                xs: 'repeat(2, minmax(0, 1fr))',
                sm: 'repeat(3, minmax(0, 1fr))',
              },
              gap: 1.5,
            }}
          >
            <KpiCard label="Annual Target" value={formatCurrency(data.target_cents)} />
            <KpiCard
              label="Baseline Withheld"
              value={formatCurrency(data.baseline_withheld_cents)}
            />
            <KpiCard
              label="Projected Withheld"
              value={formatCurrency(data.projected_withheld_cents)}
            />
            <KpiCard label="Baseline Gap" value={formatCurrency(data.gap_cents)} />
            <KpiCard
              label="Remaining Gap"
              value={formatCurrency(data.remaining_gap_cents)}
              valueColor={hasRemainingGap ? 'warning' : 'success'}
            />
            <KpiCard label="Overwithheld" value={formatCurrency(data.overwithheld_cents)} />
          </Box>

          {jurisdiction === 'federal' ? (
            <Alert severity={hasRemainingGap ? 'info' : 'success'}>
              <Typography variant="subtitle2" gutterBottom>
                W-4 Step 4(c) Per-Check Target
              </Typography>
              <Typography variant="body2">
                {userName} ({userChecks}/yr):{' '}
                <Box component="strong" className="mono-value">
                  {formatCurrency(data.user_w4_step4c_per_check_cents)}
                </Box>
                /check · {spouseName} ({spouseChecks}/yr):{' '}
                <Box component="strong" className="mono-value">
                  {formatCurrency(data.spouse_w4_step4c_per_check_cents)}
                </Box>
                /check
              </Typography>
              {(data.configured_extra_withheld_cents ?? 0) > 0 ? (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ display: 'block', mt: 0.5 }}
                >
                  Additional beyond configured W-4 extra: {userName}{' '}
                  {formatCurrency(data.user_additional_per_check_cents)}/check · {spouseName}{' '}
                  {formatCurrency(data.spouse_additional_per_check_cents)}/check
                </Typography>
              ) : null}
            </Alert>
          ) : null}

          {jurisdiction === 'california' ? (
            <Alert severity={hasRemainingGap ? 'info' : 'success'}>
              <Typography variant="subtitle2" gutterBottom>
                CA DE-4 Extra Per-Check Target
              </Typography>
              <Typography variant="body2">
                {userName} ({userChecks}/yr):{' '}
                <Box component="strong" className="mono-value">
                  {formatCurrency(data.user_de4_extra_per_check_cents)}
                </Box>
                /check · {spouseName} ({spouseChecks}/yr):{' '}
                <Box component="strong" className="mono-value">
                  {formatCurrency(data.spouse_de4_extra_per_check_cents)}
                </Box>
                /check
              </Typography>
              {(data.configured_extra_withheld_cents ?? 0) > 0 ? (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ display: 'block', mt: 0.5 }}
                >
                  Additional beyond configured DE-4 extra: {userName}{' '}
                  {formatCurrency(data.user_additional_per_check_cents)}/check · {spouseName}{' '}
                  {formatCurrency(data.spouse_additional_per_check_cents)}/check
                </Typography>
              ) : null}
            </Alert>
          ) : null}

          {jurisdiction === 'new_york' ? (
            <Alert severity={hasRemainingGap ? 'warning' : 'success'}>
              <Typography variant="subtitle2" gutterBottom>
                NY Form IT-2105 Recommendation
              </Typography>
              <Typography variant="body2">
                {data.recommendation || 'No NY shortfall detected.'}
              </Typography>
            </Alert>
          ) : null}

          {jurisdiction !== 'federal' &&
          jurisdiction !== 'california' &&
          jurisdiction !== 'new_york' ? (
            <Alert severity={hasRemainingGap ? 'info' : 'success'}>
              <Typography variant="subtitle2" gutterBottom>
                {jurisdiction} State Target
              </Typography>
              <Typography variant="body2">
                {hasRemainingGap
                  ? data.recommendation ||
                    `Remaining gap: ${formatCurrency(data.remaining_gap_cents)}`
                  : 'No additional state withholding needed.'}
              </Typography>
            </Alert>
          ) : null}
        </Stack>
      </CardContent>
    </Card>
  );
}

export interface WithholdingPlannerViewProps {
  defaultTargetYear?: number;
  ownerLabels?: OwnerLabels;
}

export default function WithholdingPlannerView({
  defaultTargetYear,
  ownerLabels,
}: WithholdingPlannerViewProps) {
  const userName = ownerLabels?.user || 'Primary';
  const spouseName = ownerLabels?.spouse || 'Spouse';
  const initialTargetYear = Number(defaultTargetYear) || 2027;

  const [plan, setPlan] = useState<WithholdingPlanResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [goalView, setGoalView] = useState<GoalView>('safe_harbor');
  const [detailBreakdownOpen, setDetailBreakdownOpen] = useState(false);

  const handleGoalViewChange = useCallback(
    (_event: React.MouseEvent<HTMLElement>, next: GoalView | null) => {
      if (!next) {
        return;
      }
      setGoalView(next);
      if (next === 'both') {
        setDetailBreakdownOpen(true);
      }
    },
    [],
  );

  const [targetYear, setTargetYear] = useState(String(initialTargetYear));
  const [userAnnualSalary, setUserAnnualSalary] = useState('0.00');
  const [spouseAnnualSalary, setSpouseAnnualSalary] = useState('0.00');
  const [userAnnual401k, setUserAnnual401k] = useState('0.00');
  const [userAnnualHsa, setUserAnnualHsa] = useState('0.00');
  const [spouseAnnualRetirement, setSpouseAnnualRetirement] = useState('0.00');
  const [scenarioPrice, setScenarioPrice] = useState('');
  const [rsuFedSuppRate, setRsuFedSuppRate] = useState('0.22');
  const [rsuCaSuppRate, setRsuCaSuppRate] = useState('0.1023');
  const [userExtraFedPerCheck, setUserExtraFedPerCheck] = useState('0.00');
  const [spouseExtraFedPerCheck, setSpouseExtraFedPerCheck] = useState('0.00');
  const [userExtraCaPerCheck, setUserExtraCaPerCheck] = useState('0.00');
  const [spouseExtraCaPerCheck, setSpouseExtraCaPerCheck] = useState('0.00');
  const [splitStrategy, setSplitStrategy] = useState<SplitStrategy>('income_proportional');

  const formPopulatedRef = useRef(false);

  const populateFormFromPlan = useCallback((planData: WithholdingPlanResponse) => {
    const inc = planData?.projected_income;
    const userBase = planData?.baselines?.user;
    const spouseBase = planData?.baselines?.spouse;

    setUserAnnualSalary(
      formatDollarsInput(inc?.user_annual_salary_cents ?? userBase?.annual_salary_cents ?? 0),
    );
    setSpouseAnnualSalary(
      formatDollarsInput(inc?.spouse_annual_salary_cents ?? spouseBase?.annual_salary_cents ?? 0),
    );
    setUserAnnual401k(formatDollarsInput(inc?.user_annual_401k_cents ?? 0));
    setUserAnnualHsa(formatDollarsInput(inc?.user_annual_hsa_cents ?? 0));
    setSpouseAnnualRetirement(formatDollarsInput(inc?.spouse_annual_retirement_cents ?? 0));
    setUserExtraFedPerCheck(formatDollarsInput(userBase?.withholding_fed_extra_cents ?? 0));
    setSpouseExtraFedPerCheck(formatDollarsInput(spouseBase?.withholding_fed_extra_cents ?? 0));
  }, []);

  useEffect(() => {
    // Initial load: `loading` starts true, so all state updates happen in async continuations.
    let cancelled = false;
    runWithholdingPlan({ target_year: initialTargetYear })
      .then((res) => {
        if (cancelled) return;
        setError('');
        setPlan(res);
        if (!formPopulatedRef.current) {
          populateFormFromPlan(res);
          formPopulatedRef.current = true;
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(getErrorMessage(err, 'Failed to compute withholding plan.'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [initialTargetYear, populateFormFromPlan]);

  async function handleRecalculate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');

    const parsedYear = Number.parseInt(targetYear.trim(), 10);
    if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2099) {
      setError('Target year must be an integer between 2000 and 2099.');
      return;
    }

    const caRateNum = Number(rsuCaSuppRate);
    if (!Number.isFinite(caRateNum) || caRateNum < 0 || caRateNum > 1) {
      setError('CA RSU supplemental rate must be a decimal between 0 and 1 (e.g. 0.1023).');
      return;
    }

    const userSalCents = parseDollarsToCents(userAnnualSalary);
    const spouseSalCents = parseDollarsToCents(spouseAnnualSalary);
    const user401kCents = parseDollarsToCents(userAnnual401k);
    const userHsaCents = parseDollarsToCents(userAnnualHsa);
    const spouseRetCents = parseDollarsToCents(spouseAnnualRetirement);
    const userExtraFedCents = parseDollarsToCents(userExtraFedPerCheck);
    const spouseExtraFedCents = parseDollarsToCents(spouseExtraFedPerCheck);
    const userExtraCaCents = parseDollarsToCents(userExtraCaPerCheck);
    const spouseExtraCaCents = parseDollarsToCents(spouseExtraCaPerCheck);
    const scenarioPriceCents = scenarioPrice.trim() ? parseDollarsToCents(scenarioPrice) : null;

    const splitUserSharePct = computeSplitUserSharePct(
      splitStrategy,
      userSalCents,
      spouseSalCents,
      plan?.rsu_projection,
    );

    setSubmitting(true);
    try {
      const payload: RunWithholdingPlanPayload = {
        target_year: parsedYear,
        user_annual_salary_cents: userSalCents,
        spouse_annual_salary_cents: spouseSalCents,
        user_annual_401k_cents: user401kCents,
        user_annual_hsa_cents: userHsaCents,
        spouse_annual_retirement_cents: spouseRetCents,
        rsu_fed_supp_rate: rsuFedSuppRate,
        rsu_ca_supp_rate: rsuCaSuppRate.trim() || '0.1023',
        user_extra_fed_per_check_cents: userExtraFedCents,
        spouse_extra_fed_per_check_cents: spouseExtraFedCents,
        user_extra_ca_per_check_cents: userExtraCaCents,
        spouse_extra_ca_per_check_cents: spouseExtraCaCents,
        split_user_share_pct: splitUserSharePct,
      };
      if (scenarioPriceCents !== null) {
        payload.scenario_price_cents = scenarioPriceCents;
      }

      const res = await runWithholdingPlan(payload);
      setPlan(res);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to recalculate withholding plan.'));
    } finally {
      setSubmitting(false);
    }
  }

  const userBase = plan?.baselines?.user || null;
  const spouseBase = plan?.baselines?.spouse || null;
  const projIncome = plan?.projected_income || null;
  const projWh = plan?.projected_withholding || null;
  const annualTaxes = plan?.annual_taxes || null;
  const safeHarbor = plan?.targets?.safe_harbor || null;
  const zeroApril = plan?.targets?.zero_april_balance || null;
  const activeStates = Array.isArray(plan?.active_states)
    ? plan.active_states
    : [...(safeHarbor?.california ? ['CA'] : []), ...(safeHarbor?.new_york ? ['NY'] : [])];
  const caActive = activeStates.includes('CA');
  const nyActive = activeStates.includes('NY');

  const activeGoal = goalView === 'zero_april' ? zeroApril : safeHarbor;
  const userChecks = Number(plan?.paychecks_per_year?.user || 24);
  const spouseChecks = Number(plan?.paychecks_per_year?.spouse || 12);
  const fedGoal = activeGoal?.federal;
  const caGoal = caActive ? activeGoal?.california || null : null;
  const nyGoal = nyActive ? activeGoal?.new_york || null : null;

  return (
    <Stack component="section" spacing={2.5} aria-label="Next-Year Withholding Planner">
      <SectionHeader
        title="Next-Year W-4 & State Withholding Planner"
        subtitle="Empirical paycheck baselines from parsed payslips combined with projected RSU vesting and safe-harbor vs. $0 April balance targets."
        action={
          plan ? (
            <>
              <StatusChip label={`Target Year: ${plan.target_year}`} color="primary" />
              <StatusChip
                label={`Split Share: ${userName} ${plan.split_user_share_pct}% / ${spouseName} ${(
                  100 - Number(plan.split_user_share_pct || 50)
                ).toFixed(2)}%`}
              />
            </>
          ) : undefined
        }
      />

      {error ? (
        <Alert severity="error" onClose={() => setError('')}>
          {error}
        </Alert>
      ) : null}

      {plan?.prior_year_missing ? (
        <Alert severity="warning">
          <strong>Prior-Year Return Missing or Unconfirmed:</strong> Confirmed prior-year tax totals
          for {Number(plan.target_year) - 1} are unavailable, so Safe Harbor defaults to 90% of
          projected {plan.target_year} tax instead of 100%/110% prior-year safe harbor.
        </Alert>
      ) : null}

      {plan?.ca_high_income_rule_applied ? (
        <Alert severity="warning">
          <strong>California $1,000,000+ AGI Safe Harbor Rule Applied:</strong> Because projected CA
          AGI is $1,000,000 or higher (MFJ), FTB eliminates the 110% prior-year safe harbor and
          requires 90% of current-year projected California tax.
        </Alert>
      ) : null}

      {loading && !plan ? (
        <Card>
          <CardContent>
            <Stack
              direction="row"
              spacing={2}
              sx={{ alignItems: 'center', justifyContent: 'center', py: 4 }}
            >
              <CircularProgress size={24} />
              <Typography variant="body1" color="text.secondary">
                Loading empirical payslip baselines...
              </Typography>
            </Stack>
          </CardContent>
        </Card>
      ) : null}

      {plan ? (
        <Box
          className="planner-split-grid"
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', lg: 'minmax(320px, 400px) minmax(0, 1fr)' },
            gap: 2.5,
            alignItems: 'start',
          }}
        >
          {/* Left Column: What-If Levers */}
          <Card className="planner-levers-col">
            <CardHeader
              title={<Typography variant="subtitle1">What-If Levers</Typography>}
              sx={{ pb: 1 }}
            />
            <Divider />
            <CardContent>
              <Box component="form" onSubmit={handleRecalculate} noValidate>
                <Stack spacing={2}>
                  <Box>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{
                        display: 'block',
                        mb: 0.75,
                        fontWeight: 700,
                        textTransform: 'uppercase',
                        letterSpacing: '0.05em',
                      }}
                    >
                      Withholding Goal
                    </Typography>
                    <ToggleButtonGroup
                      exclusive
                      fullWidth
                      size="small"
                      color="primary"
                      value={goalView}
                      onChange={handleGoalViewChange}
                      aria-label="Withholding goal mode"
                    >
                      <ToggleButton value="safe_harbor">Safe Harbor</ToggleButton>
                      <ToggleButton value="zero_april">$0 April</ToggleButton>
                      <ToggleButton value="both">Compare Both</ToggleButton>
                    </ToggleButtonGroup>
                  </Box>

                  <Box
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' },
                      gap: 1.5,
                    }}
                  >
                    <TextField
                      id="wp-target-year"
                      label="Target Tax Year"
                      type="number"
                      fullWidth
                      value={targetYear}
                      onChange={(e) => setTargetYear(e.target.value)}
                      slotProps={{ htmlInput: { min: 2000, max: 2099, step: 1 } }}
                    />

                    <TextField
                      id="wp-scenario-price"
                      label="RSU Scenario Price ($)"
                      fullWidth
                      placeholder="Use grant default"
                      value={scenarioPrice}
                      onChange={(e) => setScenarioPrice(e.target.value)}
                    />

                    <FormControl fullWidth>
                      <InputLabel id="wp-rsu-fed-rate-label">RSU Fed Supp Rate</InputLabel>
                      <Select
                        labelId="wp-rsu-fed-rate-label"
                        id="wp-rsu-fed-rate"
                        label="RSU Fed Supp Rate"
                        value={rsuFedSuppRate}
                        onChange={(e) => setRsuFedSuppRate(e.target.value)}
                      >
                        <MenuItem value="0.22">22% (0.22 Default)</MenuItem>
                        <MenuItem value="0.37">37% (0.37 High-Income)</MenuItem>
                      </Select>
                    </FormControl>

                    {caActive ? (
                      <TextField
                        id="wp-rsu-ca-rate"
                        label="RSU CA Supp Rate"
                        fullWidth
                        value={rsuCaSuppRate}
                        onChange={(e) => setRsuCaSuppRate(e.target.value)}
                      />
                    ) : null}
                  </Box>

                  <Accordion
                    variant="outlined"
                    disableGutters
                    defaultExpanded={false}
                    data-testid="planner-secondary-fields"
                  >
                    <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        Edit salaries, retirement, extra withholding &amp; split rules
                      </Typography>
                    </AccordionSummary>
                    <AccordionDetails>
                      <Stack spacing={2.5}>
                        <Box>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{
                              display: 'block',
                              mb: 1,
                              fontWeight: 700,
                              textTransform: 'uppercase',
                              letterSpacing: '0.05em',
                            }}
                          >
                            Income &amp; Pre-Tax Retirement
                          </Typography>
                          <Stack spacing={1.5}>
                            <TextField
                              id="wp-user-salary"
                              label={`${userName} Annual Salary ($)`}
                              fullWidth
                              value={userAnnualSalary}
                              onChange={(e) => setUserAnnualSalary(e.target.value)}
                            />
                            <TextField
                              id="wp-spouse-salary"
                              label={`${spouseName} Annual Salary ($)`}
                              fullWidth
                              value={spouseAnnualSalary}
                              onChange={(e) => setSpouseAnnualSalary(e.target.value)}
                            />
                            <TextField
                              id="wp-user-401k"
                              label={`${userName} Annual 401(k) ($)`}
                              fullWidth
                              value={userAnnual401k}
                              onChange={(e) => setUserAnnual401k(e.target.value)}
                            />
                            <TextField
                              id="wp-user-hsa"
                              label={`${userName} Annual HSA ($)`}
                              fullWidth
                              value={userAnnualHsa}
                              onChange={(e) => setUserAnnualHsa(e.target.value)}
                            />
                            <TextField
                              id="wp-spouse-ret"
                              label={`${spouseName} Annual Retirement ($)`}
                              fullWidth
                              value={spouseAnnualRetirement}
                              onChange={(e) => setSpouseAnnualRetirement(e.target.value)}
                            />
                          </Stack>
                        </Box>

                        <Divider />

                        <Box>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{
                              display: 'block',
                              mb: 1,
                              fontWeight: 700,
                              textTransform: 'uppercase',
                              letterSpacing: '0.05em',
                            }}
                          >
                            Extra Per-Check Elections &amp; Split
                          </Typography>
                          <Stack spacing={1.5}>
                            <TextField
                              id="wp-user-extra-fed"
                              label={`${userName} Extra Fed / Check ($ W-4 4c)`}
                              fullWidth
                              value={userExtraFedPerCheck}
                              onChange={(e) => setUserExtraFedPerCheck(e.target.value)}
                            />
                            <TextField
                              id="wp-spouse-extra-fed"
                              label={`${spouseName} Extra Fed / Check ($ W-4 4c)`}
                              fullWidth
                              value={spouseExtraFedPerCheck}
                              onChange={(e) => setSpouseExtraFedPerCheck(e.target.value)}
                            />
                            {caActive ? (
                              <>
                                <TextField
                                  id="wp-user-extra-ca"
                                  label={`${userName} Extra CA / Check ($ DE-4)`}
                                  fullWidth
                                  value={userExtraCaPerCheck}
                                  onChange={(e) => setUserExtraCaPerCheck(e.target.value)}
                                />
                                <TextField
                                  id="wp-spouse-extra-ca"
                                  label={`${spouseName} Extra CA / Check ($ DE-4)`}
                                  fullWidth
                                  value={spouseExtraCaPerCheck}
                                  onChange={(e) => setSpouseExtraCaPerCheck(e.target.value)}
                                />
                              </>
                            ) : null}
                            <FormControl fullWidth>
                              <InputLabel id="wp-split-strategy-label">
                                Gap Split Strategy
                              </InputLabel>
                              <Select
                                labelId="wp-split-strategy-label"
                                id="wp-split-strategy"
                                label="Gap Split Strategy"
                                value={splitStrategy}
                                onChange={(e) => setSplitStrategy(e.target.value)}
                              >
                                <MenuItem value="income_proportional">Income Proportional</MenuItem>
                                <MenuItem value="user_only">{userName} Only (100% / 0%)</MenuItem>
                                <MenuItem value="spouse_only">
                                  {spouseName} Only (0% / 100%)
                                </MenuItem>
                                <MenuItem value="50_50">50 / 50 Equal Split</MenuItem>
                              </Select>
                            </FormControl>
                          </Stack>
                        </Box>
                      </Stack>
                    </AccordionDetails>
                  </Accordion>

                  <Button
                    type="submit"
                    variant="contained"
                    fullWidth
                    startIcon={<CalculateIcon />}
                    disabled={submitting}
                  >
                    {submitting ? 'Recalculating...' : 'Recalculate Plan'}
                  </Button>
                </Stack>
              </Box>
            </CardContent>
          </Card>

          {/* Right Column: Answer-First Recommended Paycheck Targets + Deep-Dive Breakdown */}
          <Box className="planner-targets-col" sx={{ minWidth: 0 }}>
            <Stack spacing={2.5}>
              {safeHarbor && zeroApril ? (
                <>
                  <SectionHeader
                    kicker="Recommended Paycheck Actions"
                    title={`${plan.target_year} W-4 Step 4(c)${caActive ? ' & CA DE-4' : ''} Targets`}
                    action={
                      <StatusChip
                        label={
                          goalView === 'zero_april'
                            ? '$0 April Target'
                            : goalView === 'both'
                              ? 'Safe Harbor (Compare Active)'
                              : 'Safe Harbor Target'
                        }
                        color="primary"
                      />
                    }
                  />

                  <Box
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' },
                      gap: 2,
                    }}
                  >
                    <Card>
                      <CardHeader
                        title={
                          <Typography variant="subtitle1">
                            {userName} ({userChecks}/yr)
                          </Typography>
                        }
                        sx={{ pb: 1 }}
                      />
                      <Divider />
                      <CardContent>
                        <Box
                          sx={{
                            display: 'grid',
                            gridTemplateColumns: caGoal
                              ? { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' }
                              : '1fr',
                            gap: 1.5,
                          }}
                        >
                          <KpiCard
                            label="W-4 Step 4(c) / Check"
                            value={formatCurrency(fedGoal?.user_w4_step4c_per_check_cents)}
                            hint={`Delta: ${formatCurrency(
                              fedGoal?.user_additional_per_check_cents,
                              { showSign: true },
                            )}`}
                            highlight
                            valueColor="primary"
                          />
                          {caGoal ? (
                            <KpiCard
                              label="CA DE-4 Extra / Check"
                              value={formatCurrency(caGoal.user_de4_extra_per_check_cents)}
                              hint={`Delta: ${formatCurrency(
                                caGoal.user_additional_per_check_cents,
                                { showSign: true },
                              )}`}
                              highlight
                              valueColor="primary"
                            />
                          ) : null}
                        </Box>
                      </CardContent>
                    </Card>

                    <Card>
                      <CardHeader
                        title={
                          <Typography variant="subtitle1">
                            {spouseName} ({spouseChecks}/yr)
                          </Typography>
                        }
                        sx={{ pb: 1 }}
                      />
                      <Divider />
                      <CardContent>
                        <Box
                          sx={{
                            display: 'grid',
                            gridTemplateColumns: caGoal
                              ? { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' }
                              : '1fr',
                            gap: 1.5,
                          }}
                        >
                          <KpiCard
                            label="W-4 Step 4(c) / Check"
                            value={formatCurrency(fedGoal?.spouse_w4_step4c_per_check_cents)}
                            hint={`Delta: ${formatCurrency(
                              fedGoal?.spouse_additional_per_check_cents,
                              { showSign: true },
                            )}`}
                            highlight
                            valueColor="primary"
                          />
                          {caGoal ? (
                            <KpiCard
                              label="CA DE-4 Extra / Check"
                              value={formatCurrency(caGoal.spouse_de4_extra_per_check_cents)}
                              hint={`Delta: ${formatCurrency(
                                caGoal.spouse_additional_per_check_cents,
                                { showSign: true },
                              )}`}
                              highlight
                              valueColor="primary"
                            />
                          ) : null}
                        </Box>
                      </CardContent>
                    </Card>
                  </Box>

                  {nyGoal ? (
                    <Alert severity={(nyGoal.remaining_gap_cents ?? 0) > 0 ? 'warning' : 'success'}>
                      <Typography variant="subtitle2" gutterBottom>
                        NY Form IT-2105 Recommendation
                      </Typography>
                      <Typography variant="body2">
                        {nyGoal.recommendation || 'No NY shortfall detected.'}
                      </Typography>
                    </Alert>
                  ) : null}

                  {/* Detailed Breakdown Accordion (collapsed by default, auto-opens on Compare Both) */}
                  <Accordion
                    variant="outlined"
                    disableGutters
                    expanded={detailBreakdownOpen}
                    onChange={(_e, expanded) => setDetailBreakdownOpen(expanded)}
                    data-testid="planner-detail-breakdown"
                  >
                    <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                      <Stack
                        direction="row"
                        spacing={1.5}
                        sx={{ alignItems: 'center', flexWrap: 'wrap', pr: 1 }}
                      >
                        <Typography variant="subtitle1">
                          Detailed Jurisdiction Breakdown (
                          {goalView === 'both'
                            ? 'Safe Harbor vs. $0 April Balance'
                            : goalView === 'zero_april'
                              ? '$0 April Balance'
                              : 'Safe Harbor'}
                          )
                        </Typography>
                        {annualTaxes ? (
                          <StatusChip
                            label={`Combined Tax: ${formatCurrency(
                              annualTaxes.combined?.total_income_tax_cents,
                            )}`}
                          />
                        ) : null}
                      </Stack>
                    </AccordionSummary>
                    <AccordionDetails>
                      <Stack spacing={3}>
                        {/* 1. Jurisdiction Target Cards */}
                        <Box
                          sx={{
                            display: 'grid',
                            gridTemplateColumns:
                              goalView === 'both'
                                ? { xs: '1fr', xl: 'repeat(2, minmax(0, 1fr))' }
                                : '1fr',
                            gap: 2.5,
                          }}
                        >
                          {goalView === 'safe_harbor' || goalView === 'both' ? (
                            <Stack spacing={2}>
                              <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{
                                  fontWeight: 700,
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.06em',
                                }}
                              >
                                Safe Harbor (Penalty-Free Minimum)
                              </Typography>
                              <JurisdictionTargetCard
                                title="Federal — Safe Harbor"
                                jurisdiction="federal"
                                data={safeHarbor.federal}
                                paychecks={plan.paychecks_per_year}
                                ownerLabels={ownerLabels}
                              />
                              {activeStates.map((st) => {
                                const jurKey = legacyStateKey(st);
                                const stData = safeHarbor[jurKey];
                                if (!stData) {
                                  return null;
                                }
                                const stTitle =
                                  st === 'CA'
                                    ? 'California'
                                    : st === 'NY'
                                      ? 'New York'
                                      : annualTaxes?.states?.[st]?.state_name || st;
                                return (
                                  <JurisdictionTargetCard
                                    key={`sh-${st}`}
                                    title={`${stTitle} — Safe Harbor`}
                                    jurisdiction={jurKey}
                                    data={stData}
                                    paychecks={plan.paychecks_per_year}
                                    ownerLabels={ownerLabels}
                                  />
                                );
                              })}
                            </Stack>
                          ) : null}

                          {goalView === 'zero_april' || goalView === 'both' ? (
                            <Stack spacing={2}>
                              <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{
                                  fontWeight: 700,
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.06em',
                                }}
                              >
                                Zero April Balance (100% Projected Tax)
                              </Typography>
                              <JurisdictionTargetCard
                                title="Federal — $0 April Balance"
                                jurisdiction="federal"
                                data={zeroApril.federal}
                                paychecks={plan.paychecks_per_year}
                                ownerLabels={ownerLabels}
                              />
                              {activeStates.map((st) => {
                                const jurKey = legacyStateKey(st);
                                const stData = zeroApril[jurKey];
                                if (!stData) {
                                  return null;
                                }
                                const stTitle =
                                  st === 'CA'
                                    ? 'California'
                                    : st === 'NY'
                                      ? 'New York'
                                      : annualTaxes?.states?.[st]?.state_name || st;
                                return (
                                  <JurisdictionTargetCard
                                    key={`za-${st}`}
                                    title={`${stTitle} — $0 April Balance`}
                                    jurisdiction={jurKey}
                                    data={stData}
                                    paychecks={plan.paychecks_per_year}
                                    ownerLabels={ownerLabels}
                                  />
                                );
                              })}
                            </Stack>
                          ) : null}
                        </Box>

                        <Divider />

                        {/* 2. Detected Empirical Baselines */}
                        <Stack spacing={2}>
                          <SectionHeader
                            kicker="Empirical Payslip Inputs"
                            title="Detected Empirical Baselines"
                            subtitle={`${userName}: ${
                              userBase?.found ? 'Payslip detected' : 'No payslips'
                            } · ${spouseName}: ${
                              spouseBase?.found ? 'Payslip detected' : 'No payslips'
                            }`}
                          />

                          <Box
                            sx={{
                              display: 'grid',
                              gridTemplateColumns: { xs: '1fr', xl: 'repeat(2, minmax(0, 1fr))' },
                              gap: 2,
                            }}
                          >
                            <Card>
                              <CardHeader
                                title={
                                  <Box
                                    sx={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      flexWrap: 'wrap',
                                      gap: 1,
                                    }}
                                  >
                                    <Typography variant="subtitle1">
                                      {userName} — {userBase?.institution || 'Primary Employer'}
                                    </Typography>
                                    <StatusChip
                                      label={userBase?.found ? 'Payslip Detected' : 'No Payslips'}
                                      color={userBase?.found ? 'success' : 'warning'}
                                    />
                                  </Box>
                                }
                                sx={{ pb: 1 }}
                              />
                              <Divider />
                              <CardContent>
                                <Stack spacing={1.5}>
                                  <Box
                                    sx={{
                                      display: 'grid',
                                      gridTemplateColumns: {
                                        xs: 'repeat(2, minmax(0, 1fr))',
                                        sm: 'repeat(3, minmax(0, 1fr))',
                                      },
                                      gap: 1.5,
                                    }}
                                  >
                                    <KpiCard
                                      label="Pay Frequency"
                                      value={formatPayFrequency(userBase?.pay_periods_per_year)}
                                    />
                                    <KpiCard
                                      label="Latest Period End"
                                      value={userBase?.latest_pay_period_end || '—'}
                                    />
                                    <KpiCard
                                      label="Base Salary / Check"
                                      value={formatCurrency(userBase?.regular_salary_cents)}
                                    />
                                    <KpiCard
                                      label="Annualized Salary"
                                      value={formatCurrency(userBase?.annual_salary_cents)}
                                    />
                                    <KpiCard
                                      label="Fed / Check"
                                      value={`${formatCurrency(userBase?.withholding_fed_cents)}${
                                        (userBase?.withholding_fed_extra_cents ?? 0) > 0
                                          ? ` (+${formatCurrency(userBase?.withholding_fed_extra_cents)} extra)`
                                          : ''
                                      }`}
                                    />
                                    <KpiCard
                                      label="CA / Check"
                                      value={formatCurrency(userBase?.withholding_ca_cents)}
                                    />
                                  </Box>

                                  <Card>
                                    <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                                      <Typography
                                        variant="caption"
                                        color="text.secondary"
                                        sx={{
                                          textTransform: 'uppercase',
                                          letterSpacing: '0.05em',
                                          fontWeight: 700,
                                        }}
                                      >
                                        Current W-4 / DE-4 Elections
                                      </Typography>
                                      {formatElectionsSummary(userBase?.withholding_elections).map(
                                        (line, i) => (
                                          <Typography
                                            key={i}
                                            variant="body2"
                                            className="mono-value"
                                          >
                                            {line}
                                          </Typography>
                                        ),
                                      )}
                                    </CardContent>
                                  </Card>
                                </Stack>
                              </CardContent>
                            </Card>

                            <Card>
                              <CardHeader
                                title={
                                  <Box
                                    sx={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      flexWrap: 'wrap',
                                      gap: 1,
                                    }}
                                  >
                                    <Typography variant="subtitle1">
                                      {spouseName} — {spouseBase?.institution || 'Spouse Employer'}
                                    </Typography>
                                    <StatusChip
                                      label={spouseBase?.found ? 'Payslip Detected' : 'No Payslips'}
                                      color={spouseBase?.found ? 'success' : 'warning'}
                                    />
                                  </Box>
                                }
                                sx={{ pb: 1 }}
                              />
                              <Divider />
                              <CardContent>
                                <Stack spacing={1.5}>
                                  <Box
                                    sx={{
                                      display: 'grid',
                                      gridTemplateColumns: {
                                        xs: 'repeat(2, minmax(0, 1fr))',
                                        sm: 'repeat(3, minmax(0, 1fr))',
                                      },
                                      gap: 1.5,
                                    }}
                                  >
                                    <KpiCard
                                      label="Pay Frequency"
                                      value={formatPayFrequency(spouseBase?.pay_periods_per_year)}
                                    />
                                    <KpiCard
                                      label="Latest Period End"
                                      value={
                                        spouseBase?.latest_pay_period_end ||
                                        spouseBase?.pay_period_label ||
                                        '—'
                                      }
                                    />
                                    <KpiCard
                                      label="Base Salary / Check"
                                      value={formatCurrency(spouseBase?.regular_salary_cents)}
                                    />
                                    <KpiCard
                                      label="Annualized Salary"
                                      value={formatCurrency(spouseBase?.annual_salary_cents)}
                                    />
                                    <KpiCard
                                      label="Fed / Check"
                                      value={`${formatCurrency(spouseBase?.withholding_fed_cents)}${
                                        (spouseBase?.withholding_fed_extra_cents ?? 0) > 0
                                          ? ` (+${formatCurrency(spouseBase?.withholding_fed_extra_cents)} extra)`
                                          : ''
                                      }`}
                                    />
                                    <KpiCard
                                      label="CA / Check"
                                      value={formatCurrency(spouseBase?.withholding_ca_cents)}
                                    />
                                  </Box>

                                  <Stack
                                    direction="row"
                                    spacing={1}
                                    useFlexGap
                                    sx={{ flexWrap: 'wrap' }}
                                  >
                                    <StatusChip
                                      label={`CA Agency / Unit: ${spouseBase?.agency_unit || 'Not detected'}`}
                                    />
                                    <StatusChip
                                      label={
                                        spouseBase?.casdi_covered
                                          ? `CASDI Covered (${formatCurrency(spouseBase?.withholding_casdi_cents)}/check)`
                                          : 'CASDI Exempt (No CASDI detected)'
                                      }
                                      color={spouseBase?.casdi_covered ? 'success' : 'warning'}
                                    />
                                  </Stack>

                                  <Card>
                                    <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                                      <Typography
                                        variant="caption"
                                        color="text.secondary"
                                        sx={{
                                          textTransform: 'uppercase',
                                          letterSpacing: '0.05em',
                                          fontWeight: 700,
                                        }}
                                      >
                                        Current W-4 / DE-4 Elections
                                      </Typography>
                                      {formatElectionsSummary(
                                        spouseBase?.withholding_elections,
                                      ).map((line, i) => (
                                        <Typography key={i} variant="body2" className="mono-value">
                                          {line}
                                        </Typography>
                                      ))}
                                    </CardContent>
                                  </Card>
                                </Stack>
                              </CardContent>
                            </Card>
                          </Box>
                        </Stack>

                        {/* 3. Projected Income, Withholding & Annual Taxes Tables */}
                        {projIncome && projWh && annualTaxes ? (
                          <>
                            <Divider />
                            <Stack spacing={2}>
                              <SectionHeader
                                kicker="Annual Projection Summary"
                                title={`Projected ${plan.target_year} Income, Withholding & Tax Liability`}
                              />

                              <Box
                                sx={{
                                  display: 'grid',
                                  gridTemplateColumns: {
                                    xs: '1fr',
                                    xl: 'repeat(2, minmax(0, 1fr))',
                                  },
                                  gap: 2,
                                }}
                              >
                                <Card>
                                  <CardHeader
                                    title={
                                      <Typography variant="subtitle1">
                                        Projected Income Breakdown
                                      </Typography>
                                    }
                                    sx={{ pb: 1 }}
                                  />
                                  <Divider />
                                  <ResponsiveTableBox>
                                    <Table size="small">
                                      <TableBody>
                                        <TableRow>
                                          <TableCell>{userName} Annual Salary</TableCell>
                                          <TableCell align="right" className="mono-value">
                                            {formatCurrency(projIncome.user_annual_salary_cents)}
                                          </TableCell>
                                        </TableRow>
                                        <TableRow>
                                          <TableCell>{spouseName} Annual Salary</TableCell>
                                          <TableCell align="right" className="mono-value">
                                            {formatCurrency(projIncome.spouse_annual_salary_cents)}
                                          </TableCell>
                                        </TableRow>
                                        <TableRow>
                                          <TableCell>RSU Total Gross</TableCell>
                                          <TableCell align="right" className="mono-value">
                                            {formatCurrency(projIncome.rsu_total_gross_cents)}
                                          </TableCell>
                                        </TableRow>
                                        {caActive || nyActive ? (
                                          <TableRow>
                                            <TableCell>RSU State Allocation</TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {caActive
                                                ? `CA ${formatCurrency(projIncome.rsu_ca_sourced_cents)}`
                                                : ''}
                                              {caActive && nyActive ? ' / ' : ''}
                                              {nyActive
                                                ? `NY ${formatCurrency(projIncome.rsu_ny_sourced_cents)}`
                                                : ''}
                                            </TableCell>
                                          </TableRow>
                                        ) : null}
                                        <TableRow>
                                          <TableCell>Pre-Tax 401(k) / Retirement</TableCell>
                                          <TableCell align="right" className="mono-value">
                                            {formatCurrency(
                                              (projIncome.user_annual_401k_cents || 0) +
                                                (projIncome.spouse_annual_retirement_cents || 0),
                                            )}
                                          </TableCell>
                                        </TableRow>
                                        <TableRow>
                                          <TableCell>
                                            {userName} HSA (Fed Exempt
                                            {caActive ? ', CA Add-Back' : ''})
                                          </TableCell>
                                          <TableCell align="right" className="mono-value">
                                            {formatCurrency(projIncome.user_annual_hsa_cents)}
                                          </TableCell>
                                        </TableRow>
                                      </TableBody>
                                    </Table>
                                  </ResponsiveTableBox>
                                </Card>

                                <Card>
                                  <CardHeader
                                    title={
                                      <Typography variant="subtitle1">
                                        Projected Withholding Breakdown
                                      </Typography>
                                    }
                                    subheader={`RSU Fed ${formatPercent(
                                      projWh.rsu_rates?.fed ?? 0.22,
                                      {
                                        isFraction: true,
                                      },
                                    )} · CA ${formatPercent(projWh.rsu_rates?.ca ?? 0.1023, {
                                      isFraction: true,
                                    })}`}
                                    sx={{ pb: 1 }}
                                  />
                                  <Divider />
                                  <ResponsiveTableBox>
                                    <Table size="small">
                                      <TableHead>
                                        <TableRow>
                                          <TableCell>Jurisdiction</TableCell>
                                          <TableCell align="right">Paycheck Baseline</TableCell>
                                          <TableCell align="right">RSU Supp.</TableCell>
                                          <TableCell align="right">Planned Extra</TableCell>
                                          <TableCell align="right">Total Withheld</TableCell>
                                        </TableRow>
                                      </TableHead>
                                      <TableBody>
                                        <TableRow>
                                          <TableCell>Federal</TableCell>
                                          <TableCell align="right" className="mono-value">
                                            {formatCurrency(
                                              (projWh.federal?.user_scaled_paycheck_cents || 0) +
                                                (projWh.federal?.spouse_scaled_paycheck_cents || 0),
                                            )}
                                          </TableCell>
                                          <TableCell align="right" className="mono-value">
                                            {formatCurrency(projWh.federal?.rsu_supplemental_cents)}
                                          </TableCell>
                                          <TableCell align="right" className="mono-value">
                                            {formatCurrency(projWh.federal?.configured_extra_cents)}
                                          </TableCell>
                                          <TableCell align="right" className="mono-value">
                                            <strong>
                                              {formatCurrency(projWh.federal?.total_cents)}
                                            </strong>
                                          </TableCell>
                                        </TableRow>
                                        {caActive ? (
                                          <TableRow>
                                            <TableCell>California</TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(
                                                (projWh.california?.user_scaled_paycheck_cents ||
                                                  0) +
                                                  (projWh.california
                                                    ?.spouse_scaled_paycheck_cents || 0),
                                              )}
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(
                                                projWh.california?.rsu_supplemental_cents,
                                              )}
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(
                                                projWh.california?.configured_extra_cents,
                                              )}
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              <strong>
                                                {formatCurrency(projWh.california?.total_cents)}
                                              </strong>
                                            </TableCell>
                                          </TableRow>
                                        ) : null}
                                        {nyActive ? (
                                          <TableRow>
                                            <TableCell>New York</TableCell>
                                            <TableCell align="right" className="mono-value">
                                              $0.00
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(
                                                projWh.new_york?.rsu_supplemental_cents,
                                              )}
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              $0.00
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              <strong>
                                                {formatCurrency(projWh.new_york?.total_cents)}
                                              </strong>
                                            </TableCell>
                                          </TableRow>
                                        ) : null}
                                        {activeStates
                                          .filter((st) => st !== 'CA' && st !== 'NY')
                                          .map((st) => (
                                            <TableRow key={`wh-row-${st}`}>
                                              <TableCell>
                                                {annualTaxes?.states?.[st]?.state_name || st}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                $0.00
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                $0.00
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                $0.00
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                <strong>
                                                  {formatCurrency(projWh[st]?.total_cents || 0)}
                                                </strong>
                                              </TableCell>
                                            </TableRow>
                                          ))}
                                      </TableBody>
                                    </Table>
                                  </ResponsiveTableBox>
                                </Card>
                              </Box>

                              <Card>
                                <CardHeader
                                  title={
                                    <Typography variant="subtitle1">
                                      Projected {plan.target_year} Annual Taxes Summary (MFJ)
                                    </Typography>
                                  }
                                  sx={{ pb: 1 }}
                                />
                                <Divider />
                                <ResponsiveTableBox>
                                  <Table size="small">
                                    <TableHead>
                                      <TableRow>
                                        <TableCell>Jurisdiction</TableCell>
                                        <TableCell align="right">AGI</TableCell>
                                        <TableCell align="right">Taxable Income</TableCell>
                                        <TableCell align="right">Total Tax</TableCell>
                                        <TableCell align="right">Projected Withheld</TableCell>
                                        <TableCell align="right">Projected Balance Due</TableCell>
                                      </TableRow>
                                    </TableHead>
                                    <TableBody>
                                      <TableRow>
                                        <TableCell>Federal</TableCell>
                                        <TableCell align="right" className="mono-value">
                                          {formatCurrency(annualTaxes.federal?.agi_cents)}
                                        </TableCell>
                                        <TableCell align="right" className="mono-value">
                                          {formatCurrency(
                                            annualTaxes.federal?.taxable_income_cents,
                                          )}
                                        </TableCell>
                                        <TableCell align="right" className="mono-value">
                                          {formatCurrency(annualTaxes.federal?.total_tax_cents)}
                                        </TableCell>
                                        <TableCell align="right" className="mono-value">
                                          {formatCurrency(annualTaxes.federal?.withheld_cents)}
                                        </TableCell>
                                        <TableCell align="right" className="mono-value">
                                          {formatCurrency(annualTaxes.federal?.balance_due_cents, {
                                            showSign: true,
                                          })}
                                        </TableCell>
                                      </TableRow>
                                      {activeStates.map((st) => {
                                        const stObj = annualTaxes?.states?.[st];
                                        if (st === 'CA' && annualTaxes.california) {
                                          return (
                                            <TableRow key="tax-row-CA">
                                              <TableCell>California</TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(annualTaxes.california?.agi_cents)}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(
                                                  annualTaxes.california?.taxable_income_cents,
                                                )}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(
                                                  annualTaxes.california?.total_tax_cents,
                                                )}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(
                                                  annualTaxes.california?.withheld_cents,
                                                )}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(
                                                  annualTaxes.california?.balance_due_cents,
                                                  { showSign: true },
                                                )}
                                              </TableCell>
                                            </TableRow>
                                          );
                                        }
                                        if (st === 'NY' && annualTaxes.new_york) {
                                          return (
                                            <TableRow key="tax-row-NY">
                                              <TableCell>New York (IT-203)</TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(annualTaxes.new_york?.agi_cents)}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(
                                                  annualTaxes.new_york?.ny_sourced_wages_cents,
                                                )}{' '}
                                                (NY)
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(
                                                  annualTaxes.new_york?.total_tax_cents,
                                                )}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(
                                                  annualTaxes.new_york?.withheld_cents,
                                                )}
                                              </TableCell>
                                              <TableCell align="right" className="mono-value">
                                                {formatCurrency(
                                                  annualTaxes.new_york?.balance_due_cents,
                                                  { showSign: true },
                                                )}
                                              </TableCell>
                                            </TableRow>
                                          );
                                        }
                                        if (!stObj) {
                                          return null;
                                        }
                                        return (
                                          <TableRow key={`tax-row-${st}`}>
                                            <TableCell>{stObj.state_name || st}</TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(stObj.agi_cents)}
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(stObj.taxable_income_cents)}
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(stObj.total_tax_cents)}
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(stObj.withheld_cents)}
                                            </TableCell>
                                            <TableCell align="right" className="mono-value">
                                              {formatCurrency(stObj.balance_due_cents, {
                                                showSign: true,
                                              })}
                                            </TableCell>
                                          </TableRow>
                                        );
                                      })}
                                      <TableRow>
                                        <TableCell>
                                          <strong>Combined Income Tax</strong>
                                        </TableCell>
                                        <TableCell align="right">—</TableCell>
                                        <TableCell align="right">—</TableCell>
                                        <TableCell align="right" className="mono-value">
                                          <strong>
                                            {formatCurrency(
                                              annualTaxes.combined?.total_income_tax_cents,
                                            )}
                                          </strong>
                                        </TableCell>
                                        <TableCell align="right" className="mono-value">
                                          <strong>
                                            {formatCurrency(
                                              annualTaxes.combined?.total_withheld_cents,
                                            )}
                                          </strong>
                                        </TableCell>
                                        <TableCell align="right" className="mono-value">
                                          <strong>
                                            {formatCurrency(
                                              annualTaxes.combined?.total_balance_due_cents,
                                              { showSign: true },
                                            )}
                                          </strong>
                                        </TableCell>
                                      </TableRow>
                                    </TableBody>
                                  </Table>
                                </ResponsiveTableBox>
                              </Card>
                            </Stack>
                          </>
                        ) : null}
                      </Stack>
                    </AccordionDetails>
                  </Accordion>
                </>
              ) : null}
            </Stack>
          </Box>
        </Box>
      ) : null}
    </Stack>
  );
}
