import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  RsuYearProjection,
  WithholdingPlanResponse,
  WithholdingRecommendation,
} from '../../../shared/types';
import {
  getErrorMessage,
  type OwnerLabels,
  runWithholdingPlan,
  type RunWithholdingPlanPayload,
} from '../api';
import {
  formatCurrency,
  formatDollarsInput,
  formatPercent,
  parseDollarsToCents,
} from '../formatters';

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

  return (
    <div className="table-card">
      <div className="table-card-header section-header-row">
        <span>{title}</span>
        <span className="badge badge-year">{formatRuleLabel(data.rule_used)}</span>
      </div>

      <div className="inspector-pane">
        <div className="meta-grid">
          <div className="meta-card">
            <div className="meta-card-label">Annual Target</div>
            <div className="meta-card-value mono-value">{formatCurrency(data.target_cents)}</div>
          </div>
          <div className="meta-card">
            <div className="meta-card-label">Baseline Withheld</div>
            <div className="meta-card-value mono-value">
              {formatCurrency(data.baseline_withheld_cents)}
            </div>
          </div>
          <div className="meta-card">
            <div className="meta-card-label">Projected Withheld</div>
            <div className="meta-card-value mono-value">
              {formatCurrency(data.projected_withheld_cents)}
            </div>
          </div>
          <div className="meta-card">
            <div className="meta-card-label">Baseline Gap</div>
            <div className="meta-card-value mono-value">{formatCurrency(data.gap_cents)}</div>
          </div>
          <div className="meta-card">
            <div className="meta-card-label">Remaining Gap</div>
            <div className="meta-card-value mono-value">
              {formatCurrency(data.remaining_gap_cents)}
            </div>
          </div>
          <div className="meta-card">
            <div className="meta-card-label">Overwithheld</div>
            <div className="meta-card-value mono-value">
              {formatCurrency(data.overwithheld_cents)}
            </div>
          </div>
        </div>

        {jurisdiction === 'federal' ? (
          <div
            className={
              (data.remaining_gap_cents ?? 0) > 0 ? 'alert alert-info' : 'alert alert-success'
            }
          >
            <div>
              <strong>W-4 Step 4(c) Per-Check Target</strong>
              <div>
                {userName} ({userChecks}/yr):{' '}
                <strong className="mono-value">
                  {formatCurrency(data.user_w4_step4c_per_check_cents)}
                </strong>
                /check · {spouseName} ({spouseChecks}/yr):{' '}
                <strong className="mono-value">
                  {formatCurrency(data.spouse_w4_step4c_per_check_cents)}
                </strong>
                /check
              </div>
              {(data.configured_extra_withheld_cents ?? 0) > 0 ? (
                <div className="field-hint">
                  Additional beyond configured W-4 extra: {userName}{' '}
                  {formatCurrency(data.user_additional_per_check_cents)}/check · {spouseName}{' '}
                  {formatCurrency(data.spouse_additional_per_check_cents)}/check
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {jurisdiction === 'california' ? (
          <div
            className={
              (data.remaining_gap_cents ?? 0) > 0 ? 'alert alert-info' : 'alert alert-success'
            }
          >
            <div>
              <strong>CA DE-4 Extra Per-Check Target</strong>
              <div>
                {userName} ({userChecks}/yr):{' '}
                <strong className="mono-value">
                  {formatCurrency(data.user_de4_extra_per_check_cents)}
                </strong>
                /check · {spouseName} ({spouseChecks}/yr):{' '}
                <strong className="mono-value">
                  {formatCurrency(data.spouse_de4_extra_per_check_cents)}
                </strong>
                /check
              </div>
              {(data.configured_extra_withheld_cents ?? 0) > 0 ? (
                <div className="field-hint">
                  Additional beyond configured DE-4 extra: {userName}{' '}
                  {formatCurrency(data.user_additional_per_check_cents)}/check · {spouseName}{' '}
                  {formatCurrency(data.spouse_additional_per_check_cents)}/check
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {jurisdiction === 'new_york' ? (
          <div
            className={
              (data.remaining_gap_cents ?? 0) > 0 ? 'alert alert-warning' : 'alert alert-success'
            }
          >
            <div>
              <strong>NY Form IT-2105 Recommendation</strong>
              <div>{data.recommendation || 'No NY shortfall detected.'}</div>
            </div>
          </div>
        ) : null}

        {jurisdiction !== 'federal' &&
        jurisdiction !== 'california' &&
        jurisdiction !== 'new_york' ? (
          <div
            className={
              (data.remaining_gap_cents ?? 0) > 0 ? 'alert alert-info' : 'alert alert-success'
            }
          >
            <div>
              <strong>{jurisdiction} State Target</strong>
              <div>
                {(data.remaining_gap_cents ?? 0) > 0
                  ? data.recommendation ||
                    `Remaining gap: ${formatCurrency(data.remaining_gap_cents)}`
                  : 'No additional state withholding needed.'}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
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

  function handleGoalViewChange(next: GoalView) {
    setGoalView(next);
    if (next === 'both') {
      setDetailBreakdownOpen(true);
    }
  }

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

  const loadInitialPlan = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await runWithholdingPlan({ target_year: initialTargetYear });
      setPlan(res);
      if (!formPopulatedRef.current) {
        populateFormFromPlan(res);
        formPopulatedRef.current = true;
      }
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to compute withholding plan.'));
    } finally {
      setLoading(false);
    }
  }, [initialTargetYear, populateFormFromPlan]);

  useEffect(() => {
    loadInitialPlan();
  }, [loadInitialPlan]);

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

  return (
    <section className="panel inspector-pane" aria-label="Next-Year Withholding Planner">
      <div className="inspector-header">
        <div className="inspector-title-group">
          <h2 className="inspector-filename">Next-Year W-4 &amp; State Withholding Planner</h2>
          <div className="inspector-path">
            Empirical paycheck baselines from parsed payslips combined with projected RSU vesting
            and safe-harbor vs. $0 April balance targets.
          </div>
          {plan ? (
            <div className="doc-item-badges">
              <span className="badge badge-year">Target Year: {plan.target_year}</span>
              <span className="badge">
                Split Share: {userName} {plan.split_user_share_pct}% / {spouseName}{' '}
                {(100 - Number(plan.split_user_share_pct || 50)).toFixed(2)}%
              </span>
            </div>
          ) : null}
        </div>
      </div>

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

      {plan?.prior_year_missing ? (
        <div className="alert alert-warning" role="status">
          <span>
            <strong>Prior-Year Return Missing or Unconfirmed:</strong> Confirmed prior-year tax
            totals for {Number(plan.target_year) - 1} are unavailable, so Safe Harbor defaults to
            90% of projected {plan.target_year} tax instead of 100%/110% prior-year safe harbor.
          </span>
        </div>
      ) : null}

      {plan?.ca_high_income_rule_applied ? (
        <div className="alert alert-warning" role="status">
          <span>
            <strong>California $1,000,000+ AGI Safe Harbor Rule Applied:</strong> Because projected
            CA AGI is $1,000,000 or higher (MFJ), FTB eliminates the 110% prior-year safe harbor and
            requires 90% of current-year projected California tax.
          </span>
        </div>
      ) : null}

      {loading && !plan ? (
        <div className="empty-state">
          <h3 className="empty-state-title">Loading empirical payslip baselines...</h3>
        </div>
      ) : null}

      {plan ? (
        <div className="tables-stack">
          {/* Desktop 2-Column Split: What-If Levers (left) + Recommended Paycheck Actions (right) */}
          <div className="planner-split-grid">
            <div className="table-card planner-levers-col">
              <div className="table-card-header">What-If Levers</div>
              <form className="inspector-pane" onSubmit={handleRecalculate}>
                <div className="field-group">
                  <span className="field-label">Withholding Goal</span>
                  <div className="segmented" role="group" aria-label="Withholding goal mode">
                    <button
                      type="button"
                      className={`segmented-btn ${
                        goalView === 'safe_harbor' ? 'segmented-btn-active' : ''
                      }`}
                      onClick={() => handleGoalViewChange('safe_harbor')}
                    >
                      Safe Harbor
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${
                        goalView === 'zero_april' ? 'segmented-btn-active' : ''
                      }`}
                      onClick={() => handleGoalViewChange('zero_april')}
                    >
                      $0 April
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${
                        goalView === 'both' ? 'segmented-btn-active' : ''
                      }`}
                      onClick={() => handleGoalViewChange('both')}
                    >
                      Compare Both
                    </button>
                  </div>
                </div>

                <div className="meta-grid">
                  <div className="field-group">
                    <label className="field-label" htmlFor="wp-target-year">
                      Target Tax Year
                    </label>
                    <input
                      id="wp-target-year"
                      type="number"
                      min="2000"
                      max="2099"
                      step="1"
                      className="text-input"
                      value={targetYear}
                      onChange={(e) => setTargetYear(e.target.value)}
                    />
                  </div>

                  <div className="field-group">
                    <label className="field-label" htmlFor="wp-scenario-price">
                      RSU Scenario Price ($)
                    </label>
                    <input
                      id="wp-scenario-price"
                      type="text"
                      className="text-input"
                      placeholder="Use grant default"
                      value={scenarioPrice}
                      onChange={(e) => setScenarioPrice(e.target.value)}
                    />
                  </div>

                  <div className="field-group">
                    <label className="field-label" htmlFor="wp-rsu-fed-rate">
                      RSU Fed Supplemental Rate
                    </label>
                    <select
                      id="wp-rsu-fed-rate"
                      className="select-input"
                      value={rsuFedSuppRate}
                      onChange={(e) => setRsuFedSuppRate(e.target.value)}
                    >
                      <option value="0.22">22% (0.22 Default)</option>
                      <option value="0.37">37% (0.37 High-Income)</option>
                    </select>
                  </div>

                  {caActive ? (
                    <div className="field-group">
                      <label className="field-label" htmlFor="wp-rsu-ca-rate">
                        RSU CA Supplemental Rate
                      </label>
                      <input
                        id="wp-rsu-ca-rate"
                        type="text"
                        className="text-input"
                        value={rsuCaSuppRate}
                        onChange={(e) => setRsuCaSuppRate(e.target.value)}
                      />
                    </div>
                  ) : null}
                </div>

                <details className="disclosure-panel" data-testid="planner-secondary-fields">
                  <summary className="disclosure-summary">
                    Edit salaries, retirement, extra withholding &amp; split rules
                  </summary>
                  <div className="disclosure-body form-stack">
                    <div className="planner-subsection">
                      <div className="section-kicker">Income &amp; Pre-Tax Retirement</div>
                      <div className="meta-grid">
                        <div className="field-group">
                          <label className="field-label" htmlFor="wp-user-salary">
                            {userName} Annual Salary ($)
                          </label>
                          <input
                            id="wp-user-salary"
                            type="text"
                            className="text-input"
                            value={userAnnualSalary}
                            onChange={(e) => setUserAnnualSalary(e.target.value)}
                          />
                        </div>

                        <div className="field-group">
                          <label className="field-label" htmlFor="wp-spouse-salary">
                            {spouseName} Annual Salary ($)
                          </label>
                          <input
                            id="wp-spouse-salary"
                            type="text"
                            className="text-input"
                            value={spouseAnnualSalary}
                            onChange={(e) => setSpouseAnnualSalary(e.target.value)}
                          />
                        </div>

                        <div className="field-group">
                          <label className="field-label" htmlFor="wp-user-401k">
                            {userName} Annual 401(k) ($)
                          </label>
                          <input
                            id="wp-user-401k"
                            type="text"
                            className="text-input"
                            value={userAnnual401k}
                            onChange={(e) => setUserAnnual401k(e.target.value)}
                          />
                        </div>

                        <div className="field-group">
                          <label className="field-label" htmlFor="wp-user-hsa">
                            {userName} Annual HSA ($)
                          </label>
                          <input
                            id="wp-user-hsa"
                            type="text"
                            className="text-input"
                            value={userAnnualHsa}
                            onChange={(e) => setUserAnnualHsa(e.target.value)}
                          />
                        </div>

                        <div className="field-group">
                          <label className="field-label" htmlFor="wp-spouse-ret">
                            {spouseName} Annual Retirement ($)
                          </label>
                          <input
                            id="wp-spouse-ret"
                            type="text"
                            className="text-input"
                            value={spouseAnnualRetirement}
                            onChange={(e) => setSpouseAnnualRetirement(e.target.value)}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="planner-subsection">
                      <div className="section-kicker">Extra Per-Check Elections &amp; Split</div>
                      <div className="meta-grid">
                        <div className="field-group">
                          <label className="field-label" htmlFor="wp-user-extra-fed">
                            {userName} Extra Fed / Check ($ W-4 4c)
                          </label>
                          <input
                            id="wp-user-extra-fed"
                            type="text"
                            className="text-input"
                            value={userExtraFedPerCheck}
                            onChange={(e) => setUserExtraFedPerCheck(e.target.value)}
                          />
                        </div>

                        <div className="field-group">
                          <label className="field-label" htmlFor="wp-spouse-extra-fed">
                            {spouseName} Extra Fed / Check ($ W-4 4c)
                          </label>
                          <input
                            id="wp-spouse-extra-fed"
                            type="text"
                            className="text-input"
                            value={spouseExtraFedPerCheck}
                            onChange={(e) => setSpouseExtraFedPerCheck(e.target.value)}
                          />
                        </div>

                        {caActive ? (
                          <>
                            <div className="field-group">
                              <label className="field-label" htmlFor="wp-user-extra-ca">
                                {userName} Extra CA / Check ($ DE-4)
                              </label>
                              <input
                                id="wp-user-extra-ca"
                                type="text"
                                className="text-input"
                                value={userExtraCaPerCheck}
                                onChange={(e) => setUserExtraCaPerCheck(e.target.value)}
                              />
                            </div>

                            <div className="field-group">
                              <label className="field-label" htmlFor="wp-spouse-extra-ca">
                                {spouseName} Extra CA / Check ($ DE-4)
                              </label>
                              <input
                                id="wp-spouse-extra-ca"
                                type="text"
                                className="text-input"
                                value={spouseExtraCaPerCheck}
                                onChange={(e) => setSpouseExtraCaPerCheck(e.target.value)}
                              />
                            </div>
                          </>
                        ) : null}

                        <div className="field-group">
                          <label className="field-label" htmlFor="wp-split-strategy">
                            Gap Split Strategy
                          </label>
                          <select
                            id="wp-split-strategy"
                            className="select-input"
                            value={splitStrategy}
                            onChange={(e) => setSplitStrategy(e.target.value as SplitStrategy)}
                          >
                            <option value="income_proportional">Income Proportional</option>
                            <option value="user_only">{userName} Only (100% / 0%)</option>
                            <option value="spouse_only">{spouseName} Only (0% / 100%)</option>
                            <option value="50_50">50 / 50 Equal Split</option>
                          </select>
                        </div>
                      </div>
                    </div>
                  </div>
                </details>

                <div className="modal-actions">
                  <button type="submit" className="btn btn-primary btn-full" disabled={submitting}>
                    {submitting ? 'Recalculating...' : 'Recalculate Plan'}
                  </button>
                </div>
              </form>
            </div>

            {/* Right: Answer-First Recommended Paycheck Changes */}
            {safeHarbor && zeroApril ? (
              <div className="inspector-section planner-targets-col">
                <div className="section-header-row">
                  <div>
                    <span className="section-kicker">Recommended Paycheck Actions</span>
                    <h3 className="section-title">
                      {plan.target_year} W-4 Step 4(c){caActive ? ' & CA DE-4' : ''} Targets
                    </h3>
                  </div>
                  <span className="badge badge-year">
                    {goalView === 'zero_april' ? '$0 April Target' : 'Safe Harbor Target'}
                  </span>
                </div>

                {(() => {
                  const activeGoal = goalView === 'zero_april' ? zeroApril : safeHarbor;
                  const userChecks = Number(plan.paychecks_per_year?.user || 24);
                  const spouseChecks = Number(plan.paychecks_per_year?.spouse || 12);
                  const fedGoal = activeGoal?.federal;
                  const caGoal = caActive ? activeGoal?.california || null : null;
                  const nyGoal = nyActive ? activeGoal?.new_york || null : null;

                  return (
                    <>
                      <div className="two-col-grid">
                        <div className="target-card">
                          <div className="section-header-row">
                            <strong>
                              {userName} ({userChecks}/yr)
                            </strong>
                          </div>
                          <div className="meta-grid">
                            <div className="meta-card">
                              <div className="meta-card-label">W-4 Step 4(c) / Check</div>
                              <div className="target-num">
                                {formatCurrency(fedGoal?.user_w4_step4c_per_check_cents)}
                              </div>
                              <div className="field-hint">
                                Delta:{' '}
                                {formatCurrency(fedGoal?.user_additional_per_check_cents, {
                                  showSign: true,
                                })}
                              </div>
                            </div>
                            {caGoal ? (
                              <div className="meta-card">
                                <div className="meta-card-label">CA DE-4 Extra / Check</div>
                                <div className="target-num">
                                  {formatCurrency(caGoal.user_de4_extra_per_check_cents)}
                                </div>
                                <div className="field-hint">
                                  Delta:{' '}
                                  {formatCurrency(caGoal.user_additional_per_check_cents, {
                                    showSign: true,
                                  })}
                                </div>
                              </div>
                            ) : null}
                          </div>
                        </div>

                        <div className="target-card">
                          <div className="section-header-row">
                            <strong>
                              {spouseName} ({spouseChecks}/yr)
                            </strong>
                          </div>
                          <div className="meta-grid">
                            <div className="meta-card">
                              <div className="meta-card-label">W-4 Step 4(c) / Check</div>
                              <div className="target-num">
                                {formatCurrency(fedGoal?.spouse_w4_step4c_per_check_cents)}
                              </div>
                              <div className="field-hint">
                                Delta:{' '}
                                {formatCurrency(fedGoal?.spouse_additional_per_check_cents, {
                                  showSign: true,
                                })}
                              </div>
                            </div>
                            {caGoal ? (
                              <div className="meta-card">
                                <div className="meta-card-label">CA DE-4 Extra / Check</div>
                                <div className="target-num">
                                  {formatCurrency(caGoal.spouse_de4_extra_per_check_cents)}
                                </div>
                                <div className="field-hint">
                                  Delta:{' '}
                                  {formatCurrency(caGoal.spouse_additional_per_check_cents, {
                                    showSign: true,
                                  })}
                                </div>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      {nyGoal ? (
                        <div
                          className={
                            (nyGoal.remaining_gap_cents ?? 0) > 0
                              ? 'alert alert-warning'
                              : 'alert alert-success'
                          }
                        >
                          <div>
                            <strong>NY Form IT-2105 Recommendation</strong>
                            <div>{nyGoal.recommendation || 'No NY shortfall detected.'}</div>
                          </div>
                        </div>
                      ) : null}
                    </>
                  );
                })()}
              </div>
            ) : null}
          </div>

          {/* Collapsible Deep-Dive 1: Detailed Safe Harbor vs $0 April Breakdown */}
          {safeHarbor && zeroApril ? (
            <details
              className="disclosure-panel"
              data-testid="planner-detail-breakdown"
              open={detailBreakdownOpen}
              onToggle={(e) => setDetailBreakdownOpen(e.currentTarget.open)}
            >
              <summary className="disclosure-summary">
                Detailed Jurisdiction Breakdown (
                {goalView === 'both'
                  ? 'Safe Harbor vs. $0 April Balance'
                  : goalView === 'zero_april'
                    ? '$0 April Balance'
                    : 'Safe Harbor'}
                )
              </summary>
              <div className="disclosure-body">
                <div className={goalView === 'both' ? 'two-col-grid' : 'tables-stack'}>
                  {goalView === 'safe_harbor' || goalView === 'both' ? (
                    <div className="tables-stack">
                      <div className="section-kicker">Safe Harbor (Penalty-Free Minimum)</div>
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
                    </div>
                  ) : null}

                  {goalView === 'zero_april' || goalView === 'both' ? (
                    <div className="tables-stack">
                      <div className="section-kicker">Zero April Balance (100% Projected Tax)</div>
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
                    </div>
                  ) : null}
                </div>
              </div>
            </details>
          ) : null}

          {/* Collapsible Deep-Dive 2: Detected Empirical Baselines */}
          <details className="disclosure-panel">
            <summary className="disclosure-summary">
              Detected Empirical Baselines ({userName}:{' '}
              {userBase?.found ? 'Payslip detected' : 'No payslips'} · {spouseName}:{' '}
              {spouseBase?.found ? 'Payslip detected' : 'No payslips'})
            </summary>
            <div className="disclosure-body">
              <div className="two-col-grid">
                <div className="table-card">
                  <div className="table-card-header section-header-row">
                    <span>
                      {userName} — {userBase?.institution || 'Primary Employer'}
                    </span>
                    <span
                      className={userBase?.found ? 'badge badge-extracted' : 'badge badge-scanned'}
                    >
                      {userBase?.found ? 'Payslip Detected' : 'No Payslips'}
                    </span>
                  </div>
                  <div className="inspector-pane">
                    <div className="meta-grid">
                      <div className="meta-card">
                        <div className="meta-card-label">Pay Frequency</div>
                        <div className="meta-card-value">
                          {formatPayFrequency(userBase?.pay_periods_per_year)}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Latest Period End</div>
                        <div className="meta-card-value mono-value">
                          {userBase?.latest_pay_period_end || '—'}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Base Salary / Check</div>
                        <div className="meta-card-value mono-value">
                          {formatCurrency(userBase?.regular_salary_cents)}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Annualized Salary</div>
                        <div className="meta-card-value mono-value">
                          {formatCurrency(userBase?.annual_salary_cents)}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Fed / Check</div>
                        <div className="meta-card-value mono-value">
                          {formatCurrency(userBase?.withholding_fed_cents)}
                          {(userBase?.withholding_fed_extra_cents ?? 0) > 0
                            ? ` (+${formatCurrency(userBase?.withholding_fed_extra_cents)} extra)`
                            : ''}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">CA / Check</div>
                        <div className="meta-card-value mono-value">
                          {formatCurrency(userBase?.withholding_ca_cents)}
                        </div>
                      </div>
                    </div>
                    <div className="meta-card">
                      <div className="meta-card-label">Current W-4 / DE-4 Elections</div>
                      <div className="meta-card-value">
                        {formatElectionsSummary(userBase?.withholding_elections).map((line, i) => (
                          <div key={i} className="mono-value">
                            {line}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="table-card">
                  <div className="table-card-header section-header-row">
                    <span>
                      {spouseName} — {spouseBase?.institution || 'Spouse Employer'}
                    </span>
                    <span
                      className={
                        spouseBase?.found ? 'badge badge-extracted' : 'badge badge-scanned'
                      }
                    >
                      {spouseBase?.found ? 'Payslip Detected' : 'No Payslips'}
                    </span>
                  </div>
                  <div className="inspector-pane">
                    <div className="meta-grid">
                      <div className="meta-card">
                        <div className="meta-card-label">Pay Frequency</div>
                        <div className="meta-card-value">
                          {formatPayFrequency(spouseBase?.pay_periods_per_year)}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Latest Period End</div>
                        <div className="meta-card-value mono-value">
                          {spouseBase?.latest_pay_period_end || spouseBase?.pay_period_label || '—'}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Base Salary / Check</div>
                        <div className="meta-card-value mono-value">
                          {formatCurrency(spouseBase?.regular_salary_cents)}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Annualized Salary</div>
                        <div className="meta-card-value mono-value">
                          {formatCurrency(spouseBase?.annual_salary_cents)}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">Fed / Check</div>
                        <div className="meta-card-value mono-value">
                          {formatCurrency(spouseBase?.withholding_fed_cents)}
                          {(spouseBase?.withholding_fed_extra_cents ?? 0) > 0
                            ? ` (+${formatCurrency(spouseBase?.withholding_fed_extra_cents)} extra)`
                            : ''}
                        </div>
                      </div>
                      <div className="meta-card">
                        <div className="meta-card-label">CA / Check</div>
                        <div className="meta-card-value mono-value">
                          {formatCurrency(spouseBase?.withholding_ca_cents)}
                        </div>
                      </div>
                    </div>
                    <div className="doc-item-badges">
                      <span className="badge">
                        CA Agency / Unit: {spouseBase?.agency_unit || 'Not detected'}
                      </span>
                      <span
                        className={
                          spouseBase?.casdi_covered
                            ? 'badge badge-extracted'
                            : 'badge badge-scanned'
                        }
                      >
                        {spouseBase?.casdi_covered
                          ? `CASDI Covered (${formatCurrency(spouseBase?.withholding_casdi_cents)}/check)`
                          : 'CASDI Exempt (No CASDI detected)'}
                      </span>
                    </div>
                    <div className="meta-card">
                      <div className="meta-card-label">Current W-4 / DE-4 Elections</div>
                      <div className="meta-card-value">
                        {formatElectionsSummary(spouseBase?.withholding_elections).map(
                          (line, i) => (
                            <div key={i} className="mono-value">
                              {line}
                            </div>
                          ),
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </details>

          {/* Collapsible Deep-Dive 3: Projected Income & Withholding + Annual Taxes Summary */}
          {projIncome && projWh && annualTaxes ? (
            <details className="disclosure-panel">
              <summary className="disclosure-summary">
                Projected {plan.target_year} Income, Withholding &amp; Tax Liability (Combined Tax:{' '}
                {formatCurrency(annualTaxes.combined?.total_income_tax_cents)})
              </summary>
              <div className="disclosure-body tables-stack">
                <div className="two-col-grid">
                  <div className="table-card">
                    <div className="table-card-header">Projected Income Breakdown</div>
                    <div className="table-scroll">
                      <table className="data-table">
                        <tbody>
                          <tr>
                            <td>{userName} Annual Salary</td>
                            <td className="mono-value">
                              {formatCurrency(projIncome.user_annual_salary_cents)}
                            </td>
                          </tr>
                          <tr>
                            <td>{spouseName} Annual Salary</td>
                            <td className="mono-value">
                              {formatCurrency(projIncome.spouse_annual_salary_cents)}
                            </td>
                          </tr>
                          <tr>
                            <td>RSU Total Gross</td>
                            <td className="mono-value">
                              {formatCurrency(projIncome.rsu_total_gross_cents)}
                            </td>
                          </tr>
                          {caActive || nyActive ? (
                            <tr>
                              <td>RSU State Allocation</td>
                              <td className="mono-value">
                                {caActive
                                  ? `CA ${formatCurrency(projIncome.rsu_ca_sourced_cents)}`
                                  : ''}
                                {caActive && nyActive ? ' / ' : ''}
                                {nyActive
                                  ? `NY ${formatCurrency(projIncome.rsu_ny_sourced_cents)}`
                                  : ''}
                              </td>
                            </tr>
                          ) : null}
                          <tr>
                            <td>Pre-Tax 401(k) / Retirement</td>
                            <td className="mono-value">
                              {formatCurrency(
                                (projIncome.user_annual_401k_cents || 0) +
                                  (projIncome.spouse_annual_retirement_cents || 0),
                              )}
                            </td>
                          </tr>
                          <tr>
                            <td>
                              {userName} HSA (Fed Exempt{caActive ? ', CA Add-Back' : ''})
                            </td>
                            <td className="mono-value">
                              {formatCurrency(projIncome.user_annual_hsa_cents)}
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="table-card">
                    <div className="table-card-header">
                      Projected Withholding Breakdown (RSU Fed{' '}
                      {formatPercent(projWh.rsu_rates?.fed ?? 0.22, { isFraction: true })} · CA{' '}
                      {formatPercent(projWh.rsu_rates?.ca ?? 0.1023, { isFraction: true })})
                    </div>
                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Jurisdiction</th>
                            <th>Paycheck Baseline</th>
                            <th>RSU Supp.</th>
                            <th>Planned Extra</th>
                            <th>Total Withheld</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td>Federal</td>
                            <td className="mono-value">
                              {formatCurrency(
                                (projWh.federal?.user_scaled_paycheck_cents || 0) +
                                  (projWh.federal?.spouse_scaled_paycheck_cents || 0),
                              )}
                            </td>
                            <td className="mono-value">
                              {formatCurrency(projWh.federal?.rsu_supplemental_cents)}
                            </td>
                            <td className="mono-value">
                              {formatCurrency(projWh.federal?.configured_extra_cents)}
                            </td>
                            <td className="mono-value">
                              <strong>{formatCurrency(projWh.federal?.total_cents)}</strong>
                            </td>
                          </tr>
                          {caActive ? (
                            <tr>
                              <td>California</td>
                              <td className="mono-value">
                                {formatCurrency(
                                  (projWh.california?.user_scaled_paycheck_cents || 0) +
                                    (projWh.california?.spouse_scaled_paycheck_cents || 0),
                                )}
                              </td>
                              <td className="mono-value">
                                {formatCurrency(projWh.california?.rsu_supplemental_cents)}
                              </td>
                              <td className="mono-value">
                                {formatCurrency(projWh.california?.configured_extra_cents)}
                              </td>
                              <td className="mono-value">
                                <strong>{formatCurrency(projWh.california?.total_cents)}</strong>
                              </td>
                            </tr>
                          ) : null}
                          {nyActive ? (
                            <tr>
                              <td>New York</td>
                              <td className="mono-value">$0.00</td>
                              <td className="mono-value">
                                {formatCurrency(projWh.new_york?.rsu_supplemental_cents)}
                              </td>
                              <td className="mono-value">$0.00</td>
                              <td className="mono-value">
                                <strong>{formatCurrency(projWh.new_york?.total_cents)}</strong>
                              </td>
                            </tr>
                          ) : null}
                          {activeStates
                            .filter((st) => st !== 'CA' && st !== 'NY')
                            .map((st) => (
                              <tr key={`wh-row-${st}`}>
                                <td>{annualTaxes?.states?.[st]?.state_name || st}</td>
                                <td className="mono-value">$0.00</td>
                                <td className="mono-value">$0.00</td>
                                <td className="mono-value">$0.00</td>
                                <td className="mono-value">
                                  <strong>{formatCurrency(projWh[st]?.total_cents || 0)}</strong>
                                </td>
                              </tr>
                            ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                <div className="table-card">
                  <div className="table-card-header">
                    Projected {plan.target_year} Annual Taxes Summary (MFJ)
                  </div>
                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Jurisdiction</th>
                          <th>AGI</th>
                          <th>Taxable Income</th>
                          <th>Total Tax</th>
                          <th>Projected Withheld</th>
                          <th>Projected Balance Due</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td>Federal</td>
                          <td className="mono-value">
                            {formatCurrency(annualTaxes.federal?.agi_cents)}
                          </td>
                          <td className="mono-value">
                            {formatCurrency(annualTaxes.federal?.taxable_income_cents)}
                          </td>
                          <td className="mono-value">
                            {formatCurrency(annualTaxes.federal?.total_tax_cents)}
                          </td>
                          <td className="mono-value">
                            {formatCurrency(annualTaxes.federal?.withheld_cents)}
                          </td>
                          <td className="mono-value">
                            {formatCurrency(annualTaxes.federal?.balance_due_cents, {
                              showSign: true,
                            })}
                          </td>
                        </tr>
                        {activeStates.map((st) => {
                          const stObj = annualTaxes?.states?.[st];
                          if (st === 'CA' && annualTaxes.california) {
                            return (
                              <tr key="tax-row-CA">
                                <td>California</td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.california?.agi_cents)}
                                </td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.california?.taxable_income_cents)}
                                </td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.california?.total_tax_cents)}
                                </td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.california?.withheld_cents)}
                                </td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.california?.balance_due_cents, {
                                    showSign: true,
                                  })}
                                </td>
                              </tr>
                            );
                          }
                          if (st === 'NY' && annualTaxes.new_york) {
                            return (
                              <tr key="tax-row-NY">
                                <td>New York (IT-203)</td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.new_york?.agi_cents)}
                                </td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.new_york?.ny_sourced_wages_cents)}{' '}
                                  (NY)
                                </td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.new_york?.total_tax_cents)}
                                </td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.new_york?.withheld_cents)}
                                </td>
                                <td className="mono-value">
                                  {formatCurrency(annualTaxes.new_york?.balance_due_cents, {
                                    showSign: true,
                                  })}
                                </td>
                              </tr>
                            );
                          }
                          if (!stObj) {
                            return null;
                          }
                          return (
                            <tr key={`tax-row-${st}`}>
                              <td>{stObj.state_name || st}</td>
                              <td className="mono-value">{formatCurrency(stObj.agi_cents)}</td>
                              <td className="mono-value">
                                {formatCurrency(stObj.taxable_income_cents)}
                              </td>
                              <td className="mono-value">
                                {formatCurrency(stObj.total_tax_cents)}
                              </td>
                              <td className="mono-value">{formatCurrency(stObj.withheld_cents)}</td>
                              <td className="mono-value">
                                {formatCurrency(stObj.balance_due_cents, { showSign: true })}
                              </td>
                            </tr>
                          );
                        })}
                        <tr>
                          <td>
                            <strong>Combined Income Tax</strong>
                          </td>
                          <td>—</td>
                          <td>—</td>
                          <td className="mono-value">
                            <strong>
                              {formatCurrency(annualTaxes.combined?.total_income_tax_cents)}
                            </strong>
                          </td>
                          <td className="mono-value">
                            <strong>
                              {formatCurrency(annualTaxes.combined?.total_withheld_cents)}
                            </strong>
                          </td>
                          <td className="mono-value">
                            <strong>
                              {formatCurrency(annualTaxes.combined?.total_balance_due_cents, {
                                showSign: true,
                              })}
                            </strong>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
