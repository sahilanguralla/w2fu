import type {
  AccountRecord,
  AnnualTaxesResult,
  DocumentRecord,
  EarnerBaseline,
  EarnerBreakdownSummary,
  EarnerJurisdictionMetrics,
  EarnerJurisdictionStanding,
  EarnerOverpaymentSummary,
  EarnerPaymentStanding,
  EarnerPaymentStatus,
  EarnerScope,
  EarnerViewSummary,
  EstimatedPaymentRecord,
  HouseholdSettings,
  LineItemRecord,
  PriorYearReturnRecord,
  RsuYearProjection,
  TaxConfig,
} from '@w2fu/shared';
import { Decimal, DecimalValue, HUNDRED, ONE, ZERO, parseDecimal, roundCents } from './decimal.js';
import { jurisdictionToStateCode, normalizeStateCode, stateName } from './state-registry.js';
import { type TaxInput, computeAnnualTaxes, createTaxInput } from './tax-engine.js';
import { extractEmpiricalBaselines } from './withholding-planner.js';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

function toDateIso(val: unknown): string | null {
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  }
  if (typeof val === 'string' && val.length >= 10) {
    const head = val.slice(0, 10);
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

function pctInt(cents: number, pct: unknown): number {
  try {
    const decPct = parseDecimal(pct, 'pct');
    return roundCents(new Decimal(cents).times(decPct).div(HUNDRED));
  } catch {
    return 0;
  }
}

function isExcludedItem(item: LineItemRecord): boolean {
  return item.confidence_status === 'excluded' || item.reconciliation_status === 'excluded_user';
}

/**
 * Count how many regular paychecks remain in `taxYear` after `latestPayPeriodEndIso`.
 */
export function countRemainingPaychecks(
  latestPayPeriodEndIso: string | null | undefined,
  payPeriodsPerYear: number,
  taxYear: number,
  asOfDateIso: string,
  hasW2 = false,
): number {
  if (hasW2) return 0;

  const asOfIso = toDateIso(asOfDateIso);
  if (asOfIso && asOfIso > `${taxYear}-12-31`) {
    return 0;
  }

  const latestIso = toDateIso(latestPayPeriodEndIso);
  if (!latestIso || !latestIso.startsWith(`${taxYear}-`)) {
    return 0;
  }

  if (!Number.isFinite(payPeriodsPerYear) || payPeriodsPerYear <= 0) {
    return 0;
  }

  const [year, month, day] = latestIso.split('-').map(Number);
  if (!year || !month || !day) return 0;

  if (payPeriodsPerYear === 12) {
    return Math.max(0, 12 - month);
  }

  if (payPeriodsPerYear === 24) {
    if (day <= 16) {
      return Math.max(0, (12 - month) * 2 + 1);
    }
    return Math.max(0, (12 - month) * 2);
  }

  const latestMs = Date.UTC(year, month - 1, day);
  const yearEndMs = Date.UTC(taxYear, 11, 31);
  const remainingDays = Math.max(0, Math.round((yearEndMs - latestMs) / 86_400_000));
  const raw = Math.round(remainingDays / (365 / payPeriodsPerYear));
  return Math.max(0, Math.min(payPeriodsPerYear, raw));
}

function extractLatestPayslipExtraStateMetrics(
  baseline: EarnerBaseline,
  allItems: readonly LineItemRecord[],
): { stateWhPerCheck: Record<string, number>; stateWagesPerCheck: Record<string, number> } {
  const stateWhPerCheck: Record<string, number> = {};
  const stateWagesPerCheck: Record<string, number> = {};
  if (!baseline.found || !baseline.document_id) {
    return { stateWhPerCheck, stateWagesPerCheck };
  }

  let candidates = allItems.filter(
    (it) =>
      String(it.document_id) === baseline.document_id &&
      !isExcludedItem(it) &&
      String(it.amount_scope || 'period') === 'period',
  );
  if (candidates.length === 0) {
    return { stateWhPerCheck, stateWagesPerCheck };
  }

  if (baseline.latest_pay_period_end) {
    const byPeriodEnd = candidates.filter(
      (it) => toDateIso(it.pay_period_end) === baseline.latest_pay_period_end,
    );
    if (byPeriodEnd.length > 0) {
      candidates = byPeriodEnd;
    }
  }
  if (baseline.latest_statement_date) {
    const byStmt = candidates.filter(
      (it) => toDateIso(it.statement_date) === baseline.latest_statement_date,
    );
    if (byStmt.length > 0) {
      candidates = byStmt;
    }
  }

  for (const it of candidates) {
    const cat = String(it.category || '');
    const amt = Number(it.amount_cents || 0);
    if (cat === 'withholding_ny') {
      stateWhPerCheck.NY = (stateWhPerCheck.NY ?? 0) + amt;
    } else if (cat === 'withholding_state') {
      const stNorm = normalizeStateCode(it.state_code) ?? normalizeStateCode(it.jurisdiction);
      if (stNorm && stNorm !== 'CA') {
        stateWhPerCheck[stNorm] = (stateWhPerCheck[stNorm] ?? 0) + amt;
      }
    } else if (cat === 'taxable_wages_ny') {
      stateWagesPerCheck.NY = (stateWagesPerCheck.NY ?? 0) + amt;
    } else if (cat === 'taxable_wages_state') {
      const stNorm = normalizeStateCode(it.state_code) ?? normalizeStateCode(it.jurisdiction);
      if (stNorm && stNorm !== 'CA') {
        stateWagesPerCheck[stNorm] = (stateWagesPerCheck[stNorm] ?? 0) + amt;
      }
    }
  }

  return { stateWhPerCheck, stateWagesPerCheck };
}

function classifyPaymentStatus(balanceDueCents: number): EarnerPaymentStatus {
  if (balanceDueCents < 0) return 'overpaid';
  if (balanceDueCents > 0) return 'underpaid';
  return 'settled';
}

interface EarnerShareSplit {
  userRatio: DecimalValue | null;
  userSharePct: string;
  spouseSharePct: string;
}

function computeShareSplit(userWeight: number, spouseWeight: number): EarnerShareSplit {
  const uWeight = Math.max(0, userWeight);
  const sWeight = Math.max(0, spouseWeight);
  const denom = uWeight + sWeight;
  if (denom <= 0) {
    return { userRatio: null, userSharePct: '0.00', spouseSharePct: '0.00' };
  }
  if (sWeight === 0) {
    return { userRatio: ONE, userSharePct: '100.00', spouseSharePct: '0.00' };
  }
  if (uWeight === 0) {
    return { userRatio: ZERO, userSharePct: '0.00', spouseSharePct: '100.00' };
  }
  const userRatio = new Decimal(uWeight).div(new Decimal(denom));
  const userPctDec = userRatio.times(HUNDRED).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return {
    userRatio,
    userSharePct: userPctDec.toFixed(2),
    spouseSharePct: HUNDRED.minus(userPctDec).toFixed(2),
  };
}

function splitAmountByRatio(totalCents: number, userRatio: DecimalValue | null): [number, number] {
  if (userRatio === null) return [0, 0];
  if (userRatio.equals(ONE)) return [totalCents, 0];
  if (userRatio.equals(ZERO)) return [0, totalCents];
  const uPart = roundCents(new Decimal(totalCents).times(userRatio));
  return [uPart, totalCents - uPart];
}

function toJurisdictionStanding(metric: EarnerJurisdictionMetrics): EarnerJurisdictionStanding {
  const due = metric.projected_balance_due_cents;
  return {
    jurisdiction: metric.jurisdiction,
    label: metric.label,
    status: classifyPaymentStatus(due),
    projected_balance_due_cents: due,
    overpaid_cents: Math.max(0, -due),
    underpaid_cents: Math.max(0, due),
    ...(metric.income_share_pct !== undefined ? { income_share_pct: metric.income_share_pct } : {}),
  };
}

function buildJurisdictionMetric(params: {
  jurisdiction: string;
  label: string;
  withheldYtdCents: number;
  directPaymentsCents: number;
  excessOasdiCreditCents?: number;
  projectedRemainingWithholdingCents: number;
  projectedTaxLiabilityCents: number;
  incomeSharePct?: string;
}): EarnerJurisdictionMetrics {
  const excessCredit = params.excessOasdiCreditCents ?? 0;
  const taxesPaidYtd = params.withheldYtdCents + params.directPaymentsCents + excessCredit;
  const projectedTaxPayments = taxesPaidYtd + params.projectedRemainingWithholdingCents;
  const projectedBalanceDue = params.projectedTaxLiabilityCents - projectedTaxPayments;

  return {
    jurisdiction: params.jurisdiction,
    label: params.label,
    withheld_ytd_cents: params.withheldYtdCents,
    direct_payments_cents: params.directPaymentsCents,
    taxes_paid_ytd_cents: taxesPaidYtd,
    projected_remaining_withholding_cents: params.projectedRemainingWithholdingCents,
    projected_tax_payments_cents: projectedTaxPayments,
    projected_tax_liability_cents: params.projectedTaxLiabilityCents,
    projected_balance_due_cents: projectedBalanceDue,
    payment_status: classifyPaymentStatus(projectedBalanceDue),
    ...(params.incomeSharePct !== undefined ? { income_share_pct: params.incomeSharePct } : {}),
  };
}

function sumJurisdictionMetrics(
  federal: EarnerJurisdictionMetrics,
  states: Record<string, EarnerJurisdictionMetrics>,
  activeStates: readonly string[],
  incomeSharePct?: string,
): EarnerJurisdictionMetrics {
  let withheldYtd = federal.withheld_ytd_cents;
  let directPayments = federal.direct_payments_cents;
  let taxesPaidYtd = federal.taxes_paid_ytd_cents;
  let projectedRemainingWh = federal.projected_remaining_withholding_cents;
  let projectedTaxPayments = federal.projected_tax_payments_cents;
  let projectedTaxLiability = federal.projected_tax_liability_cents;
  let projectedBalanceDue = federal.projected_balance_due_cents;

  for (const st of activeStates) {
    const row = states[st];
    if (!row) continue;
    withheldYtd += row.withheld_ytd_cents;
    directPayments += row.direct_payments_cents;
    taxesPaidYtd += row.taxes_paid_ytd_cents;
    projectedRemainingWh += row.projected_remaining_withholding_cents;
    projectedTaxPayments += row.projected_tax_payments_cents;
    projectedTaxLiability += row.projected_tax_liability_cents;
    projectedBalanceDue += row.projected_balance_due_cents;
  }

  return {
    jurisdiction: 'total',
    label: 'Total',
    withheld_ytd_cents: withheldYtd,
    direct_payments_cents: directPayments,
    taxes_paid_ytd_cents: taxesPaidYtd,
    projected_remaining_withholding_cents: projectedRemainingWh,
    projected_tax_payments_cents: projectedTaxPayments,
    projected_tax_liability_cents: projectedTaxLiability,
    projected_balance_due_cents: projectedBalanceDue,
    payment_status: classifyPaymentStatus(projectedBalanceDue),
    ...(incomeSharePct !== undefined ? { income_share_pct: incomeSharePct } : {}),
  };
}

export interface EarnerBreakdownInput {
  taxYear: number;
  asOfDate: string | Date;
  docs: DocumentRecord[];
  items: LineItemRecord[];
  accountsById?: Map<number, AccountRecord>;
  rsuProjection: RsuYearProjection;
  directPayments: readonly EstimatedPaymentRecord[];
  householdSettings: HouseholdSettings;
  taxConfig: TaxConfig;
  activeStates: string[];
  residentState: string | null;
  includeProjectedRsus?: boolean;
  rsuFedRate?: DecimalValue;
  rsuCaRate?: DecimalValue;
  rsuNyRate?: DecimalValue;
  priorYear?: PriorYearReturnRecord | null;
  baseTaxInput?: TaxInput;
  annualResult?: AnnualTaxesResult;
  projectRemainingPaychecks?: boolean;
}

type OwnerBucket = 'user' | 'spouse' | 'joint';

function normalizeOwnerBucket(owner: unknown): OwnerBucket {
  const s = String(owner || 'joint').toLowerCase();
  if (s === 'user') return 'user';
  if (s === 'spouse') return 'spouse';
  return 'joint';
}

export interface EarnerBreakdownWithAnnual {
  breakdown: EarnerBreakdownSummary;
  projectedAnnual: AnnualTaxesResult;
}

/**
 * Compute Primary / Spouse / Both earner breakdown along with the corresponding projected AnnualTaxesResult.
 */
export function computeEarnerBreakdownWithAnnual(
  input: EarnerBreakdownInput,
): EarnerBreakdownWithAnnual {
  const {
    taxYear,
    docs,
    items,
    rsuProjection,
    directPayments,
    householdSettings,
    taxConfig,
    residentState,
    priorYear = null,
  } = input;

  const accountsById = input.accountsById ?? new Map<number, AccountRecord>();
  const includeProjectedRsus = input.includeProjectedRsus ?? true;
  const projectRemainingPaychecks = input.projectRemainingPaychecks ?? true;
  const rsuFedRate = input.rsuFedRate ?? new Decimal('0.22');
  const rsuCaRate = input.rsuCaRate ?? new Decimal('0.1023');
  const rsuNyRate = input.rsuNyRate ?? new Decimal('0.1170');
  const asOfDateIso = toDateIso(input.asOfDate) ?? new Date().toISOString().slice(0, 10);

  const activeStates: string[] = [];
  const seenStates = new Set<string>();
  for (const rawSt of input.activeStates) {
    const code = normalizeStateCode(rawSt);
    if (code && !seenStates.has(code)) {
      seenStates.add(code);
      activeStates.push(code);
    }
  }

  const yearDocs = docs.filter(
    (d) => (d.status ?? 'active') === 'active' && (d.tax_year === null || d.tax_year === taxYear),
  );
  const docsById = new Map<string, DocumentRecord>();
  for (const d of docs) {
    docsById.set(String(d.id), d);
  }

  const w2Owners = new Set<string>();
  for (const d of yearDocs) {
    if (d.doc_category === 'w2' && d.doc_owner) {
      w2Owners.add(String(d.doc_owner));
    }
  }
  const userHasW2 = w2Owners.has('user');
  const spouseHasW2 = w2Owners.has('spouse');

  const baselines = extractEmpiricalBaselines(yearDocs, items);
  const userRemPaychecks =
    projectRemainingPaychecks && baselines.user.found
      ? countRemainingPaychecks(
          baselines.user.latest_pay_period_end,
          baselines.user.pay_periods_per_year,
          taxYear,
          asOfDateIso,
          userHasW2,
        )
      : 0;
  const spouseRemPaychecks =
    projectRemainingPaychecks && baselines.spouse.found
      ? countRemainingPaychecks(
          baselines.spouse.latest_pay_period_end,
          baselines.spouse.pay_periods_per_year,
          taxYear,
          asOfDateIso,
          spouseHasW2,
        )
      : 0;

  const userExtraState = extractLatestPayslipExtraStateMetrics(baselines.user, items);
  const spouseExtraState = extractLatestPayslipExtraStateMetrics(baselines.spouse, items);

  const activeItems = items.filter(
    (i) => i.reconciliation_status === 'active' && i.confidence_status !== 'excluded',
  );

  // Per-owner YTD accumulators
  let userWagesYtd = 0;
  let spouseWagesYtd = 0;
  const investmentYtd: Record<OwnerBucket, number> = { user: 0, spouse: 0, joint: 0 };
  const fedWithheldYtd: Record<OwnerBucket, number> = { user: 0, spouse: 0, joint: 0 };
  const stateWithheldYtd: Record<OwnerBucket, Record<string, number>> = {
    user: {},
    spouse: {},
    joint: {},
  };
  const postPayslipRsuWhByOwner: Record<OwnerBucket, number> = { user: 0, spouse: 0, joint: 0 };

  // Additional accumulators for standalone baseTaxInput & OASDI credit attribution
  let userCaWagesYtd = 0;
  let spouseCaWagesYtd = 0;
  let nySourcedWagesYtd = 0;
  const nyWagesYtdByOwner: Record<OwnerBucket, number> = { user: 0, spouse: 0, joint: 0 };
  const stateWagesYtdByOwner: Record<OwnerBucket, Record<string, number>> = {
    user: {},
    spouse: {},
    joint: {},
  };
  let userOasdiWagesYtd = 0;
  let spouseOasdiWagesYtd = 0;
  let userMedicareWagesYtd = 0;
  let spouseMedicareWagesYtd = 0;
  let userCasdiWagesYtd = 0;
  let spouseCasdiWagesYtd = 0;
  const oasdiWithheldByOwner: Record<OwnerBucket, number> = { user: 0, spouse: 0, joint: 0 };
  let medicareWithheldYtd = 0;
  let casdiWithheldYtd = 0;
  let ordinaryInterestYtd = 0;
  let usTreasuryInterestYtd = 0;
  let taxExemptInterestYtd = 0;
  let ordinaryDividendsYtd = 0;
  let qualifiedDividendsYtd = 0;
  let stCapGainYtd = 0;
  let ltCapGainYtd = 0;
  let otherMiscIncomeYtd = 0;
  let foreignTaxCreditYtd = 0;
  let hsaContribYtd = 0;
  let hsaEarningsYtd = 0;
  let caCommuterAddbackYtd = 0;
  const stateWagesMapYtd: Record<string, number> = {};
  const spouseDocMeta = new Map<string, { fed_wages: number; has_casdi: boolean }>();
  const getSpouseMeta = (docId: string) => {
    let entry = spouseDocMeta.get(docId);
    if (!entry) {
      entry = { fed_wages: 0, has_casdi: false };
      spouseDocMeta.set(docId, entry);
    }
    return entry;
  };

  for (const item of activeItems) {
    const cat = String(item.category || '');
    const amt = Number(item.amount_cents || 0);
    const docId = String(item.document_id ?? '');
    const doc = docsById.get(docId);
    const acct = accountsById.get(item.account_id ?? doc?.account_id ?? -1);
    const wrapper = String(acct?.tax_wrapper || 'taxable');
    const assumptions = acct?.assumptions_json ?? {};
    const bucket = normalizeOwnerBucket(item.owner);

    if (wrapper === 'hsa') {
      if (
        cat === 'interest_income' ||
        cat === 'interest_taxable' ||
        cat === 'dividend_ordinary' ||
        cat === 'cap_gain_short_term' ||
        cat === 'cap_gain_long_term' ||
        cat === 'hsa_earnings'
      ) {
        hsaEarningsYtd += amt;
      } else if (cat === 'pretax_hsa' || cat === 'w2_box12_w') {
        hsaContribYtd += amt;
      }
      continue;
    }

    if (cat === 'w2_box1_wages' || cat === 'taxable_wages_fed') {
      if (bucket === 'spouse') {
        spouseWagesYtd += amt;
        getSpouseMeta(docId).fed_wages += amt;
      } else {
        userWagesYtd += amt;
      }
    } else if (cat === 'w2_box16_ca_wages' || cat === 'taxable_wages_ca') {
      if (bucket === 'spouse') spouseCaWagesYtd += amt;
      else userCaWagesYtd += amt;
    } else if (cat === 'w2_box16_ny_wages' || cat === 'taxable_wages_ny') {
      nySourcedWagesYtd += amt;
      nyWagesYtdByOwner[bucket] += amt;
    } else if (cat === 'w2_box16_state_wages' || cat === 'taxable_wages_state') {
      const stNorm = normalizeStateCode(item.state_code) ?? normalizeStateCode(item.jurisdiction);
      if (stNorm) {
        stateWagesMapYtd[stNorm] = (stateWagesMapYtd[stNorm] ?? 0) + amt;
        stateWagesYtdByOwner[bucket][stNorm] = (stateWagesYtdByOwner[bucket][stNorm] ?? 0) + amt;
      }
    } else if (
      cat === 'w2_box3_oasdi_wages' ||
      cat === 'w2_box3_ss_wages' ||
      cat === 'taxable_wages_oasdi'
    ) {
      if (bucket === 'spouse') spouseOasdiWagesYtd += amt;
      else userOasdiWagesYtd += amt;
    } else if (cat === 'w2_box5_medicare_wages' || cat === 'taxable_wages_medicare') {
      if (bucket === 'spouse') spouseMedicareWagesYtd += amt;
      else userMedicareWagesYtd += amt;
    } else if (cat === 'rsu_income' && doc?.doc_category === 'rsu_statement') {
      if (bucket === 'spouse') {
        spouseWagesYtd += amt;
        spouseCaWagesYtd += amt;
        spouseMedicareWagesYtd += amt;
        spouseOasdiWagesYtd += amt;
        spouseCasdiWagesYtd += amt;
      } else {
        userWagesYtd += amt;
        userCaWagesYtd += amt;
        userMedicareWagesYtd += amt;
        userOasdiWagesYtd += amt;
        userCasdiWagesYtd += amt;
      }
    } else if (cat === 'pretax_hsa' || cat === 'w2_box12_w') {
      hsaContribYtd += amt;
    } else if (cat === 'pretax_commuter') {
      caCommuterAddbackYtd += amt;
    } else if (cat === 'interest_income' || cat === 'interest_taxable') {
      investmentYtd[bucket] += amt;
      if (doc?.doc_category === 'bank_statement' || doc?.doc_category === 'brokerage_statement') {
        const ustPart = pctInt(amt, assumptions.us_treasury_interest_pct ?? 0);
        usTreasuryInterestYtd += ustPart;
        ordinaryInterestYtd += amt - ustPart;
      } else {
        ordinaryInterestYtd += amt;
      }
    } else if (cat === 'interest_us_treasury') {
      investmentYtd[bucket] += amt;
      usTreasuryInterestYtd += amt;
    } else if (cat === 'interest_tax_exempt' || cat === 'exempt_interest_dividend') {
      taxExemptInterestYtd += amt;
    } else if (cat === 'dividend_ordinary') {
      investmentYtd[bucket] += amt;
      ordinaryDividendsYtd += amt;
      if (doc?.doc_category === 'bank_statement' || doc?.doc_category === 'brokerage_statement') {
        qualifiedDividendsYtd += pctInt(amt, assumptions.qualified_div_pct ?? 0);
      }
    } else if (cat === 'dividend_qualified') {
      qualifiedDividendsYtd += amt;
    } else if (cat === 'cap_gain_distrib' || cat === 'cap_gain_dist') {
      investmentYtd[bucket] += amt;
      ltCapGainYtd += amt;
    } else if (cat === 'cap_gain_short_term') {
      investmentYtd[bucket] += amt;
      stCapGainYtd += amt;
    } else if (cat === 'cap_gain_long_term') {
      investmentYtd[bucket] += amt;
      ltCapGainYtd += amt;
    } else if (cat === 'other_income_misc') {
      investmentYtd[bucket] += amt;
      otherMiscIncomeYtd += amt;
    } else if (cat === 'foreign_tax_paid') {
      foreignTaxCreditYtd += amt;
    } else if (cat === 'withholding_fed' || cat === 'withholding_fed_extra') {
      fedWithheldYtd[bucket] += amt;
    } else if (cat === 'withholding_ca') {
      stateWithheldYtd[bucket].CA = (stateWithheldYtd[bucket].CA ?? 0) + amt;
    } else if (cat === 'withholding_ny') {
      stateWithheldYtd[bucket].NY = (stateWithheldYtd[bucket].NY ?? 0) + amt;
    } else if (cat === 'withholding_state') {
      const stNorm = normalizeStateCode(item.state_code) ?? normalizeStateCode(item.jurisdiction);
      if (stNorm) {
        stateWithheldYtd[bucket][stNorm] = (stateWithheldYtd[bucket][stNorm] ?? 0) + amt;
      }
    } else if (cat === 'withholding_oasdi') {
      oasdiWithheldByOwner[bucket] += amt;
    } else if (cat === 'withholding_medicare') {
      medicareWithheldYtd += amt;
    } else if (cat === 'withholding_casdi') {
      casdiWithheldYtd += amt;
      if (bucket === 'spouse' && amt > 0) {
        getSpouseMeta(docId).has_casdi = true;
      }
    } else if (cat === 'rsu_withholding_total') {
      postPayslipRsuWhByOwner[bucket] += amt;
    }
  }

  // Preserve explicit CA wages before the CEC fallback so non-CA payslips don't pollute non-resident CA shares
  const explicitSpouseCaWagesYtd = spouseCaWagesYtd;

  // Spouse CEC payslips without explicit CA/OASDI/Medicare wage lines (mirrors TaxSummaryService)
  if (!spouseHasW2 && spouseCaWagesYtd === 0 && spouseWagesYtd > 0) {
    spouseCaWagesYtd = spouseWagesYtd;
  }
  if (!spouseHasW2 && spouseOasdiWagesYtd === 0 && spouseWagesYtd > 0) {
    const calpersRet = activeItems
      .filter((i) => i.owner === 'spouse' && i.category === 'pretax_401k')
      .reduce((acc, i) => acc + Number(i.amount_cents || 0), 0);
    spouseOasdiWagesYtd = spouseWagesYtd + calpersRet;
    spouseMedicareWagesYtd = spouseWagesYtd + calpersRet;
    for (const [docId, smeta] of spouseDocMeta.entries()) {
      if (smeta.has_casdi) {
        const docRet = activeItems
          .filter((i) => String(i.document_id) === docId && i.category === 'pretax_401k')
          .reduce((acc, i) => acc + Number(i.amount_cents || 0), 0);
        spouseCasdiWagesYtd += smeta.fed_wages + docRet;
      }
    }
  }
  if (userCasdiWagesYtd === 0 && userMedicareWagesYtd > 0) {
    userCasdiWagesYtd = userMedicareWagesYtd;
  }

  // Allocate post-payslip Shareworks RSU sell-to-cover withholding per owner using TaxSummaryService ratio
  const caActive = activeStates.includes('CA');
  const nyActive = activeStates.includes('NY');
  const totalPostPayslipRsuWh =
    postPayslipRsuWhByOwner.user + postPayslipRsuWhByOwner.spouse + postPayslipRsuWhByOwner.joint;
  if (totalPostPayslipRsuWh > 0) {
    let effNyRate = ZERO;
    let effCaRate = ZERO;
    if (nyActive && caActive) {
      const nyFrac = new Decimal(rsuProjection.ny_sourced_cents).div(
        new Decimal(Math.max(1, rsuProjection.total_gross_cents)),
      );
      effNyRate = rsuNyRate.times(nyFrac);
      effCaRate = rsuCaRate.times(ONE.minus(nyFrac));
    } else if (caActive) {
      effCaRate = rsuCaRate;
    } else if (nyActive) {
      effNyRate = rsuNyRate;
    }
    const denom = rsuFedRate.plus(effCaRate).plus(effNyRate).plus(new Decimal('0.0145'));
    if (denom.gt(ZERO)) {
      for (const ownerKey of ['user', 'spouse', 'joint'] as const) {
        const rsuWh = postPayslipRsuWhByOwner[ownerKey];
        if (rsuWh <= 0) continue;
        const fedPart = roundCents(new Decimal(rsuWh).times(rsuFedRate).div(denom));
        const caPart = roundCents(new Decimal(rsuWh).times(effCaRate).div(denom));
        const nyPart = roundCents(new Decimal(rsuWh).times(effNyRate).div(denom));
        const medPart = rsuWh - fedPart - caPart - nyPart;
        fedWithheldYtd[ownerKey] += fedPart;
        if (caPart > 0) {
          stateWithheldYtd[ownerKey].CA = (stateWithheldYtd[ownerKey].CA ?? 0) + caPart;
        }
        if (nyPart > 0) {
          stateWithheldYtd[ownerKey].NY = (stateWithheldYtd[ownerKey].NY ?? 0) + nyPart;
        }
        medicareWithheldYtd += Math.max(0, medPart);
      }
    }
  }

  // RSU vested (informational) & projected remaining RSU gross + withholding per owner
  let userRsuVested = 0;
  let spouseRsuVested = 0;
  let userProjectedRsuGross = 0;
  let spouseProjectedRsuGross = 0;
  let userProjectedRsuFedWh = 0;
  let spouseProjectedRsuFedWh = 0;
  let userProjectedRsuCaWh = 0;
  let spouseProjectedRsuCaWh = 0;
  let userProjectedRsuNyWh = 0;
  let spouseProjectedRsuNyWh = 0;
  let userRsuNySourced = 0;
  let spouseRsuNySourced = 0;
  let userVestedRsuCaSourced = 0;
  let spouseVestedRsuCaSourced = 0;
  let userProjectedRsuCaSourced = 0;
  let spouseProjectedRsuCaSourced = 0;

  for (const ev of rsuProjection.vest_events) {
    const gross = Number(ev.gross_cents || 0);
    const evNy = Number(ev.ny_sourced_cents || 0);
    const evCa = Number(ev.ca_sourced_cents || 0);
    const isSpouse = String(ev.owner || 'user').toLowerCase() === 'spouse';
    if (ev.status === 'vested') {
      if (isSpouse) {
        spouseRsuVested += gross;
        spouseRsuNySourced += evNy;
        spouseVestedRsuCaSourced += evCa;
      } else {
        userRsuVested += gross;
        userRsuNySourced += evNy;
        userVestedRsuCaSourced += evCa;
      }
    } else if (includeProjectedRsus) {
      const fWh = Number(ev.projected_fed_wh_cents || 0);
      const cWh = caActive ? Number(ev.projected_ca_wh_cents || 0) : 0;
      const nWh = nyActive ? Number(ev.projected_ny_wh_cents || 0) : 0;
      if (isSpouse) {
        spouseProjectedRsuGross += gross;
        spouseProjectedRsuFedWh += fWh;
        spouseProjectedRsuCaWh += cWh;
        spouseProjectedRsuNyWh += nWh;
        spouseRsuNySourced += evNy;
        spouseProjectedRsuCaSourced += evCa;
      } else {
        userProjectedRsuGross += gross;
        userProjectedRsuFedWh += fWh;
        userProjectedRsuCaWh += cWh;
        userProjectedRsuNyWh += nWh;
        userRsuNySourced += evNy;
        userProjectedRsuCaSourced += evCa;
      }
    }
  }

  // Projected remaining paycheck wages per earner
  const userPerCheckFedWages = baselines.user.found
    ? Math.max(
        0,
        baselines.user.regular_salary_cents -
          baselines.user.pretax_401k_cents -
          baselines.user.pretax_sec125_cents -
          baselines.user.pretax_hsa_cents -
          baselines.user.pretax_commuter_cents,
      )
    : 0;
  const spousePerCheckFedWages = baselines.spouse.found
    ? Math.max(
        0,
        baselines.spouse.regular_salary_cents -
          baselines.spouse.pretax_401k_cents -
          baselines.spouse.pretax_sec125_cents -
          baselines.spouse.pretax_hsa_cents -
          baselines.spouse.pretax_commuter_cents,
      )
    : 0;

  const userProjectedRemWages = userRemPaychecks * userPerCheckFedWages;
  const spouseProjectedRemWages = spouseRemPaychecks * spousePerCheckFedWages;

  const userEarnedYtd = userWagesYtd + investmentYtd.user;
  const spouseEarnedYtd = spouseWagesYtd + investmentYtd.spouse;
  const jointInvestmentYtd = investmentYtd.joint;
  const bothInvestmentYtd = investmentYtd.user + investmentYtd.spouse + jointInvestmentYtd;
  const bothWagesYtd = userWagesYtd + spouseWagesYtd;
  const bothEarnedYtd = bothWagesYtd + bothInvestmentYtd;

  const userProjectedIncome = userEarnedYtd + userProjectedRemWages + userProjectedRsuGross;
  const spouseProjectedIncome = spouseEarnedYtd + spouseProjectedRemWages + spouseProjectedRsuGross;
  const bothProjectedIncome =
    bothEarnedYtd +
    userProjectedRemWages +
    spouseProjectedRemWages +
    userProjectedRsuGross +
    spouseProjectedRsuGross;

  // Projected remaining withholding per earner across federal + active states
  const userRemFedWh =
    userRemPaychecks *
      (baselines.user.withholding_fed_cents + baselines.user.withholding_fed_extra_cents) +
    userProjectedRsuFedWh;
  const spouseRemFedWh =
    spouseRemPaychecks *
      (baselines.spouse.withholding_fed_cents + baselines.spouse.withholding_fed_extra_cents) +
    spouseProjectedRsuFedWh;

  const userRemStateWh: Record<string, number> = {};
  const spouseRemStateWh: Record<string, number> = {};
  for (const st of activeStates) {
    if (st === 'CA') {
      userRemStateWh.CA =
        userRemPaychecks * baselines.user.withholding_ca_cents + userProjectedRsuCaWh;
      spouseRemStateWh.CA =
        spouseRemPaychecks * baselines.spouse.withholding_ca_cents + spouseProjectedRsuCaWh;
    } else if (st === 'NY') {
      userRemStateWh.NY =
        userRemPaychecks * (userExtraState.stateWhPerCheck.NY ?? 0) + userProjectedRsuNyWh;
      spouseRemStateWh.NY =
        spouseRemPaychecks * (spouseExtraState.stateWhPerCheck.NY ?? 0) + spouseProjectedRsuNyWh;
    } else {
      userRemStateWh[st] = userRemPaychecks * (userExtraState.stateWhPerCheck[st] ?? 0);
      spouseRemStateWh[st] = spouseRemPaychecks * (spouseExtraState.stateWhPerCheck[st] ?? 0);
    }
  }

  // Direct estimated payments per jurisdiction (attributed to 'both')
  let directFed = 0;
  const directStates: Record<string, number> = {};
  for (const st of activeStates) {
    directStates[st] = 0;
  }
  for (const p of directPayments) {
    const rawJur = String(p.jurisdiction || '').trim();
    const amt = Number(p.amount_cents || 0);
    const low = rawJur.toLowerCase();
    if (low === 'federal' || low === 'fed') {
      directFed += amt;
    } else {
      const stCode = jurisdictionToStateCode(rawJur);
      if (stCode && seenStates.has(stCode)) {
        directStates[stCode] = (directStates[stCode] ?? 0) + amt;
      }
    }
  }
  const jointDirectPaymentsCents =
    directFed + activeStates.reduce((acc, st) => acc + (directStates[st] ?? 0), 0);

  // Build or reuse baseTaxInput & baseAnnual (YTD + projected RSUs if enabled)
  let baseTaxInput: TaxInput;
  if (input.baseTaxInput) {
    baseTaxInput = input.baseTaxInput;
  } else {
    let baseUserFed = userWagesYtd;
    let baseSpouseFed = spouseWagesYtd;
    let baseUserCa = userCaWagesYtd;
    let baseSpouseCa = spouseCaWagesYtd;
    let baseUserOasdi = userOasdiWagesYtd;
    let baseSpouseOasdi = spouseOasdiWagesYtd;
    let baseUserMed = userMedicareWagesYtd;
    let baseSpouseMed = spouseMedicareWagesYtd;
    let baseUserCasdi = userCasdiWagesYtd;
    let baseSpouseCasdi = spouseCasdiWagesYtd;
    let baseFedWh = fedWithheldYtd.user + fedWithheldYtd.spouse + fedWithheldYtd.joint;
    let baseCaWh =
      (stateWithheldYtd.user.CA ?? 0) +
      (stateWithheldYtd.spouse.CA ?? 0) +
      (stateWithheldYtd.joint.CA ?? 0);
    let baseNyWh =
      (stateWithheldYtd.user.NY ?? 0) +
      (stateWithheldYtd.spouse.NY ?? 0) +
      (stateWithheldYtd.joint.NY ?? 0);

    if (includeProjectedRsus && rsuProjection.projected_gross_cents > 0) {
      baseUserFed += userProjectedRsuGross;
      baseUserCa += userProjectedRsuGross;
      baseUserOasdi += userProjectedRsuGross;
      baseUserMed += userProjectedRsuGross;
      baseUserCasdi += userProjectedRsuGross;
      baseSpouseFed += spouseProjectedRsuGross;
      baseSpouseCa += spouseProjectedRsuGross;
      baseSpouseOasdi += spouseProjectedRsuGross;
      baseSpouseMed += spouseProjectedRsuGross;
      baseSpouseCasdi += spouseProjectedRsuGross;
      baseFedWh += rsuProjection.projected_fed_wh_cents;
      if (caActive) baseCaWh += rsuProjection.projected_ca_wh_cents;
      if (nyActive) baseNyWh += rsuProjection.projected_ny_wh_cents;
    }

    const rsuNySourced = includeProjectedRsus
      ? rsuProjection.ny_sourced_cents
      : rsuProjection.vest_events
          .filter((ev) => ev.status === 'vested')
          .reduce((acc, ev) => acc + Number(ev.ny_sourced_cents || 0), 0);
    const baseNySourced = nyActive ? Math.max(nySourcedWagesYtd, rsuNySourced) : 0;

    const stWages: Record<string, number> = { ...stateWagesMapYtd };
    const stWh: Record<string, number> = {};
    for (const st of activeStates) {
      stWh[st] =
        (stateWithheldYtd.user[st] ?? 0) +
        (stateWithheldYtd.spouse[st] ?? 0) +
        (stateWithheldYtd.joint[st] ?? 0);
    }
    if (!('CA' in stWages)) stWages.CA = baseUserCa + baseSpouseCa;
    stWh.CA = baseCaWh;
    if (!('NY' in stWages)) stWages.NY = baseNySourced;
    stWh.NY = baseNyWh;

    baseTaxInput = {
      tax_year: taxYear,
      user_fed_wages_cents: baseUserFed,
      spouse_fed_wages_cents: baseSpouseFed,
      user_ca_wages_cents: baseUserCa,
      spouse_ca_wages_cents: baseSpouseCa,
      ny_sourced_wages_cents: baseNySourced,
      user_oasdi_wages_cents: baseUserOasdi,
      spouse_oasdi_wages_cents: baseSpouseOasdi,
      user_medicare_wages_cents: baseUserMed,
      spouse_medicare_wages_cents: baseSpouseMed,
      user_casdi_wages_cents: baseUserCasdi,
      spouse_casdi_wages_cents: baseSpouseCasdi,
      ordinary_interest_cents: ordinaryInterestYtd,
      us_treasury_interest_cents: usTreasuryInterestYtd,
      tax_exempt_interest_cents: taxExemptInterestYtd,
      ordinary_dividends_cents: ordinaryDividendsYtd,
      qualified_dividends_cents: Math.min(qualifiedDividendsYtd, ordinaryDividendsYtd),
      short_term_cap_gain_cents: stCapGainYtd,
      long_term_cap_gain_cents: ltCapGainYtd,
      manual_fed_adjustment_cents: otherMiscIncomeYtd,
      manual_ca_adjustment_cents: otherMiscIncomeYtd,
      fed_cap_loss_carryforward_cents: priorYear
        ? Number(priorYear.fed_cap_loss_carryforward_cents || 0)
        : 0,
      ca_cap_loss_carryforward_cents: priorYear
        ? Number(priorYear.ca_cap_loss_carryforward_cents || 0)
        : 0,
      hsa_fed_exempt_contrib_cents: hsaContribYtd,
      hsa_earnings_cents: hsaEarningsYtd,
      ca_commuter_addback_cents: caCommuterAddbackYtd,
      foreign_tax_credit_cents: foreignTaxCreditYtd,
      fed_withheld_cents: baseFedWh,
      ca_withheld_cents: baseCaWh,
      ny_withheld_cents: baseNyWh,
      oasdi_withheld_cents:
        oasdiWithheldByOwner.user + oasdiWithheldByOwner.spouse + oasdiWithheldByOwner.joint,
      medicare_withheld_cents: medicareWithheldYtd,
      casdi_withheld_cents: casdiWithheldYtd,
      active_states: activeStates,
      resident_state: residentState,
      custom_state_configs: householdSettings.state_settings.custom_state_configs,
      state_wages_cents: stWages,
      state_withheld_cents: stWh,
    };
  }

  const baseAnnual = input.annualResult ?? computeAnnualTaxes(baseTaxInput, taxConfig);

  // Compute full-year projected AnnualTaxesResult
  let projectedAnnual: AnnualTaxesResult;
  if (userRemPaychecks === 0 && spouseRemPaychecks === 0) {
    projectedAnnual = baseAnnual;
  } else {
    const resolvedBase = createTaxInput(baseTaxInput);
    const userPerCheckFica = baselines.user.found
      ? Math.max(
          0,
          baselines.user.regular_salary_cents -
            baselines.user.pretax_sec125_cents -
            baselines.user.pretax_hsa_cents -
            baselines.user.pretax_commuter_cents,
        )
      : 0;
    const spousePerCheckFica = baselines.spouse.found
      ? Math.max(
          0,
          baselines.spouse.regular_salary_cents -
            baselines.spouse.pretax_sec125_cents -
            baselines.spouse.pretax_hsa_cents -
            baselines.spouse.pretax_commuter_cents,
        )
      : 0;

    const userRemFica = userRemPaychecks * userPerCheckFica;
    const spouseRemFica = spouseRemPaychecks * spousePerCheckFica;
    const remHsa =
      userRemPaychecks * baselines.user.pretax_hsa_cents +
      spouseRemPaychecks * baselines.spouse.pretax_hsa_cents;
    const remCommuter =
      userRemPaychecks * baselines.user.pretax_commuter_cents +
      spouseRemPaychecks * baselines.spouse.pretax_commuter_cents;
    const remNyWages =
      userRemPaychecks * (userExtraState.stateWagesPerCheck.NY ?? 0) +
      spouseRemPaychecks * (spouseExtraState.stateWagesPerCheck.NY ?? 0);

    const projStateWages: Record<string, number> = { ...(resolvedBase.state_wages_cents ?? {}) };
    const projStateWh: Record<string, number> = { ...(resolvedBase.state_withheld_cents ?? {}) };
    if (caActive) {
      projStateWages.CA =
        (projStateWages.CA ?? 0) + userProjectedRemWages + spouseProjectedRemWages;
      projStateWh.CA =
        (projStateWh.CA ?? 0) +
        userRemPaychecks * baselines.user.withholding_ca_cents +
        spouseRemPaychecks * baselines.spouse.withholding_ca_cents;
    }
    if (nyActive) {
      projStateWages.NY = (projStateWages.NY ?? 0) + remNyWages;
      projStateWh.NY =
        (projStateWh.NY ?? 0) +
        userRemPaychecks * (userExtraState.stateWhPerCheck.NY ?? 0) +
        spouseRemPaychecks * (spouseExtraState.stateWhPerCheck.NY ?? 0);
    }
    for (const st of activeStates) {
      if (st === 'CA' || st === 'NY') continue;
      const extraWages =
        userRemPaychecks * (userExtraState.stateWagesPerCheck[st] ?? 0) +
        spouseRemPaychecks * (spouseExtraState.stateWagesPerCheck[st] ?? 0);
      if (extraWages > 0) {
        projStateWages[st] = (projStateWages[st] ?? 0) + extraWages;
      }
      const extraWh =
        userRemPaychecks * (userExtraState.stateWhPerCheck[st] ?? 0) +
        spouseRemPaychecks * (spouseExtraState.stateWhPerCheck[st] ?? 0);
      if (extraWh > 0) {
        projStateWh[st] = (projStateWh[st] ?? 0) + extraWh;
      }
    }

    const remPaycheckFedWh =
      userRemPaychecks *
        (baselines.user.withholding_fed_cents + baselines.user.withholding_fed_extra_cents) +
      spouseRemPaychecks *
        (baselines.spouse.withholding_fed_cents + baselines.spouse.withholding_fed_extra_cents);
    const remPaycheckCaWh = caActive
      ? userRemPaychecks * baselines.user.withholding_ca_cents +
        spouseRemPaychecks * baselines.spouse.withholding_ca_cents
      : 0;
    const remPaycheckNyWh = nyActive
      ? userRemPaychecks * (userExtraState.stateWhPerCheck.NY ?? 0) +
        spouseRemPaychecks * (spouseExtraState.stateWhPerCheck.NY ?? 0)
      : 0;

    projectedAnnual = computeAnnualTaxes(
      {
        ...resolvedBase,
        user_fed_wages_cents: resolvedBase.user_fed_wages_cents + userProjectedRemWages,
        spouse_fed_wages_cents: resolvedBase.spouse_fed_wages_cents + spouseProjectedRemWages,
        user_ca_wages_cents: resolvedBase.user_ca_wages_cents + userProjectedRemWages,
        spouse_ca_wages_cents: resolvedBase.spouse_ca_wages_cents + spouseProjectedRemWages,
        ny_sourced_wages_cents: nyActive ? resolvedBase.ny_sourced_wages_cents + remNyWages : 0,
        // Keep OASDI wages at YTD recorded values since per-check OASDI withholding is not projected,
        // preserving exact excess_oasdi_credit_cents alignment with baseAnnual & earner_breakdown.
        user_oasdi_wages_cents: resolvedBase.user_oasdi_wages_cents,
        spouse_oasdi_wages_cents: resolvedBase.spouse_oasdi_wages_cents,
        user_medicare_wages_cents: resolvedBase.user_medicare_wages_cents + userRemFica,
        spouse_medicare_wages_cents: resolvedBase.spouse_medicare_wages_cents + spouseRemFica,
        user_casdi_wages_cents: caActive
          ? resolvedBase.user_casdi_wages_cents + userRemFica
          : resolvedBase.user_casdi_wages_cents,
        spouse_casdi_wages_cents:
          caActive && baselines.spouse.casdi_covered
            ? resolvedBase.spouse_casdi_wages_cents + spouseRemFica
            : resolvedBase.spouse_casdi_wages_cents,
        hsa_fed_exempt_contrib_cents: resolvedBase.hsa_fed_exempt_contrib_cents + remHsa,
        ca_commuter_addback_cents: resolvedBase.ca_commuter_addback_cents + remCommuter,
        fed_withheld_cents: resolvedBase.fed_withheld_cents + remPaycheckFedWh,
        ca_withheld_cents: resolvedBase.ca_withheld_cents + remPaycheckCaWh,
        ny_withheld_cents: resolvedBase.ny_withheld_cents + remPaycheckNyWh,
        state_wages_cents: projStateWages,
        state_withheld_cents: projStateWh,
      },
      taxConfig,
    );
  }

  // Attribute YTD excess OASDI credit
  const bothExcessOasdi = baseAnnual.federal.excess_oasdi_credit_cents;
  let userExcessOasdi = 0;
  let spouseExcessOasdi = 0;
  if (bothExcessOasdi > 0) {
    const oasdiCap = taxConfig.oasdi_wage_base_cents;
    const oasdiRate = new Decimal(String(taxConfig.oasdi_rate));
    const userOasdiMax = roundCents(
      new Decimal(Math.min(Math.max(0, userOasdiWagesYtd), oasdiCap)).times(oasdiRate),
    );
    const spouseOasdiMax = roundCents(
      new Decimal(Math.min(Math.max(0, spouseOasdiWagesYtd), oasdiCap)).times(oasdiRate),
    );
    const rawUserExcess = Math.max(0, oasdiWithheldByOwner.user - userOasdiMax);
    const rawSpouseExcess = Math.max(0, oasdiWithheldByOwner.spouse - spouseOasdiMax);
    if (rawUserExcess > 0 && rawSpouseExcess === 0) {
      userExcessOasdi = bothExcessOasdi;
    } else if (rawSpouseExcess > 0 && rawUserExcess === 0) {
      spouseExcessOasdi = bothExcessOasdi;
    } else if (rawUserExcess > 0 && rawSpouseExcess > 0) {
      const ratio = new Decimal(rawUserExcess).div(new Decimal(rawUserExcess + rawSpouseExcess));
      userExcessOasdi = roundCents(new Decimal(bothExcessOasdi).times(ratio));
      spouseExcessOasdi = bothExcessOasdi - userExcessOasdi;
    }
  }

  // Income share percentages & proportional liability allocation
  const globalSplit = computeShareSplit(userProjectedIncome, spouseProjectedIncome);
  const { userSharePct, spouseSharePct } = globalSplit;

  const bothFedLiability = projectedAnnual.federal.total_tax_cents;
  const [userFedLiability, spouseFedLiability] = splitAmountByRatio(
    bothFedLiability,
    globalSplit.userRatio,
  );

  const bothFedMetric = buildJurisdictionMetric({
    jurisdiction: 'federal',
    label: 'Federal',
    withheldYtdCents: fedWithheldYtd.user + fedWithheldYtd.spouse + fedWithheldYtd.joint,
    directPaymentsCents: directFed,
    excessOasdiCreditCents: bothExcessOasdi,
    projectedRemainingWithholdingCents: userRemFedWh + spouseRemFedWh,
    projectedTaxLiabilityCents: bothFedLiability,
    incomeSharePct: '100.00',
  });

  const userFedMetric = buildJurisdictionMetric({
    jurisdiction: 'federal',
    label: 'Federal',
    withheldYtdCents: fedWithheldYtd.user,
    directPaymentsCents: 0,
    excessOasdiCreditCents: userExcessOasdi,
    projectedRemainingWithholdingCents: userRemFedWh,
    projectedTaxLiabilityCents: userFedLiability,
    incomeSharePct: globalSplit.userSharePct,
  });

  const spouseFedMetric = buildJurisdictionMetric({
    jurisdiction: 'federal',
    label: 'Federal',
    withheldYtdCents: fedWithheldYtd.spouse,
    directPaymentsCents: 0,
    excessOasdiCreditCents: spouseExcessOasdi,
    projectedRemainingWithholdingCents: spouseRemFedWh,
    projectedTaxLiabilityCents: spouseFedLiability,
    incomeSharePct: globalSplit.spouseSharePct,
  });

  const normalizedResidentState =
    normalizeStateCode(residentState) ?? normalizeStateCode(projectedAnnual.resident_state);
  const bothStatesMetrics: Record<string, EarnerJurisdictionMetrics> = {};
  const userStatesMetrics: Record<string, EarnerJurisdictionMetrics> = {};
  const spouseStatesMetrics: Record<string, EarnerJurisdictionMetrics> = {};

  for (const st of activeStates) {
    const label = stateName(st);
    const bothStLiability = projectedAnnual.states[st]?.total_tax_cents ?? 0;

    const uWhYtd = stateWithheldYtd.user[st] ?? 0;
    const sWhYtd = stateWithheldYtd.spouse[st] ?? 0;
    const jWhYtd = stateWithheldYtd.joint[st] ?? 0;
    const uRemWh = userRemStateWh[st] ?? 0;
    const sRemWh = spouseRemStateWh[st] ?? 0;

    let stateSplit: EarnerShareSplit;
    const isResidentState = normalizedResidentState !== null && st === normalizedResidentState;
    if (isResidentState) {
      stateSplit = globalSplit;
    } else {
      let userStIncome = 0;
      let spouseStIncome = 0;
      if (st === 'NY') {
        userStIncome =
          Math.max(nyWagesYtdByOwner.user, userRsuNySourced) +
          userRemPaychecks * (userExtraState.stateWagesPerCheck.NY ?? 0);
        spouseStIncome =
          Math.max(nyWagesYtdByOwner.spouse, spouseRsuNySourced) +
          spouseRemPaychecks * (spouseExtraState.stateWagesPerCheck.NY ?? 0);
      } else if (st === 'CA') {
        let userCaYtd = userCaWagesYtd;
        if (userCaYtd <= 0 && uWhYtd > 0) {
          userCaYtd = userWagesYtd;
        }
        let spouseCaYtd = explicitSpouseCaWagesYtd;
        if (spouseCaYtd <= 0 && sWhYtd > 0) {
          spouseCaYtd = spouseWagesYtd;
        }
        const userCaRem =
          userCaYtd > 0 || baselines.user.withholding_ca_cents > 0 ? userProjectedRemWages : 0;
        const spouseCaRem =
          spouseCaYtd > 0 || baselines.spouse.withholding_ca_cents > 0
            ? spouseProjectedRemWages
            : 0;
        userStIncome =
          Math.max(userCaYtd, userVestedRsuCaSourced) + userCaRem + userProjectedRsuCaSourced;
        spouseStIncome =
          Math.max(spouseCaYtd, spouseVestedRsuCaSourced) +
          spouseCaRem +
          spouseProjectedRsuCaSourced;
      } else {
        userStIncome =
          (stateWagesYtdByOwner.user[st] ?? 0) +
          userRemPaychecks * (userExtraState.stateWagesPerCheck[st] ?? 0);
        spouseStIncome =
          (stateWagesYtdByOwner.spouse[st] ?? 0) +
          spouseRemPaychecks * (spouseExtraState.stateWagesPerCheck[st] ?? 0);
      }

      if (Math.max(0, userStIncome) + Math.max(0, spouseStIncome) > 0) {
        stateSplit = computeShareSplit(userStIncome, spouseStIncome);
      } else if (bothStLiability > 0) {
        const uWhTotal = uWhYtd + uRemWh;
        const sWhTotal = sWhYtd + sRemWh;
        if (Math.max(0, uWhTotal) + Math.max(0, sWhTotal) > 0) {
          stateSplit = computeShareSplit(uWhTotal, sWhTotal);
        } else {
          stateSplit = globalSplit;
        }
      } else {
        stateSplit = { userRatio: null, userSharePct: '0.00', spouseSharePct: '0.00' };
      }
    }

    const [userStLiability, spouseStLiability] = splitAmountByRatio(
      bothStLiability,
      stateSplit.userRatio,
    );

    bothStatesMetrics[st] = buildJurisdictionMetric({
      jurisdiction: st,
      label,
      withheldYtdCents: uWhYtd + sWhYtd + jWhYtd,
      directPaymentsCents: directStates[st] ?? 0,
      projectedRemainingWithholdingCents: uRemWh + sRemWh,
      projectedTaxLiabilityCents: bothStLiability,
      incomeSharePct: '100.00',
    });
    userStatesMetrics[st] = buildJurisdictionMetric({
      jurisdiction: st,
      label,
      withheldYtdCents: uWhYtd,
      directPaymentsCents: 0,
      projectedRemainingWithholdingCents: uRemWh,
      projectedTaxLiabilityCents: userStLiability,
      incomeSharePct: stateSplit.userSharePct,
    });
    spouseStatesMetrics[st] = buildJurisdictionMetric({
      jurisdiction: st,
      label,
      withheldYtdCents: sWhYtd,
      directPaymentsCents: 0,
      projectedRemainingWithholdingCents: sRemWh,
      projectedTaxLiabilityCents: spouseStLiability,
      incomeSharePct: stateSplit.spouseSharePct,
    });
  }

  const userDisplayName = householdSettings?.owners?.user?.display_name?.trim() || 'Primary';
  const spouseDisplayName = householdSettings?.owners?.spouse?.display_name?.trim() || 'Spouse';

  const userActive =
    userHasW2 || userWagesYtd > 0 || baselines.user.found || userProjectedRsuGross > 0;
  const spouseActive =
    spouseHasW2 || spouseWagesYtd > 0 || baselines.spouse.found || spouseProjectedRsuGross > 0;
  const bothHasW2 =
    userActive && spouseActive
      ? userHasW2 && spouseHasW2
      : userActive
        ? userHasW2
        : spouseActive
          ? spouseHasW2
          : false;

  const makeView = (
    scope: EarnerScope,
    displayName: string,
    params: {
      wagesYtd: number;
      rsuVested: number;
      investmentYtd: number;
      earnedYtd: number;
      projectedRemWages: number;
      projectedRemRsu: number;
      projectedIncome: number;
      remainingPaychecks: number;
      hasW2: boolean;
      incomeSharePct: string;
      federal: EarnerJurisdictionMetrics;
      states: Record<string, EarnerJurisdictionMetrics>;
    },
  ): EarnerViewSummary => ({
    scope,
    display_name: displayName,
    wages_ytd_cents: params.wagesYtd,
    rsu_vested_cents: params.rsuVested,
    investment_income_ytd_cents: params.investmentYtd,
    earned_ytd_cents: params.earnedYtd,
    projected_remaining_wages_cents: params.projectedRemWages,
    projected_remaining_rsu_cents: params.projectedRemRsu,
    projected_income_cents: params.projectedIncome,
    remaining_paychecks: params.remainingPaychecks,
    has_w2: params.hasW2,
    income_share_pct: params.incomeSharePct,
    total: sumJurisdictionMetrics(
      params.federal,
      params.states,
      activeStates,
      params.incomeSharePct,
    ),
    federal: params.federal,
    states: params.states,
  });

  const bothView = makeView('both', 'Both (Household)', {
    wagesYtd: bothWagesYtd,
    rsuVested: userRsuVested + spouseRsuVested,
    investmentYtd: bothInvestmentYtd,
    earnedYtd: bothEarnedYtd,
    projectedRemWages: userProjectedRemWages + spouseProjectedRemWages,
    projectedRemRsu: userProjectedRsuGross + spouseProjectedRsuGross,
    projectedIncome: bothProjectedIncome,
    remainingPaychecks: userRemPaychecks + spouseRemPaychecks,
    hasW2: bothHasW2,
    incomeSharePct: '100.00',
    federal: bothFedMetric,
    states: bothStatesMetrics,
  });

  const userView = makeView('user', userDisplayName, {
    wagesYtd: userWagesYtd,
    rsuVested: userRsuVested,
    investmentYtd: investmentYtd.user,
    earnedYtd: userEarnedYtd,
    projectedRemWages: userProjectedRemWages,
    projectedRemRsu: userProjectedRsuGross,
    projectedIncome: userProjectedIncome,
    remainingPaychecks: userRemPaychecks,
    hasW2: userHasW2,
    incomeSharePct: userSharePct,
    federal: userFedMetric,
    states: userStatesMetrics,
  });

  const spouseView = makeView('spouse', spouseDisplayName, {
    wagesYtd: spouseWagesYtd,
    rsuVested: spouseRsuVested,
    investmentYtd: investmentYtd.spouse,
    earnedYtd: spouseEarnedYtd,
    projectedRemWages: spouseProjectedRemWages,
    projectedRemRsu: spouseProjectedRsuGross,
    projectedIncome: spouseProjectedIncome,
    remainingPaychecks: spouseRemPaychecks,
    hasW2: spouseHasW2,
    incomeSharePct: spouseSharePct,
    federal: spouseFedMetric,
    states: spouseStatesMetrics,
  });

  const buildStanding = (
    scope: 'user' | 'spouse',
    view: EarnerViewSummary,
    isActive: boolean,
  ): EarnerPaymentStanding => {
    const due = view.total.projected_balance_due_cents;
    const statesStandings: Record<string, EarnerJurisdictionStanding> = {};
    for (const st of activeStates) {
      const row = view.states[st];
      if (row) {
        statesStandings[st] = toJurisdictionStanding(row);
      }
    }
    return {
      scope,
      display_name: view.display_name,
      is_active: isActive,
      income_share_pct: view.income_share_pct,
      status: classifyPaymentStatus(due),
      projected_tax_payments_cents: view.total.projected_tax_payments_cents,
      projected_tax_liability_cents: view.total.projected_tax_liability_cents,
      projected_balance_due_cents: due,
      overpaid_cents: Math.max(0, -due),
      underpaid_cents: Math.max(0, due),
      federal: toJurisdictionStanding(view.federal),
      states: statesStandings,
    };
  };

  const userStandingActive =
    userActive ||
    userView.total.taxes_paid_ytd_cents > 0 ||
    userView.investment_income_ytd_cents !== 0;
  const spouseStandingActive =
    spouseActive ||
    spouseView.total.taxes_paid_ytd_cents > 0 ||
    spouseView.investment_income_ytd_cents !== 0;

  const userStanding = buildStanding('user', userView, userStandingActive);
  const spouseStanding = buildStanding('spouse', spouseView, spouseStandingActive);
  const earnersList: EarnerPaymentStanding[] = [userStanding, spouseStanding];
  const activeEarners = earnersList.filter((e) => e.is_active);
  const overpaidEarners = activeEarners.filter((e) => e.status === 'overpaid').map((e) => e.scope);
  const underpaidEarners = activeEarners
    .filter((e) => e.status === 'underpaid')
    .map((e) => e.scope);
  const settledEarners = activeEarners.filter((e) => e.status === 'settled').map((e) => e.scope);
  const totalOverpaidByEarners = activeEarners.reduce((sum, e) => sum + e.overpaid_cents, 0);
  const totalUnderpaidByEarners = activeEarners.reduce((sum, e) => sum + e.underpaid_cents, 0);
  const crossEarnerOffsetCents = Math.min(totalOverpaidByEarners, totalUnderpaidByEarners);

  const overpaymentSummary: EarnerOverpaymentSummary = {
    earners: earnersList,
    overpaid_earners: overpaidEarners,
    underpaid_earners: underpaidEarners,
    settled_earners: settledEarners,
    cross_earner_offset_cents: crossEarnerOffsetCents,
    household_status: classifyPaymentStatus(bothView.total.projected_balance_due_cents),
    household_net_balance_due_cents: bothView.total.projected_balance_due_cents,
    joint_direct_payments_cents: jointDirectPaymentsCents,
  };

  return {
    breakdown: {
      as_of_date: asOfDateIso,
      active_states: activeStates,
      joint_investment_income_cents: jointInvestmentYtd,
      joint_direct_payments_cents: jointDirectPaymentsCents,
      both: bothView,
      user: userView,
      spouse: spouseView,
      overpayment_summary: overpaymentSummary,
    },
    projectedAnnual,
  };
}

/**
 * Compute Primary / Spouse / Both earner breakdown across Total, Federal, and all active states.
 */
export function computeEarnerBreakdown(input: EarnerBreakdownInput): EarnerBreakdownSummary {
  return computeEarnerBreakdownWithAnnual(input).breakdown;
}
