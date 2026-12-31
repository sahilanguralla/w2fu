import {
  computeWealthProjectionSeries,
  type AccountRecord,
  type GrantOwnerRole,
  type OwnerRole,
  type StockPriceServicePort,
  type StockQuoteRecord,
  type WealthDataSource,
  type WealthExpenseConfidence,
  type WealthExpenseMode,
  type WealthOwnerScope,
  type WealthProjectionExpenseProvenance,
  type WealthProjectionPaycheckProvenance,
  type WealthProjectionQuery,
  type WealthProjectionResponse,
  type WealthProjectionRsuYearInput,
  type WealthProjectionServicePort,
} from '@w2fu/shared';
import type { DatabasePort } from '../types/db.js';
import { Decimal, HUNDRED, ZERO, parseDecimal, roundCents } from '../decimal.js';
import { reconcileTaxYear } from '../reconciliation.js';
import { computeGrantAllocation } from '../rsu-schedule.js';
import { resolveActiveStates } from '../state-registry.js';
import { normalizeTicker } from '../stock-price-service.js';
import { computeAnnualTaxes, type TaxInput } from '../tax-engine.js';
import { getDefaultTaxConfig } from '../tax-tables.js';
import { extractEmpiricalBaselines } from '../withholding-planner.js';
import {
  classifyAccountWealthBucket,
  resolveEffectiveSnapshotBalanceCents,
  WealthAnalyticsService,
} from './wealth-analytics-service.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;
const RSU_FED_SUPP_RATE = new Decimal('0.22');
const RSU_CA_SUPP_RATE = new Decimal('0.1023');
const RSU_NY_SUPP_RATE = new Decimal('0.1170');
const STATUTORY_401K_LIMIT_CENTS = 2_350_000; // $23,500
const STATUTORY_HSA_SINGLE_LIMIT_CENTS = 430_000; // $4,300
const STATUTORY_HSA_FAMILY_LIMIT_CENTS = 855_000; // $8,550
const ROTH_401K_LABEL_RE =
  /\b(roth\s*401\s*\(?k\)?|after[\s-]*tax\s*401\s*\(?k\)?|401\s*\(?k\)?\s*roth)\b/i;
const MIN_EXPENSE_SPAN_DAYS = 14;
const DAYS_PER_MONTH = new Decimal('30.4375');

function toIsoDate(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.length >= 10) {
    const head = value.slice(0, 10);
    if (!ISO_DATE_RE.test(head)) return null;
    const [y, m, d] = head.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m! - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return head;
  }
  return null;
}

function addYearsIso(isoDate: string, years: number): string {
  const [y = 2026, m = 1, d = 1] = isoDate.split('-').map(Number);
  const targetYear = y + years;
  // Clamp Feb 29 on non-leap years to Feb 28
  const lastDayOfMonth = new Date(Date.UTC(targetYear, m, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDayOfMonth);
  return `${String(targetYear).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function diffDaysIso(laterIso: string, earlierIso: string): number {
  const a = Date.parse(`${laterIso}T00:00:00Z`);
  const b = Date.parse(`${earlierIso}T00:00:00Z`);
  return Math.round((a - b) / MS_PER_DAY);
}

function normalizeOwnerScope(raw: unknown): WealthOwnerScope {
  if (raw === 'overall' || raw === 'user' || raw === 'spouse' || raw === 'joint') return raw;
  return 'overall';
}

function normalizeCurrency(raw: string | null | undefined): string {
  return (raw ?? 'USD').trim().toUpperCase() || 'USD';
}

function getOwnershipMultiplier(
  accountOwner: OwnerRole,
  scope: WealthOwnerScope,
  includeHalfJoint: boolean,
): number {
  if (scope === 'overall') return 1;
  if (scope === 'joint') return accountOwner === 'joint' ? 1 : 0;
  if (accountOwner === scope) return 1;
  if (accountOwner === 'joint' && includeHalfJoint) return 0.5;
  return 0;
}

function applyWeight(cents: number, weight: number): number {
  if (weight === 1) return cents;
  if (weight === 0) return 0;
  return roundCents(new Decimal(cents).times(weight));
}

function getSafeTicker(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    return normalizeTicker(raw);
  } catch {
    return null;
  }
}

export interface WealthProjectionServiceOptions {
  db: DatabasePort;
  stockPriceService?: StockPriceServicePort | null;
  wealthAnalyticsService?: WealthAnalyticsService | null;
  now?: () => Date;
}

export class WealthProjectionService implements WealthProjectionServicePort {
  private readonly db: DatabasePort;

  private readonly stockPriceService: StockPriceServicePort | null;

  private readonly wealthAnalyticsService: WealthAnalyticsService;

  private readonly now: () => Date;

  constructor(opts: WealthProjectionServiceOptions) {
    this.db = opts.db;
    this.stockPriceService = opts.stockPriceService ?? null;
    this.wealthAnalyticsService =
      opts.wealthAnalyticsService ??
      new WealthAnalyticsService({
        db: opts.db,
        stockPriceService: opts.stockPriceService ?? null,
        now: opts.now,
      });
    this.now = opts.now ?? (() => new Date());
  }

  private resolveAsOfDate(raw?: string): string {
    return toIsoDate(raw) ?? this.now().toISOString().slice(0, 10);
  }

  private async computeStartingBalances(opts: {
    owner: WealthOwnerScope;
    includeHalfJoint: boolean;
    deductCardsFromAccessible: boolean;
    asOfDate: string;
  }): Promise<{
    accessibleCents: number;
    retirementInvestableCents: number;
    realEstateOtherNetCents: number;
  }> {
    const allActiveAccounts = await this.db.listAccounts({ activeOnly: true });
    const eligible = allActiveAccounts.filter(
      (a) => a.include_in_net_worth !== false && normalizeCurrency(a.currency) === 'USD',
    );
    const ids = eligible.map((a) => a.id);
    if (ids.length === 0) {
      return {
        accessibleCents: 0,
        retirementInvestableCents: 0,
        realEstateOtherNetCents: 0,
      };
    }

    const snapshots = await this.db.listWealthBalanceSnapshots({
      accountIds: ids,
      toDate: opts.asOfDate,
    });
    const acctById = new Map<number, AccountRecord>(eligible.map((a) => [a.id, a]));
    const latestByAcct = new Map<number, { date: string; effectiveCents: number }>();

    for (const snap of snapshots) {
      const date = toIsoDate(snap.snapshot_date);
      if (!date) continue;
      const acct = acctById.get(snap.account_id);
      if (!acct) continue;
      const prev = latestByAcct.get(snap.account_id);
      if (!prev || date >= prev.date) {
        const effectiveCents = resolveEffectiveSnapshotBalanceCents(
          {
            balance_cents: Number(snap.balance_cents),
            available_balance_cents:
              snap.available_balance_cents !== null && snap.available_balance_cents !== undefined
                ? Number(snap.available_balance_cents)
                : null,
            source: snap.source,
          },
          acct,
        );
        latestByAcct.set(snap.account_id, { date, effectiveCents });
      }
    }

    let accessibleCents = 0;
    let retirementInvestableCents = 0;
    let realEstateOtherNetCents = 0;

    for (const acct of eligible) {
      const weight = getOwnershipMultiplier(acct.owner, opts.owner, opts.includeHalfJoint);
      if (weight <= 0) continue;
      const latest = latestByAcct.get(acct.id);
      if (!latest) continue;
      const weighted = applyWeight(latest.effectiveCents, weight);
      const bucket = classifyAccountWealthBucket(acct, opts.deductCardsFromAccessible);
      if (bucket === 'accessible') {
        accessibleCents += weighted;
      } else if (
        acct.tax_wrapper === 'tax_deferred_401k_ira' ||
        acct.tax_wrapper === 'roth' ||
        acct.tax_wrapper === 'hsa' ||
        acct.tax_wrapper === '529'
      ) {
        retirementInvestableCents += weighted;
      } else {
        realEstateOtherNetCents += weighted;
      }
    }

    return {
      accessibleCents,
      retirementInvestableCents,
      realEstateOtherNetCents,
    };
  }

  private async computePaycheckProvenance(
    owner: WealthOwnerScope,
    asOfDate: string,
  ): Promise<WealthProjectionPaycheckProvenance> {
    if (owner === 'joint') {
      return {
        source_tax_year: null,
        payslip_count: 0,
        earners_included: [],
        has_data: false,
        auto_annual_net_paycheck_cents: 0,
        auto_annual_retirement_contrib_cents: 0,
      };
    }

    const currentYear = Number(asOfDate.slice(0, 4));
    const candidateYears = [currentYear, currentYear - 1].filter((y) => y >= 2020);
    const [accounts, householdSettings] = await Promise.all([
      this.db.listAccounts({ activeOnly: false }),
      this.db.getHouseholdSettings(),
    ]);
    const accountsById = new Map<number, AccountRecord>(accounts.map((a) => [a.id, a]));
    const targetEarners: GrantOwnerRole[] = owner === 'overall' ? ['user', 'spouse'] : [owner];

    for (const taxYear of candidateYears) {
      const [docs, items] = await Promise.all([
        this.db.listDocuments({ taxYear, includeArchived: false }),
        this.db.listLineItems({ taxYear, activeDocsOnly: true }),
      ]);
      const payslipDocs = docs.filter((d) => d.doc_category === 'payslip');
      if (payslipDocs.length === 0) continue;

      const recon = reconcileTaxYear(docs, items, accountsById);
      const effectiveItems = items.map((it) => {
        const upd = recon.statusUpdates.get(it.id);
        return upd ? { ...it, reconciliation_status: upd[0], reconciliation_note: upd[1] } : it;
      });
      const baselines = extractEmpiricalBaselines(docs, effectiveItems);

      const activeEarners = targetEarners.filter((role) => baselines[role].found);
      if (activeEarners.length === 0) continue;

      const payslipDocIds = new Set(payslipDocs.map((d) => d.id));
      const taxCfgRow = await this.db.getTaxConfig(Math.max(2025, taxYear));
      const taxCfg = taxCfgRow?.config_json ?? getDefaultTaxConfig(Math.max(2025, taxYear));
      const detectedStates = new Set<string>();
      for (const it of effectiveItems) {
        if (it.state_code) detectedStates.add(it.state_code.toUpperCase());
      }
      const stateResolution = resolveActiveStates({
        detectedStates: Array.from(detectedStates),
        stateSettings: householdSettings.state_settings,
      });
      const residentState = stateResolution.effective_resident_state ?? 'CA';
      const hsaCap =
        householdSettings.filing_status === 'mfj'
          ? STATUTORY_HSA_FAMILY_LIMIT_CENTS
          : STATUTORY_HSA_SINGLE_LIMIT_CENTS;

      let totalAnnualRegularGross = 0;
      let totalAnnualPretax401k = 0;
      let totalAnnualPretaxHsa = 0;
      let totalAnnualPretaxBenefits = 0;
      let totalAnnualRoth401k = 0;
      let userFedWages = 0;
      let spouseFedWages = 0;
      let userCaWages = 0;
      let spouseCaWages = 0;
      let userFicaWages = 0;
      let spouseFicaWages = 0;
      let userCasdiWages = 0;
      let spouseCasdiWages = 0;
      let totalPayslipCount = 0;

      for (const role of activeEarners) {
        const b = baselines[role];
        const periodsPerYear = Math.max(1, b.pay_periods_per_year || 24);
        const ownerPayslips = payslipDocs.filter((d) => d.doc_owner === role);
        totalPayslipCount += ownerPayslips.length;
        const ownerDocIds = new Set(ownerPayslips.map((d) => d.id));
        const observedPeriods = Math.max(1, ownerPayslips.length);
        const isNearlyFullYear = observedPeriods >= periodsPerYear * 0.8;

        let ytdPretax401k = 0;
        let ytdPretaxHsa = 0;
        let ytdRoth401k = 0;
        let periodPretax401kSum = 0;
        let periodPretaxHsaSum = 0;
        let periodRoth401kSum = 0;

        for (const it of effectiveItems) {
          if (!payslipDocIds.has(it.document_id) || !ownerDocIds.has(it.document_id)) continue;
          if (it.confidence_status === 'excluded' || it.reconciliation_status === 'excluded_user') {
            continue;
          }
          const amt = Math.max(0, Number(it.amount_cents || 0));
          if (it.category === 'pretax_401k') {
            if (it.amount_scope === 'ytd') ytdPretax401k = Math.max(ytdPretax401k, amt);
            else if (it.amount_scope === 'period') periodPretax401kSum += amt;
          } else if (it.category === 'pretax_hsa') {
            if (it.amount_scope === 'ytd') ytdPretaxHsa = Math.max(ytdPretaxHsa, amt);
            else if (it.amount_scope === 'period') periodPretaxHsaSum += amt;
          } else if (
            it.category === 'posttax_deduction' &&
            ROTH_401K_LABEL_RE.test(it.label || '')
          ) {
            if (it.amount_scope === 'ytd') ytdRoth401k = Math.max(ytdRoth401k, amt);
            else if (it.amount_scope === 'period') periodRoth401kSum += amt;
          }
        }

        const scaleAnnual = (
          ytdVal: number,
          periodSum: number,
          fallbackPerCheck: number,
        ): number => {
          const observedTotal = Math.max(ytdVal, periodSum);
          if (observedTotal > 0) {
            if (isNearlyFullYear) return observedTotal;
            return roundCents(
              new Decimal(observedTotal).times(periodsPerYear).div(observedPeriods),
            );
          }
          return Math.max(0, fallbackPerCheck * periodsPerYear);
        };

        let annualPretax401k = scaleAnnual(ytdPretax401k, periodPretax401kSum, b.pretax_401k_cents);
        let annualRoth401k = scaleAnnual(ytdRoth401k, periodRoth401kSum, 0);
        // Cap combined employee 401(k) contributions at statutory limit
        if (annualPretax401k + annualRoth401k > STATUTORY_401K_LIMIT_CENTS) {
          const ratio = new Decimal(STATUTORY_401K_LIMIT_CENTS).div(
            annualPretax401k + annualRoth401k,
          );
          annualPretax401k = roundCents(new Decimal(annualPretax401k).times(ratio));
          annualRoth401k = STATUTORY_401K_LIMIT_CENTS - annualPretax401k;
        }

        const annualPretaxHsa = Math.min(
          hsaCap,
          scaleAnnual(ytdPretaxHsa, periodPretaxHsaSum, b.pretax_hsa_cents),
        );
        const annualSec125AndCommuter = Math.max(
          0,
          (b.pretax_sec125_cents + b.pretax_commuter_cents) * periodsPerYear,
        );

        const annualSalary = Math.max(0, b.annual_salary_cents);
        const earnerFedWages = Math.max(
          0,
          annualSalary - annualPretax401k - annualPretaxHsa - annualSec125AndCommuter,
        );
        const earnerCaWages = Math.max(
          0,
          annualSalary - annualPretax401k - annualSec125AndCommuter,
        );
        const earnerFicaWages = Math.max(
          0,
          annualSalary - annualSec125AndCommuter - annualPretaxHsa,
        );
        const earnerCasdiWages =
          b.casdi_covered !== false && residentState === 'CA' ? annualSalary : 0;

        totalAnnualRegularGross += annualSalary;
        totalAnnualPretax401k += annualPretax401k;
        totalAnnualPretaxHsa += annualPretaxHsa;
        totalAnnualPretaxBenefits += annualSec125AndCommuter;
        totalAnnualRoth401k += annualRoth401k;
        if (role === 'user') {
          userFedWages += earnerFedWages;
          userCaWages += earnerCaWages;
          userFicaWages += earnerFicaWages;
          userCasdiWages += earnerCasdiWages;
        } else {
          spouseFedWages += earnerFedWages;
          spouseCaWages += earnerCaWages;
          spouseFicaWages += earnerFicaWages;
          spouseCasdiWages += earnerCasdiWages;
        }
      }

      const totalPretaxDeductions =
        totalAnnualPretax401k + totalAnnualPretaxHsa + totalAnnualPretaxBenefits;
      const totalFedTaxableWages = userFedWages + spouseFedWages;
      const totalCaTaxableWages = userCaWages + spouseCaWages;

      const effectiveFilingStatus =
        owner === 'overall' ? householdSettings.filing_status : 'single';
      const effectiveTaxCfg = {
        ...taxCfg,
        filing_status: effectiveFilingStatus,
      };

      const taxInput: TaxInput = {
        tax_year: Math.max(2025, taxYear),
        user_fed_wages_cents: userFedWages,
        spouse_fed_wages_cents: spouseFedWages,
        user_ca_wages_cents: residentState === 'CA' ? userCaWages : 0,
        spouse_ca_wages_cents: residentState === 'CA' ? spouseCaWages : 0,
        ny_sourced_wages_cents: residentState === 'NY' ? totalFedTaxableWages : 0,
        user_oasdi_wages_cents: userFicaWages,
        spouse_oasdi_wages_cents: spouseFicaWages,
        user_medicare_wages_cents: userFicaWages,
        spouse_medicare_wages_cents: spouseFicaWages,
        user_casdi_wages_cents: userCasdiWages,
        spouse_casdi_wages_cents: spouseCasdiWages,
        state_wages_cents: {
          [residentState]: residentState === 'CA' ? totalCaTaxableWages : totalFedTaxableWages,
        },
        resident_state: residentState,
        active_states: [residentState],
        custom_state_configs: householdSettings.state_settings.custom_state_configs,
      };

      const taxRes = computeAnnualTaxes(taxInput, effectiveTaxCfg);
      const totalPayrollTaxes =
        Math.max(0, Number(taxRes.payroll.total_oasdi_tax_cents || 0)) +
        Math.max(0, Number(taxRes.payroll.total_medicare_tax_cents || 0));
      const totalBaseTaxes =
        Math.max(0, Number(taxRes.combined.total_income_tax_cents || 0)) + totalPayrollTaxes;

      const autoAnnualNetPaycheck = Math.max(
        0,
        totalAnnualRegularGross - totalPretaxDeductions - totalAnnualRoth401k - totalBaseTaxes,
      );
      const autoAnnualRetirementContrib =
        totalAnnualPretax401k + totalAnnualRoth401k + totalAnnualPretaxHsa;

      return {
        source_tax_year: taxYear,
        payslip_count: totalPayslipCount,
        earners_included: activeEarners,
        has_data: true,
        auto_annual_net_paycheck_cents: autoAnnualNetPaycheck,
        auto_annual_retirement_contrib_cents: autoAnnualRetirementContrib,
      };
    }

    return {
      source_tax_year: null,
      payslip_count: 0,
      earners_included: [],
      has_data: false,
      auto_annual_net_paycheck_cents: 0,
      auto_annual_retirement_contrib_cents: 0,
    };
  }

  private async computeRsuScheduleBase(opts: {
    owner: WealthOwnerScope;
    asOfDate: string;
    horizonYears: number;
  }): Promise<{
    schedule: WealthProjectionRsuYearInput[];
    beyondHorizonAfterTaxCents: number;
  }> {
    const periods: {
      year_index: number;
      label: string;
      period_start: string;
      period_end: string;
      grossCents: number;
      taxCents: number;
      shares: InstanceType<typeof Decimal>;
    }[] = [];

    for (let i = 0; i < opts.horizonYears; i += 1) {
      const start = addYearsIso(opts.asOfDate, i);
      const end = addYearsIso(opts.asOfDate, i + 1);
      const endYear = end.slice(0, 4);
      periods.push({
        year_index: i + 1,
        label: `Year ${i + 1} (${endYear})`,
        period_start: start,
        period_end: end,
        grossCents: 0,
        taxCents: 0,
        shares: ZERO,
      });
    }

    if (opts.owner === 'joint') {
      return {
        schedule: periods.map((p) => ({
          year_index: p.year_index,
          label: p.label,
          period_start: p.period_start,
          period_end: p.period_end,
          gross_cents: 0,
          estimated_tax_cents: 0,
          after_tax_cents: 0,
          shares_count: '0',
        })),
        beyondHorizonAfterTaxCents: 0,
      };
    }

    const [rawGrants, rawVests] = await Promise.all([
      this.db.listRsuGrants(),
      this.db.listRsuVests(),
    ]);

    const grantsById = new Map(rawGrants.map((g) => [g.id, g]));
    const tickersSet = new Set<string>();
    for (const g of rawGrants) {
      const t = getSafeTicker(g.ticker);
      if (t) tickersSet.add(t);
    }

    let quotes: Record<string, StockQuoteRecord> = {};
    if (this.stockPriceService && this.stockPriceService.enabled && tickersSet.size > 0) {
      quotes = await this.stockPriceService
        .getCachedQuotes(Array.from(tickersSet))
        .catch(() => ({}));
    }

    let beyondHorizonAfterTaxCents = 0;

    for (const v of rawVests) {
      if (v.status !== 'projected') continue;
      const vDate = toIsoDate(v.vest_date);
      if (!vDate || vDate <= opts.asOfDate) continue;

      const grant = grantsById.get(v.grant_id);
      if (!grant) continue;
      const grantOwner = grant.owner === 'spouse' ? 'spouse' : 'user';
      if (opts.owner !== 'overall' && grantOwner !== opts.owner) continue;

      let sharesDec = ZERO;
      try {
        sharesDec = parseDecimal(v.shares, 'vest.shares');
      } catch {
        continue;
      }
      if (sharesDec.lte(ZERO)) continue;

      const ticker = getSafeTicker(grant.ticker);
      const priceCents =
        (ticker && quotes[ticker]?.price_cents) ||
        Math.max(0, Number(grant.assumed_share_price_cents ?? 0));
      if (priceCents <= 0) continue;

      let caPct = new Decimal(100);
      let nyPct = ZERO;
      try {
        [caPct, nyPct] = computeGrantAllocation(grant);
      } catch {
        caPct = new Decimal(100);
        nyPct = ZERO;
      }

      const grossCents = roundCents(sharesDec.times(new Decimal(priceCents)));
      const nySourced = roundCents(new Decimal(grossCents).times(nyPct).div(HUNDRED));
      const caSourced = caPct.plus(nyPct).equals(HUNDRED)
        ? grossCents - nySourced
        : roundCents(new Decimal(grossCents).times(caPct).div(HUNDRED));
      const fedTax = roundCents(new Decimal(grossCents).times(RSU_FED_SUPP_RATE));
      const caTax = roundCents(new Decimal(caSourced).times(RSU_CA_SUPP_RATE));
      const nyTax = roundCents(new Decimal(nySourced).times(RSU_NY_SUPP_RATE));
      const taxCents = fedTax + caTax + nyTax;

      const matched = periods.find((p) => vDate > p.period_start && vDate <= p.period_end);
      if (matched) {
        matched.grossCents += grossCents;
        matched.taxCents += taxCents;
        matched.shares = matched.shares.plus(sharesDec);
      } else {
        beyondHorizonAfterTaxCents += Math.max(0, grossCents - taxCents);
      }
    }

    return {
      schedule: periods.map((p) => ({
        year_index: p.year_index,
        label: p.label,
        period_start: p.period_start,
        period_end: p.period_end,
        gross_cents: p.grossCents,
        estimated_tax_cents: p.taxCents,
        after_tax_cents: Math.max(0, p.grossCents - p.taxCents),
        shares_count: p.shares.toString(),
      })),
      beyondHorizonAfterTaxCents,
    };
  }

  private async computeUnscheduledSimpleFinRsu(opts: {
    owner: WealthOwnerScope;
    includeHalfJoint: boolean;
    asOfDate: string;
  }): Promise<{
    totalCents: number;
    accounts: { account_id: number; account_label: string; unvested_cents: number }[];
  }> {
    const allActiveAccounts = await this.db.listAccounts({ activeOnly: true });
    const candidateAccounts = allActiveAccounts.filter((acct) => {
      if (normalizeCurrency(acct.currency) !== 'USD') return false;
      const weight = getOwnershipMultiplier(acct.owner, opts.owner, opts.includeHalfJoint);
      if (weight <= 0) return false;
      const isExcludedRsuVesting =
        acct.account_subtype === 'rsu_vesting' && acct.include_in_net_worth === false;
      const isAvailableOnly = acct.rsu_balance_mode === 'available_only';
      return isExcludedRsuVesting || isAvailableOnly;
    });

    if (candidateAccounts.length === 0) {
      return { totalCents: 0, accounts: [] };
    }

    const snapshots = await this.db.listWealthBalanceSnapshots({
      accountIds: candidateAccounts.map((a) => a.id),
      toDate: opts.asOfDate,
    });

    const latestByAcct = new Map<
      number,
      {
        date: string;
        rawCents: number;
        availableCents: number | null;
        source: WealthDataSource;
      }
    >();

    for (const snap of snapshots) {
      const date = toIsoDate(snap.snapshot_date);
      if (!date) continue;
      const prev = latestByAcct.get(snap.account_id);
      if (!prev || date >= prev.date) {
        latestByAcct.set(snap.account_id, {
          date,
          rawCents: Number(snap.balance_cents),
          availableCents:
            snap.available_balance_cents !== null && snap.available_balance_cents !== undefined
              ? Number(snap.available_balance_cents)
              : null,
          source: snap.source,
        });
      }
    }

    let totalCents = 0;
    const accounts: { account_id: number; account_label: string; unvested_cents: number }[] = [];

    for (const acct of candidateAccounts) {
      const latest = latestByAcct.get(acct.id);
      if (!latest) continue;
      const weight = getOwnershipMultiplier(acct.owner, opts.owner, opts.includeHalfJoint);
      let rawUnvestedCents = 0;
      if (acct.account_subtype === 'rsu_vesting' && acct.include_in_net_worth === false) {
        rawUnvestedCents = Math.max(0, latest.rawCents);
      } else if (acct.rsu_balance_mode === 'available_only') {
        const effectiveCents = resolveEffectiveSnapshotBalanceCents(
          {
            balance_cents: latest.rawCents,
            available_balance_cents: latest.availableCents,
            source: latest.source,
          },
          acct,
        );
        rawUnvestedCents = Math.max(0, latest.rawCents - effectiveCents);
      }
      const weightedUnvested = applyWeight(rawUnvestedCents, weight);
      if (weightedUnvested > 0) {
        totalCents += weightedUnvested;
        accounts.push({
          account_id: acct.id,
          account_label: acct.account_label,
          unvested_cents: weightedUnvested,
        });
      }
    }

    return { totalCents, accounts };
  }

  private async computeExpenseProvenance(opts: {
    owner: WealthOwnerScope;
    includeHalfJoint: boolean;
    asOfDate: string;
  }): Promise<WealthProjectionExpenseProvenance> {
    const EXPENSE_PAIR_WINDOW_DAYS = 5;
    const NON_SPENDING_TRANSFER_OR_CC_PMT_RE =
      /\b(transfer|xfer|zelle|venmo|ach transfer|wire transfer|internal transfer|external transfer|online transfer|credit card payment|credit crd|crcardpmt|card pmt|card payment|card services|autopay|online payment|mobile pmt|epayment|e-payment|epay|payment thank you|thank you - payment|applecard gsbank|payment to .*card|chase credit|amex epayment|american express.*(pmt|pay)|citi card|citicard|capital one.*(pmt|pay|mobile)|discover.*(pmt|pay)|barclaycard|barclays.*(pmt|pay)|bilt\s+card.*(pmt|pay)|moneyline|moneylink|fid bkg|fidelity.*(brokerage|invest|401k|ira)|vanguard|charles schwab|schwab brokerage|robinhood|wealthfront|betterment|sofi invest|etrade|e\*trade|morgan stanley|shareworks|treasurydirect|treasury direct|coinbase|interactive brokers|ibkr|ally bank|marcus by goldman|ira contrib|roth ira|529 plan|hsa contrib)\b/i;
    const CREDIT_CARD_PAYMENT_CREDIT_RE =
      /\b(payment|pmt|autopay|auto\s*pay|pay\s*by\s*phone|bill\s*pay|epay|e-pay|ach|transfer|xfer)\b/i;
    const PAYROLL_RE = /\b(payroll|direct deposit|salary|paycheck)\b/i;
    const NON_SPENDING_TRADE_RE =
      /\b(you bought|you sold|purchase into core|redemption from core|reinvestment|div reinvest|drip|stock purchase|etf purchase|mutual fund|shares of|sell to cover|rsu vest)\b/i;
    const NON_SPENDING_TAX_RE =
      /\b(irs|usataxpymt|eftps|tax payment|franchise tax|ftb|nys tax|state tax|estimated tax|us treasury)\b/i;

    const isSpendingAccount = (acct: AccountRecord | undefined): boolean => {
      if (!acct || acct.include_in_net_worth === false) return false;
      if (normalizeCurrency(acct.currency) !== 'USD') return false;
      if (
        acct.account_subtype === 'brokerage' ||
        acct.account_subtype === 'retirement' ||
        acct.account_subtype === 'hsa' ||
        acct.account_subtype === '529' ||
        acct.account_subtype === 'equity_plan' ||
        acct.account_subtype === 'rsu_vesting' ||
        acct.account_subtype === 'mortgage' ||
        acct.account_subtype === 'loan' ||
        acct.account_subtype === 'real_estate'
      ) {
        return false;
      }
      if (
        acct.account_subtype === 'checking' ||
        acct.account_subtype === 'savings' ||
        acct.account_subtype === 'money_market' ||
        acct.account_subtype === 'credit_card'
      ) {
        return true;
      }
      return acct.tax_wrapper === 'taxable' || acct.tax_wrapper === 'credit_card';
    };

    const isCreditCardAccount = (acct: AccountRecord | undefined): boolean =>
      acct?.account_subtype === 'credit_card' || acct?.tax_wrapper === 'credit_card';

    const allActiveAccounts = await this.db.listAccounts({ activeOnly: true });
    const accountById = new Map<number, AccountRecord>(allActiveAccounts.map((a) => [a.id, a]));

    // Fetch 1Y winning-provider transactions WITH transfers included so read-time 5-day
    // cross-account pair detection can see both sides (e.g. checking debit + card payment credit)
    // even when one leg was already tagged as a transfer or posted 3–5 days apart.
    const pageSize = 500;
    let offset = 0;
    const allWindowTxs: Awaited<
      ReturnType<WealthAnalyticsService['getTransactions']>
    >['transactions'] = [];

    while (true) {
      const page = await this.wealthAnalyticsService.getTransactions({
        owner: opts.owner,
        includeHalfJoint: opts.includeHalfJoint,
        period: '1Y',
        includeTransfers: true,
        includeTrades: false,
        limit: pageSize,
        offset,
        asOfDate: opts.asOfDate,
      });

      allWindowTxs.push(...page.transactions);
      offset += page.transactions.length;
      if (page.transactions.length < pageSize || offset >= page.total_count) {
        break;
      }
    }

    const settledUsdTxs = allWindowTxs.filter(
      (tx) => !tx.is_pending && normalizeCurrency(tx.currency) === 'USD' && tx.amount_cents !== 0,
    );

    // 1. Read-time cross-account transfer pair detection (5-day window, exact cent magnitude)
    //    and same-account exact reversal detection (5-day window, e.g. returned ACH / refund pair).
    const pairedIds = new Set<number>();
    const byMagnitude = new Map<number, typeof settledUsdTxs>();
    for (const tx of settledUsdTxs) {
      if (tx.tx_type === 'trade') continue;
      // Do not pair away transactions explicitly confirmed by user as non-transfer expenses
      if (tx.user_edited && !tx.is_transfer && tx.tx_type === 'expense') continue;
      const mag = Math.abs(Math.trunc(Number(tx.amount_cents)));
      if (mag <= 0) continue;
      const list = byMagnitude.get(mag);
      if (list) list.push(tx);
      else byMagnitude.set(mag, [tx]);
    }

    for (const bucket of byMagnitude.values()) {
      const positives = bucket.filter((t) => t.amount_cents > 0);
      const negatives = bucket.filter((t) => t.amount_cents < 0);
      if (positives.length === 0 || negatives.length === 0) continue;

      const pairs: {
        pos: (typeof settledUsdTxs)[number];
        neg: (typeof settledUsdTxs)[number];
        sameAccount: boolean;
        gap: number;
      }[] = [];

      for (const pos of positives) {
        const posDt = toIsoDate(pos.posted_date);
        if (!posDt) continue;
        const posText = `${pos.payee || ''} ${pos.description || ''}`.trim();
        for (const neg of negatives) {
          const negDt = toIsoDate(neg.posted_date);
          if (!negDt) continue;
          const sameAccount = pos.account_id === neg.account_id;
          // Never pair a payroll deposit against a same-account expense of identical size
          if (sameAccount && PAYROLL_RE.test(posText)) continue;
          const gap = Math.abs(diffDaysIso(posDt, negDt));
          if (gap > EXPENSE_PAIR_WINDOW_DAYS) continue;
          pairs.push({ pos, neg, sameAccount, gap });
        }
      }

      // Prefer cross-account transfer pairs first, then closest date gap
      pairs.sort((a, b) => {
        if (a.sameAccount !== b.sameAccount) return a.sameAccount ? 1 : -1;
        if (a.gap !== b.gap) return a.gap - b.gap;
        if (a.pos.id !== b.pos.id) return a.pos.id - b.pos.id;
        return a.neg.id - b.neg.id;
      });

      for (const pair of pairs) {
        if (pairedIds.has(pair.pos.id) || pairedIds.has(pair.neg.id)) continue;
        pairedIds.add(pair.pos.id);
        pairedIds.add(pair.neg.id);
      }
    }

    let excludedCount = 0;
    let txCount = 0;
    let minDate: string | null = null;
    let maxDate: string | null = null;
    let checkingOutflowsCents = 0;
    const cardGrossByAccount = new Map<number, number>();
    const cardRefundsByAccount = new Map<number, number>();
    const merchantTotals = new Map<string, { label: string; totalCents: number; count: number }>();

    for (const tx of allWindowTxs) {
      if (normalizeCurrency(tx.currency) !== 'USD') continue;
      const weight = getOwnershipMultiplier(tx.account_owner, opts.owner, opts.includeHalfJoint);
      if (weight <= 0) continue;

      const acct = accountById.get(tx.account_id);
      const isOutflow = tx.amount_cents < 0;

      if (tx.is_pending) {
        if (isOutflow) excludedCount += 1;
        continue;
      }

      // Exclude non-spending accounts (brokerage, 401k, IRA, HSA, 529, Shareworks/RSU, mortgage/loan)
      if (!isSpendingAccount(acct)) {
        if (isOutflow) excludedCount += 1;
        continue;
      }

      if (tx.tx_type === 'trade' || tx.tx_type === 'tax') {
        if (isOutflow) excludedCount += 1;
        continue;
      }

      if (tx.is_transfer || pairedIds.has(tx.id)) {
        if (isOutflow) excludedCount += 1;
        continue;
      }

      const txText = `${tx.payee || ''} ${tx.description || ''}`.trim();
      const userConfirmedExpense = tx.user_edited && !tx.is_transfer && tx.tx_type === 'expense';

      if (!userConfirmedExpense) {
        if (
          NON_SPENDING_TRANSFER_OR_CC_PMT_RE.test(txText) ||
          NON_SPENDING_TRADE_RE.test(txText) ||
          NON_SPENDING_TAX_RE.test(txText)
        ) {
          if (isOutflow) excludedCount += 1;
          continue;
        }
      }

      const dt = toIsoDate(tx.posted_date);
      if (!dt) continue;

      if (isOutflow) {
        const weightedOutflow = applyWeight(Math.abs(Number(tx.amount_cents)), weight);
        if (isCreditCardAccount(acct)) {
          cardGrossByAccount.set(
            tx.account_id,
            (cardGrossByAccount.get(tx.account_id) ?? 0) + weightedOutflow,
          );
        } else {
          checkingOutflowsCents += weightedOutflow;
        }
        txCount += 1;
        if (!minDate || dt < minDate) minDate = dt;
        if (!maxDate || dt > maxDate) maxDate = dt;

        const rawLabel = (tx.payee || tx.description || acct?.account_label || 'Other').trim();
        const merchantKey = rawLabel.toLowerCase().replace(/\s+/g, ' ').slice(0, 60);
        const existingMerchant = merchantTotals.get(merchantKey);
        if (existingMerchant) {
          existingMerchant.totalCents += weightedOutflow;
          existingMerchant.count += 1;
        } else {
          merchantTotals.set(merchantKey, {
            label: rawLabel.slice(0, 48),
            totalCents: weightedOutflow,
            count: 1,
          });
        }
      } else if (
        tx.amount_cents > 0 &&
        isCreditCardAccount(acct) &&
        tx.tx_type !== 'interest' &&
        tx.tx_type !== 'dividend' &&
        !CREDIT_CARD_PAYMENT_CREDIT_RE.test(txText)
      ) {
        // Positive non-transfer, non-payment transactions on credit cards are merchant refunds / credits.
        const weightedRefund = applyWeight(Number(tx.amount_cents), weight);
        cardRefundsByAccount.set(
          tx.account_id,
          (cardRefundsByAccount.get(tx.account_id) ?? 0) + weightedRefund,
        );
      }
    }

    let creditCardNetCents = 0;
    let refundOffsetCents = 0;
    for (const [acctId, gross] of cardGrossByAccount.entries()) {
      const refunds = cardRefundsByAccount.get(acctId) ?? 0;
      const appliedRefund = Math.min(gross, refunds);
      creditCardNetCents += gross - appliedRefund;
      refundOffsetCents += appliedRefund;
    }

    const totalOutflowsCents = Math.max(0, checkingOutflowsCents + creditCardNetCents);

    if (txCount === 0 || !minDate || !maxDate) {
      return {
        has_history: false,
        observed_days: 0,
        transaction_count: 0,
        window_start: null,
        window_end: null,
        estimated_monthly_expense_cents: 0,
        confidence: 'none',
        excluded_count: excludedCount,
        refund_offset_cents: 0,
        top_merchants: [],
      };
    }

    const spanDays = Math.max(1, diffDaysIso(maxDate, minDate) + 1);
    const observedDays = Math.min(365, Math.max(spanDays, diffDaysIso(opts.asOfDate, minDate) + 1));

    if (spanDays < MIN_EXPENSE_SPAN_DAYS) {
      return {
        has_history: false,
        observed_days: spanDays,
        transaction_count: txCount,
        window_start: minDate,
        window_end: maxDate,
        estimated_monthly_expense_cents: 0,
        confidence: 'none',
        excluded_count: excludedCount,
        refund_offset_cents: refundOffsetCents,
        top_merchants: [],
      };
    }

    const estimatedMonthlyCents = roundCents(
      new Decimal(totalOutflowsCents).div(observedDays).times(DAYS_PER_MONTH),
    );
    const confidence: WealthExpenseConfidence =
      observedDays >= 90 ? 'high' : observedDays >= 30 ? 'medium' : 'low';

    const topMerchants = Array.from(merchantTotals.values())
      .sort((a, b) => b.totalCents - a.totalCents)
      .slice(0, 5)
      .map((m) => ({
        label: m.label,
        total_cents: m.totalCents,
        count: m.count,
      }));

    return {
      has_history: true,
      observed_days: observedDays,
      transaction_count: txCount,
      window_start: minDate,
      window_end: maxDate,
      estimated_monthly_expense_cents: estimatedMonthlyCents,
      confidence,
      excluded_count: excludedCount,
      refund_offset_cents: refundOffsetCents,
      top_merchants: topMerchants,
    };
  }

  async getProjection(query?: WealthProjectionQuery): Promise<WealthProjectionResponse> {
    const owner = normalizeOwnerScope(query?.owner);
    const includeHalfJoint = Boolean(query?.includeHalfJoint);
    const deductCardsFromAccessible = query?.deductCardsFromAccessible ?? true;
    const horizonYears = Math.max(1, Math.min(10, Math.trunc(query?.horizonYears ?? 4)));
    const asOfDate = this.resolveAsOfDate(query?.asOfDate);

    const [starting, paycheckProvenance, rsuData, expenseProvenance, unscheduledRsu] =
      await Promise.all([
        this.computeStartingBalances({
          owner,
          includeHalfJoint,
          deductCardsFromAccessible,
          asOfDate,
        }),
        this.computePaycheckProvenance(owner, asOfDate),
        this.computeRsuScheduleBase({ owner, asOfDate, horizonYears }),
        this.computeExpenseProvenance({ owner, includeHalfJoint, asOfDate }),
        this.computeUnscheduledSimpleFinRsu({ owner, includeHalfJoint, asOfDate }),
      ]);

    const annualNetPaycheckCents =
      query?.annualNetPaycheckCents !== undefined && query.annualNetPaycheckCents !== null
        ? Math.max(0, Math.trunc(query.annualNetPaycheckCents))
        : paycheckProvenance.auto_annual_net_paycheck_cents;

    const annualRetirementContribCents =
      query?.annualRetirementContribCents !== undefined &&
      query.annualRetirementContribCents !== null
        ? Math.max(0, Math.trunc(query.annualRetirementContribCents))
        : paycheckProvenance.auto_annual_retirement_contrib_cents;

    const rsuPriceMultiplierPct =
      query?.rsuPriceMultiplierPct !== undefined && query.rsuPriceMultiplierPct !== null
        ? Math.max(10, Math.min(500, Number(query.rsuPriceMultiplierPct)))
        : 100;

    const expectedAnnualReturnPct =
      query?.expectedAnnualReturnPct !== undefined && query.expectedAnnualReturnPct !== null
        ? Math.max(-20, Math.min(25, Number(query.expectedAnnualReturnPct)))
        : 6;

    const salaryGrowthPct =
      query?.salaryGrowthPct !== undefined && query.salaryGrowthPct !== null
        ? Math.max(-20, Math.min(25, Number(query.salaryGrowthPct)))
        : 0;

    const defaultExpenseMode: WealthExpenseMode = expenseProvenance.has_history ? 'history' : 'off';
    const expenseMode: WealthExpenseMode =
      query?.expenseMode === 'off' ||
      query?.expenseMode === 'history' ||
      query?.expenseMode === 'custom'
        ? query.expenseMode
        : defaultExpenseMode;

    const monthlyExpenseCents =
      expenseMode === 'off'
        ? 0
        : expenseMode === 'custom' &&
            query?.monthlyExpenseCents !== undefined &&
            query.monthlyExpenseCents !== null
          ? Math.max(0, Math.trunc(query.monthlyExpenseCents))
          : expenseProvenance.estimated_monthly_expense_cents;

    const computed = computeWealthProjectionSeries({
      asOfDate,
      horizonYears,
      startingAccessibleCents: starting.accessibleCents,
      startingRetirementInvestableCents: starting.retirementInvestableCents,
      startingRealEstateOtherNetCents: starting.realEstateOtherNetCents,
      annualNetPaycheckCents,
      annualRetirementContribCents,
      rsuPriceMultiplierPct,
      expectedAnnualReturnPct,
      salaryGrowthPct,
      expenseMode,
      monthlyExpenseCents,
      rsuScheduleBase: rsuData.schedule,
      rsuBeyondHorizonAfterTaxCents: rsuData.beyondHorizonAfterTaxCents,
    });

    const retLongTermStart = starting.retirementInvestableCents + starting.realEstateOtherNetCents;

    return {
      owner,
      include_half_joint: includeHalfJoint,
      deduct_cards_from_accessible: deductCardsFromAccessible,
      as_of_date: asOfDate,
      horizon_years: horizonYears,
      starting: {
        accessible_cents: starting.accessibleCents,
        retirement_investable_cents: starting.retirementInvestableCents,
        real_estate_other_net_cents: starting.realEstateOtherNetCents,
        retirement_long_term_cents: retLongTermStart,
        total_cents: starting.accessibleCents + retLongTermStart,
        unvested_rsu_after_tax_cents: computed.startingUnvestedRsuAfterTaxCents,
      },
      assumptions: {
        horizon_years: horizonYears,
        annual_net_paycheck_cents: annualNetPaycheckCents,
        annual_retirement_contrib_cents: annualRetirementContribCents,
        rsu_price_multiplier_pct: rsuPriceMultiplierPct,
        expected_annual_return_pct: expectedAnnualReturnPct,
        salary_growth_pct: salaryGrowthPct,
        expense_mode: expenseMode,
        monthly_expense_cents: monthlyExpenseCents,
      },
      paycheck_provenance: paycheckProvenance,
      expense_provenance: expenseProvenance,
      rsu_schedule_base: rsuData.schedule,
      rsu_beyond_horizon_after_tax_cents: rsuData.beyondHorizonAfterTaxCents,
      rsu_unscheduled_simplefin_cents: unscheduledRsu.totalCents,
      rsu_unscheduled_accounts: unscheduledRsu.accounts,
      points: computed.points,
      has_cash_flow_deficit: computed.hasCashFlowDeficit,
    };
  }
}
