import type {
  DocumentRecord,
  EarnerBaseline,
  LineItemRecord,
  PriorYearReturnRecord,
  RsuYearProjection,
  TaxConfig,
  WithholdingPlanResponse,
  WithholdingRecommendation,
} from '../shared/types.js';
import {
  Decimal,
  DecimalValue,
  HUNDRED,
  ONE,
  ZERO,
  parseDecimal,
  parseRate,
  roundCents,
} from './decimal.js';
import { legacyKeyForState, normalizeStateCode } from './state-registry.js';
import { computeAnnualTaxes, computeQuarterlyPlan } from './tax-engine.js';
import { validateTaxConfig } from './tax-tables.js';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;
const MIN_DATE_ISO = '0001-01-01';

function parseDateIso(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.length >= 10) {
    const head = value.slice(0, 10);
    if (!ISO_DATE_RE.test(head)) return null;
    const [y, m, d] = head.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m! - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return head;
  }
  return null;
}

function parseCecPeriodEnd(payPeriodLabel: unknown): string | null {
  if (typeof payPeriodLabel !== 'string' || !payPeriodLabel.includes('/')) {
    return null;
  }
  const slashIdx = payPeriodLabel.indexOf('/');
  const p0 = payPeriodLabel.slice(0, slashIdx).trim();
  const p1 = payPeriodLabel.slice(slashIdx + 1).trim();
  if (!/^\d+$/.test(p0) || !/^\d+$/.test(p1)) {
    return null;
  }
  const month = Number.parseInt(p0, 10);
  if (month < 1 || month > 12) {
    return null;
  }
  const rawYr = Number.parseInt(p1, 10);
  const year = p1.length <= 2 ? (rawYr <= 79 ? 2000 + rawYr : 1900 + rawYr) : rawYr;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
}

function formatDollars(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function isExcludedItem(item: LineItemRecord): boolean {
  return item.confidence_status === 'excluded' || item.reconciliation_status === 'excluded_user';
}

function sumCategories(
  items: readonly LineItemRecord[],
  categories: ReadonlySet<string> | string,
): number {
  let total = 0;
  if (typeof categories === 'string') {
    for (const item of items) {
      if (item.category === categories) {
        total += Number(item.amount_cents || 0);
      }
    }
  } else {
    for (const item of items) {
      if (categories.has(item.category)) {
        total += Number(item.amount_cents || 0);
      }
    }
  }
  return total;
}

function extractUserBaseline(
  userDocs: ReadonlyArray<[number, DocumentRecord]>,
  itemsByDoc: Map<string, LineItemRecord[]>,
): EarnerBaseline {
  const empty: EarnerBaseline = {
    found: false,
    institution: 'Primary Employer',
    pay_periods_per_year: 24,
    latest_pay_period_end: null,
    latest_statement_date: null,
    document_id: null,
    regular_salary_cents: 0,
    annual_salary_cents: 0,
    withholding_fed_cents: 0,
    withholding_fed_extra_cents: 0,
    withholding_ca_cents: 0,
    pretax_401k_cents: 0,
    pretax_sec125_cents: 0,
    pretax_hsa_cents: 0,
    pretax_commuter_cents: 0,
    withholding_elections: null,
  };
  if (userDocs.length === 0) {
    return empty;
  }

  interface PeriodGroup {
    sortD: string;
    docIdx: number;
    pageNum: number;
    doc: DocumentRecord;
    items: LineItemRecord[];
  }

  const periodGroups: PeriodGroup[] = [];
  for (const [docIdx, doc] of userDocs) {
    const docId = String(doc.id);
    const docItems = (itemsByDoc.get(docId) ?? []).filter(
      (it) => !isExcludedItem(it) && String(it.amount_scope || 'period') === 'period',
    );
    const grouped = new Map<
      string,
      { pDate: string | null; pageNum: number; items: LineItemRecord[] }
    >();
    for (const it of docItems) {
      const pDate = parseDateIso(it.pay_period_end) ?? parseDateIso(it.statement_date);
      const pageNum = Number(it.page_number || 1);
      const key = `${pDate ?? 'null'}\0${pageNum}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.items.push(it);
      } else {
        grouped.set(key, { pDate, pageNum, items: [it] });
      }
    }
    for (const { pDate, pageNum, items } of grouped.values()) {
      const sortD = pDate ?? `${Number(doc.tax_year || 1900)}-01-01`;
      periodGroups.push({ sortD, docIdx, pageNum, doc, items });
    }
  }

  if (periodGroups.length > 0) {
    const salaryGroups = periodGroups.filter((g) =>
      g.items.some((it) => it.category === 'wage_regular'),
    );
    const candidates = salaryGroups.length > 0 ? salaryGroups : periodGroups;
    let best = candidates[0]!;
    for (let i = 1; i < candidates.length; i++) {
      const curr = candidates[i]!;
      const cmp =
        curr.sortD.localeCompare(best.sortD) ||
        curr.docIdx - best.docIdx ||
        curr.pageNum - best.pageNum;
      if (cmp > 0) {
        best = curr;
      }
    }

    const { sortD: latestD, doc: latestDoc, items: grpItems } = best;
    const meta = (latestDoc.parse_metadata_json ?? {}) as Record<string, unknown>;

    const salaryItems = grpItems.filter(
      (it) =>
        it.category === 'wage_regular' &&
        String(it.label || '')
          .toLowerCase()
          .includes('salary'),
    );
    let regSalary =
      salaryItems.length > 0
        ? salaryItems.reduce((acc, it) => acc + Number(it.amount_cents || 0), 0)
        : sumCategories(grpItems, 'wage_regular');
    if (regSalary === 0 && meta.regular_salary_cents) {
      regSalary = Number(meta.regular_salary_cents);
    }

    const fedWh = sumCategories(grpItems, 'withholding_fed');
    const caWh = sumCategories(grpItems, 'withholding_ca');

    let stmtIso: string | null = null;
    for (const it of grpItems) {
      const d = parseDateIso(it.statement_date);
      if (d !== null && (stmtIso === null || d > stmtIso)) {
        stmtIso = d;
      }
    }

    let pEndIso: string | null = null;
    for (const it of grpItems) {
      const d = parseDateIso(it.pay_period_end);
      if (d !== null && (pEndIso === null || d > pEndIso)) {
        pEndIso = d;
      }
    }
    if (pEndIso === null) {
      pEndIso = latestD;
    }

    return {
      found: true,
      institution: String(latestDoc.institution || 'Primary Employer'),
      pay_periods_per_year: 24,
      latest_pay_period_end: pEndIso,
      latest_statement_date: stmtIso,
      document_id: String(latestDoc.id),
      regular_salary_cents: regSalary,
      annual_salary_cents: regSalary * 24,
      withholding_fed_cents: fedWh,
      withholding_fed_extra_cents: sumCategories(grpItems, 'withholding_fed_extra'),
      withholding_ca_cents: caWh,
      pretax_401k_cents: sumCategories(grpItems, 'pretax_401k'),
      pretax_sec125_cents: sumCategories(grpItems, 'pretax_sec125'),
      pretax_hsa_cents: sumCategories(grpItems, 'pretax_hsa'),
      pretax_commuter_cents: sumCategories(grpItems, 'pretax_commuter'),
      withholding_elections:
        (meta.withholding_elections as Record<string, unknown> | null | undefined) ?? null,
    };
  }

  // Metadata-only fallback when period line items aren't stored
  let bestPair = userDocs[0]!;
  for (let i = 1; i < userDocs.length; i++) {
    const curr = userDocs[i]!;
    const cmp =
      Number(curr[1].tax_year || 0) - Number(bestPair[1].tax_year || 0) || curr[0] - bestPair[0];
    if (cmp > 0) {
      bestPair = curr;
    }
  }
  const latestDoc = bestPair[1];
  const meta = (latestDoc.parse_metadata_json ?? {}) as Record<string, unknown>;
  const regSalary = Number(meta.regular_salary_cents || 0);
  return {
    ...empty,
    found: true,
    institution: String(latestDoc.institution || 'Primary Employer'),
    document_id: String(latestDoc.id),
    regular_salary_cents: regSalary,
    annual_salary_cents: regSalary * 24,
    withholding_fed_cents: Number(meta.regular_fed_withholding_cents || 0),
    withholding_ca_cents: Number(meta.regular_ca_withholding_cents || 0),
    withholding_elections:
      (meta.withholding_elections as Record<string, unknown> | null | undefined) ?? null,
  };
}

function extractSpouseBaseline(
  spouseDocs: ReadonlyArray<[number, DocumentRecord]>,
  itemsByDoc: Map<string, LineItemRecord[]>,
): EarnerBaseline {
  const empty: EarnerBaseline = {
    found: false,
    institution: 'Cal Employee Connect',
    pay_periods_per_year: 12,
    latest_pay_period_end: null,
    latest_statement_date: null,
    pay_period_label: null,
    agency_unit: null,
    document_id: null,
    regular_salary_cents: 0,
    annual_salary_cents: 0,
    withholding_fed_cents: 0,
    withholding_fed_extra_cents: 0,
    withholding_ca_cents: 0,
    pretax_401k_cents: 0,
    pretax_commuter_cents: 0,
    pretax_sec125_cents: 0,
    pretax_hsa_cents: 0,
    withholding_casdi_cents: 0,
    casdi_covered: false,
    withholding_elections: null,
  };
  if (spouseDocs.length === 0) {
    return empty;
  }

  interface RankedDoc {
    primaryD: string;
    stmtD: string;
    docIdx: number;
    doc: DocumentRecord;
    items: LineItemRecord[];
  }

  const ranked: RankedDoc[] = [];
  for (const [docIdx, doc] of spouseDocs) {
    const docId = String(doc.id);
    const meta = (doc.parse_metadata_json ?? {}) as Record<string, unknown>;
    const docItems = (itemsByDoc.get(docId) ?? []).filter(
      (it) => !isExcludedItem(it) && String(it.amount_scope || 'period') === 'period',
    );
    let maxPEnd: string | null = null;
    let maxStmt: string | null = null;
    for (const it of docItems) {
      const pe = parseDateIso(it.pay_period_end);
      if (pe !== null && (maxPEnd === null || pe > maxPEnd)) maxPEnd = pe;
      const sd = parseDateIso(it.statement_date);
      if (sd !== null && (maxStmt === null || sd > maxStmt)) maxStmt = sd;
    }
    const pEnd = maxPEnd ?? parseCecPeriodEnd(meta.pay_period_label);
    const stmtD = maxStmt ?? MIN_DATE_ISO;
    const primaryD = pEnd ?? stmtD ?? `${Number(doc.tax_year || 1900)}-01-01`;
    ranked.push({ primaryD, stmtD, docIdx, doc, items: docItems });
  }

  let best = ranked[0]!;
  for (let i = 1; i < ranked.length; i++) {
    const curr = ranked[i]!;
    const cmp =
      curr.primaryD.localeCompare(best.primaryD) ||
      curr.stmtD.localeCompare(best.stmtD) ||
      curr.docIdx - best.docIdx;
    if (cmp > 0) {
      best = curr;
    }
  }

  const { primaryD, stmtD, doc: latestDoc, items: docItems } = best;
  const meta = (latestDoc.parse_metadata_json ?? {}) as Record<string, unknown>;

  const baseEarningItems = docItems.filter((it) => {
    if (it.category !== 'wage_regular') return false;
    const upper = String(it.label || '').toUpperCase();
    return upper.includes('REGULAR') || upper.includes('FLEX CASH') || upper.includes('COBEN CASH');
  });
  let regSalary =
    baseEarningItems.length > 0
      ? baseEarningItems.reduce((acc, it) => acc + Number(it.amount_cents || 0), 0)
      : sumCategories(docItems, 'wage_regular');
  if (regSalary === 0 && meta.gross_cents) {
    regSalary = Number(meta.gross_cents);
  }

  const casdiWh = sumCategories(docItems, 'withholding_casdi');
  const casdiCovered = casdiWh > 0 || Boolean(meta.casdi_present ?? false);

  return {
    found: true,
    institution: String(latestDoc.institution || 'Cal Employee Connect'),
    pay_periods_per_year: 12,
    latest_pay_period_end: primaryD !== MIN_DATE_ISO ? primaryD : null,
    latest_statement_date: stmtD !== MIN_DATE_ISO ? stmtD : null,
    pay_period_label: (meta.pay_period_label as string | null | undefined) ?? null,
    agency_unit: (meta.agency_unit as string | null | undefined) ?? null,
    document_id: String(latestDoc.id),
    regular_salary_cents: regSalary,
    annual_salary_cents: regSalary * 12,
    withholding_fed_cents: sumCategories(docItems, 'withholding_fed'),
    withholding_fed_extra_cents: sumCategories(docItems, 'withholding_fed_extra'),
    withholding_ca_cents: sumCategories(docItems, 'withholding_ca'),
    pretax_401k_cents: sumCategories(docItems, 'pretax_401k'),
    pretax_commuter_cents: sumCategories(docItems, 'pretax_commuter'),
    pretax_sec125_cents: sumCategories(docItems, 'pretax_sec125'),
    pretax_hsa_cents: sumCategories(docItems, 'pretax_hsa'),
    withholding_casdi_cents: casdiWh,
    casdi_covered: casdiCovered,
    withholding_elections:
      (meta.withholding_elections as Record<string, unknown> | null | undefined) ?? null,
  };
}

/**
 * Extract per-paycheck empirical baselines from latest active primary and spouse payslips.
 */
export function extractEmpiricalBaselines(
  documents: DocumentRecord[],
  lineItems: LineItemRecord[],
): { user: EarnerBaseline; spouse: EarnerBaseline } {
  const activePayslips = documents.filter(
    (d) => (d.status ?? 'active') === 'active' && d.doc_category === 'payslip',
  );
  const itemsByDoc = new Map<string, LineItemRecord[]>();
  for (const item of lineItems) {
    const docId = String(item.document_id ?? '');
    const list = itemsByDoc.get(docId);
    if (list) {
      list.push(item);
    } else {
      itemsByDoc.set(docId, [item]);
    }
  }

  const userDocs: Array<[number, DocumentRecord]> = [];
  const spouseDocs: Array<[number, DocumentRecord]> = [];
  for (let idx = 0; idx < activePayslips.length; idx++) {
    const doc = activePayslips[idx]!;
    const owner = String(doc.doc_owner || '').toLowerCase();
    const inst = String(doc.institution || '').toLowerCase();
    if (owner === 'spouse' || inst.includes('cal employee')) {
      spouseDocs.push([idx, doc]);
    } else if (owner === 'user' || inst.includes('workday')) {
      userDocs.push([idx, doc]);
    }
  }

  return {
    user: extractUserBaseline(userDocs, itemsByDoc),
    spouse: extractSpouseBaseline(spouseDocs, itemsByDoc),
  };
}

function scaleBaselineWithholding(
  baselinePerCheckCents: number,
  paychecksPerYear: number,
  projectedAnnualSalaryCents: number,
  baselineAnnualSalaryCents: number,
): number {
  const baseAnnual = new Decimal(baselinePerCheckCents).times(new Decimal(paychecksPerYear));
  if (baselineAnnualSalaryCents > 0) {
    const ratio = new Decimal(projectedAnnualSalaryCents).div(
      new Decimal(baselineAnnualSalaryCents),
    );
    return roundCents(baseAnnual.times(ratio));
  }
  return roundCents(baseAnnual);
}

interface RsuWithholdingSummary {
  total_gross_cents: number;
  user_gross_cents: number;
  spouse_gross_cents: number;
  ca_sourced_cents: number;
  ny_sourced_cents: number;
  fed_wh_cents: number;
  ca_wh_cents: number;
  ny_wh_cents: number;
}

function computeRsuWithholdingAndIncome(
  rsuProjection: RsuYearProjection | Record<string, unknown>,
  fedSuppRate: DecimalValue,
  caSuppRate: DecimalValue,
  nySuppRate: DecimalValue,
): RsuWithholdingSummary {
  const proj = rsuProjection as Record<string, unknown>;
  const vestEvents = proj.vest_events;
  if (Array.isArray(vestEvents) && vestEvents.length > 0) {
    let totalGross = 0;
    let userGross = 0;
    let spouseGross = 0;
    let caSourced = 0;
    let nySourced = 0;
    let fedWh = 0;
    let caWh = 0;
    let nyWh = 0;

    for (const rawEv of vestEvents) {
      const ev = rawEv as Record<string, unknown>;
      const gross = Number(ev.gross_cents || 0);
      const evCa = Number(ev.ca_sourced_cents || 0);
      const evNy = Number(ev.ny_sourced_cents || 0);
      totalGross += gross;
      caSourced += evCa;
      nySourced += evNy;
      if (String(ev.owner || 'user').toLowerCase() === 'spouse') {
        spouseGross += gross;
      } else {
        userGross += gross;
      }
      if (
        String(ev.status || 'projected').toLowerCase() === 'vested' &&
        ev.actual_total_taxes_cents !== null &&
        ev.actual_total_taxes_cents !== undefined
      ) {
        const actualTax = Number(ev.actual_total_taxes_cents);
        const estF = new Decimal(gross).times(fedSuppRate);
        const estC = new Decimal(evCa).times(caSuppRate);
        const estN = new Decimal(evNy).times(nySuppRate);
        const estSum = estF.plus(estC).plus(estN);
        if (estSum.gt(ZERO)) {
          const fPart = roundCents(new Decimal(actualTax).times(estF).div(estSum));
          const cPart = roundCents(new Decimal(actualTax).times(estC).div(estSum));
          const nPart = actualTax - fPart - cPart;
          fedWh += fPart;
          caWh += cPart;
          nyWh += nPart;
        }
      } else {
        fedWh += roundCents(new Decimal(gross).times(fedSuppRate));
        caWh += roundCents(new Decimal(evCa).times(caSuppRate));
        nyWh += roundCents(new Decimal(evNy).times(nySuppRate));
      }
    }

    return {
      total_gross_cents: totalGross,
      user_gross_cents: userGross,
      spouse_gross_cents: spouseGross,
      ca_sourced_cents: caSourced,
      ny_sourced_cents: nySourced,
      fed_wh_cents: fedWh,
      ca_wh_cents: caWh,
      ny_wh_cents: nyWh,
    };
  }

  const totalGross = Number(proj.total_gross_cents || proj.projected_gross_cents || 0);
  const projGross = Number(
    proj.projected_gross_cents !== undefined && proj.projected_gross_cents !== null
      ? proj.projected_gross_cents
      : totalGross,
  );
  const userGross = Number(proj.user_gross_cents || totalGross);
  const spouseGross = Number(proj.spouse_gross_cents || 0);
  const nySourced = Number(proj.ny_sourced_cents || 0);
  const caSourced = Number(
    proj.ca_sourced_cents !== undefined && proj.ca_sourced_cents !== null
      ? proj.ca_sourced_cents
      : Math.max(0, totalGross - nySourced),
  );
  return {
    total_gross_cents: totalGross,
    user_gross_cents: userGross,
    spouse_gross_cents: spouseGross,
    ca_sourced_cents: caSourced,
    ny_sourced_cents: nySourced,
    fed_wh_cents: roundCents(new Decimal(projGross).times(fedSuppRate)),
    ca_wh_cents: roundCents(new Decimal(caSourced).times(caSuppRate)),
    ny_wh_cents: roundCents(new Decimal(nySourced).times(nySuppRate)),
  };
}

function splitGapAcrossEarners(
  gapCents: number,
  userShare: DecimalValue,
  userPaychecks: number,
  spousePaychecks: number,
): [number, number, number, number] {
  if (gapCents <= 0) {
    return [0, 0, 0, 0];
  }
  if (userPaychecks <= 0 && spousePaychecks <= 0) {
    return [gapCents, 0, 0, 0];
  }
  if (userPaychecks <= 0) {
    return [0, gapCents, 0, roundCents(new Decimal(gapCents).div(new Decimal(spousePaychecks)))];
  }
  if (spousePaychecks <= 0) {
    return [gapCents, 0, roundCents(new Decimal(gapCents).div(new Decimal(userPaychecks))), 0];
  }

  const userAnnual = roundCents(new Decimal(gapCents).times(userShare));
  const spouseAnnual = gapCents - userAnnual;
  const userPerCheck = roundCents(new Decimal(userAnnual).div(new Decimal(userPaychecks)));
  const spousePerCheck = roundCents(new Decimal(spouseAnnual).div(new Decimal(spousePaychecks)));
  return [userAnnual, spouseAnnual, userPerCheck, spousePerCheck];
}

function buildJurisdictionRecommendation(opts: {
  jurisdiction: string;
  targetCents: number;
  ruleUsed: string;
  baselineWithheldCents: number;
  configuredExtraWithheldCents: number;
  userShare: DecimalValue;
  userPaychecks: number;
  spousePaychecks: number;
}): WithholdingRecommendation {
  const {
    jurisdiction,
    targetCents,
    ruleUsed,
    baselineWithheldCents,
    configuredExtraWithheldCents,
    userShare,
    userPaychecks,
    spousePaychecks,
  } = opts;

  const projectedWithheld = baselineWithheldCents + configuredExtraWithheldCents;
  const totalGap = Math.max(0, targetCents - baselineWithheldCents);
  const remainingGap = Math.max(0, targetCents - projectedWithheld);
  const overwithheld = Math.max(0, projectedWithheld - targetCents);

  const [uAnn, sAnn, uChk, sChk] = splitGapAcrossEarners(
    totalGap,
    userShare,
    userPaychecks,
    spousePaychecks,
  );
  const [uAddAnn, sAddAnn, uAddChk, sAddChk] = splitGapAcrossEarners(
    remainingGap,
    userShare,
    userPaychecks,
    spousePaychecks,
  );

  const out: WithholdingRecommendation = {
    target_cents: targetCents,
    rule_used: ruleUsed,
    baseline_withheld_cents: baselineWithheldCents,
    configured_extra_withheld_cents: configuredExtraWithheldCents,
    projected_withheld_cents: projectedWithheld,
    gap_cents: totalGap,
    remaining_gap_cents: remainingGap,
    overwithheld_cents: overwithheld,
    user_annual_extra_cents: uAnn,
    spouse_annual_extra_cents: sAnn,
    user_additional_annual_cents: uAddAnn,
    spouse_additional_annual_cents: sAddAnn,
    user_additional_per_check_cents: uAddChk,
    spouse_additional_per_check_cents: sAddChk,
  };

  if (jurisdiction === 'federal') {
    out.user_w4_step4c_per_check_cents = uChk;
    out.spouse_w4_step4c_per_check_cents = sChk;
  } else if (jurisdiction === 'california') {
    out.user_de4_extra_per_check_cents = uChk;
    out.spouse_de4_extra_per_check_cents = sChk;
  } else {
    out.recommendation =
      remainingGap > 0
        ? `Cover $${formatDollars(remainingGap)} NY projected shortfall via Form IT-2105 quarterly estimated payments.`
        : 'NY non-resident tax is covered by projected NY RSU withholding.';
  }
  return out;
}

/**
 * Build empirical next-year tax projection, Safe Harbor vs $0 Balance gaps, and W-4 / DE-4 splits.
 */
export function planNextYearWithholding(
  baselines: { user: EarnerBaseline; spouse: EarnerBaseline },
  rsuProjection: RsuYearProjection | Record<string, unknown>,
  assumptions: Record<string, unknown>,
  rawTaxCfg: TaxConfig,
  priorYearReturn?: PriorYearReturnRecord | Partial<PriorYearReturnRecord> | null,
): Omit<
  WithholdingPlanResponse,
  'baselines' | 'rsu_projection' | 'state_summary' | 'household_settings'
> {
  const taxCfg = validateTaxConfig(rawTaxCfg);
  const userBase: Partial<EarnerBaseline> = baselines.user ?? {};
  const spouseBase: Partial<EarnerBaseline> = baselines.spouse ?? {};
  const rsuProjRec = rsuProjection as Record<string, unknown>;

  const targetYear = Number(
    assumptions.target_year || rsuProjRec.tax_year || taxCfg.tax_year || 2026,
  );
  const userPaychecks = Number(
    assumptions.user_paychecks_per_year ?? userBase.pay_periods_per_year ?? 24,
  );
  const spousePaychecks = Number(
    assumptions.spouse_paychecks_per_year ?? spouseBase.pay_periods_per_year ?? 12,
  );
  if (userPaychecks < 0 || spousePaychecks < 0) {
    throw new Error('Paychecks per year must be non-negative');
  }

  const baseUserSalPerCheck = Number(userBase.regular_salary_cents || 0);
  const baseUserAnnualSal = Number(
    userBase.annual_salary_cents || baseUserSalPerCheck * userPaychecks,
  );
  const userAnnualSal =
    assumptions.user_annual_salary_cents !== undefined &&
    assumptions.user_annual_salary_cents !== null
      ? Number(assumptions.user_annual_salary_cents)
      : baseUserAnnualSal;

  const baseSpouseSalPerCheck = Number(spouseBase.regular_salary_cents || 0);
  const baseSpouseAnnualSal = Number(
    spouseBase.annual_salary_cents || baseSpouseSalPerCheck * spousePaychecks,
  );
  const spouseAnnualSal =
    assumptions.spouse_annual_salary_cents !== undefined &&
    assumptions.spouse_annual_salary_cents !== null
      ? Number(assumptions.spouse_annual_salary_cents)
      : baseSpouseAnnualSal;

  const user401k =
    assumptions.user_annual_401k_cents !== undefined && assumptions.user_annual_401k_cents !== null
      ? Number(assumptions.user_annual_401k_cents)
      : Number(userBase.pretax_401k_cents || 0) * userPaychecks;
  const spouseRetirement =
    assumptions.spouse_annual_retirement_cents !== undefined &&
    assumptions.spouse_annual_retirement_cents !== null
      ? Number(assumptions.spouse_annual_retirement_cents)
      : Number(spouseBase.pretax_401k_cents || 0) * spousePaychecks;
  const userHsa =
    assumptions.user_annual_hsa_cents !== undefined && assumptions.user_annual_hsa_cents !== null
      ? Number(assumptions.user_annual_hsa_cents)
      : Number(userBase.pretax_hsa_cents || 0) * userPaychecks;
  const userSec125 =
    assumptions.user_annual_sec125_cents !== undefined &&
    assumptions.user_annual_sec125_cents !== null
      ? Number(assumptions.user_annual_sec125_cents)
      : Number(userBase.pretax_sec125_cents || 0) * userPaychecks;
  const spouseSec125 =
    assumptions.spouse_annual_sec125_cents !== undefined &&
    assumptions.spouse_annual_sec125_cents !== null
      ? Number(assumptions.spouse_annual_sec125_cents)
      : Number(spouseBase.pretax_sec125_cents || 0) * spousePaychecks;
  const spouseCommuter =
    assumptions.spouse_annual_commuter_cents !== undefined &&
    assumptions.spouse_annual_commuter_cents !== null
      ? Number(assumptions.spouse_annual_commuter_cents)
      : Number(spouseBase.pretax_commuter_cents || 0) * spousePaychecks;

  const rsuFedRate = parseRate(assumptions.rsu_fed_supp_rate ?? '0.22', 'rsu_fed_supp_rate');
  const rsuCaRate = parseRate(assumptions.rsu_ca_supp_rate ?? '0.1023', 'rsu_ca_supp_rate');
  const rsuNyRate = parseRate(assumptions.rsu_ny_supp_rate ?? '0.1170', 'rsu_ny_supp_rate');
  const rsuInfo = computeRsuWithholdingAndIncome(rsuProjection, rsuFedRate, rsuCaRate, rsuNyRate);

  // Empirical scaled baseline withholding (excluding Step 4(c) / DE-4 flat extras)
  const userScaledFed = scaleBaselineWithholding(
    Number(userBase.withholding_fed_cents || 0),
    userPaychecks,
    userAnnualSal,
    baseUserAnnualSal,
  );
  const spouseScaledFed = scaleBaselineWithholding(
    Number(spouseBase.withholding_fed_cents || 0),
    spousePaychecks,
    spouseAnnualSal,
    baseSpouseAnnualSal,
  );
  const userScaledCa = scaleBaselineWithholding(
    Number(userBase.withholding_ca_cents || 0),
    userPaychecks,
    userAnnualSal,
    baseUserAnnualSal,
  );
  const spouseScaledCa = scaleBaselineWithholding(
    Number(spouseBase.withholding_ca_cents || 0),
    spousePaychecks,
    spouseAnnualSal,
    baseSpouseAnnualSal,
  );

  const userExtraFedChk =
    assumptions.user_extra_fed_per_check_cents !== undefined &&
    assumptions.user_extra_fed_per_check_cents !== null
      ? Number(assumptions.user_extra_fed_per_check_cents)
      : Number(userBase.withholding_fed_extra_cents || 0);
  const spouseExtraFedChk =
    assumptions.spouse_extra_fed_per_check_cents !== undefined &&
    assumptions.spouse_extra_fed_per_check_cents !== null
      ? Number(assumptions.spouse_extra_fed_per_check_cents)
      : Number(spouseBase.withholding_fed_extra_cents || 0);
  const configuredExtraFed = userExtraFedChk * userPaychecks + spouseExtraFedChk * spousePaychecks;

  const userExtraCaChk = Number(assumptions.user_extra_ca_per_check_cents || 0);
  const spouseExtraCaChk = Number(assumptions.spouse_extra_ca_per_check_cents || 0);
  const configuredExtraCa = userExtraCaChk * userPaychecks + spouseExtraCaChk * spousePaychecks;

  const baselineFedWh = userScaledFed + spouseScaledFed + rsuInfo.fed_wh_cents;
  const totalFedWh = baselineFedWh + configuredExtraFed;
  const baselineCaWh = userScaledCa + spouseScaledCa + rsuInfo.ca_wh_cents;
  const totalCaWh = baselineCaWh + configuredExtraCa;
  const totalNyWh = rsuInfo.ny_wh_cents + Number(assumptions.expected_ny_withholding_cents || 0);

  // Taxable wages for Federal, FICA, CA, and NY
  const userFedWages = Math.max(
    0,
    userAnnualSal + rsuInfo.user_gross_cents - user401k - userSec125 - userHsa,
  );
  const spouseFedWages = Math.max(
    0,
    spouseAnnualSal + rsuInfo.spouse_gross_cents - spouseRetirement - spouseSec125 - spouseCommuter,
  );
  const userFicaWages = Math.max(
    0,
    userAnnualSal + rsuInfo.user_gross_cents - userSec125 - userHsa,
  );
  const spouseFicaWages = Math.max(
    0,
    spouseAnnualSal + rsuInfo.spouse_gross_cents - spouseSec125 - spouseCommuter,
  );

  const spouseCasdiCovered =
    assumptions.spouse_casdi_covered !== undefined && assumptions.spouse_casdi_covered !== null
      ? Boolean(assumptions.spouse_casdi_covered)
      : Boolean(spouseBase.casdi_covered ?? false);

  const fedCf = Number(
    assumptions.fed_cap_loss_carryforward_cents ||
      (priorYearReturn ? priorYearReturn.fed_cap_loss_carryforward_cents : 0) ||
      0,
  );
  const caCf = Number(
    assumptions.ca_cap_loss_carryforward_cents ||
      (priorYearReturn ? priorYearReturn.ca_cap_loss_carryforward_cents : 0) ||
      0,
  );

  const rawActiveStates = assumptions.active_states;
  let activeStatesArg: string[] | null = null;
  if (Array.isArray(rawActiveStates)) {
    activeStatesArg = [];
    for (const s of rawActiveStates) {
      const c = normalizeStateCode(s);
      if (c !== null) activeStatesArg.push(c);
    }
  }
  const residentStateArg = normalizeStateCode(assumptions.resident_state);
  const customCfgsArg =
    assumptions.custom_state_configs !== null &&
    typeof assumptions.custom_state_configs === 'object' &&
    !Array.isArray(assumptions.custom_state_configs)
      ? (assumptions.custom_state_configs as Record<string, Record<string, unknown>>)
      : null;

  const extraStateWh: Record<string, number> = {};
  const extraStateWhRaw = assumptions.expected_state_withholding_cents;
  if (
    extraStateWhRaw !== null &&
    typeof extraStateWhRaw === 'object' &&
    !Array.isArray(extraStateWhRaw)
  ) {
    for (const [k, v] of Object.entries(extraStateWhRaw as Record<string, unknown>)) {
      const kNorm = normalizeStateCode(k);
      if (kNorm !== null) {
        extraStateWh[kNorm] = Number(v || 0);
      }
    }
  }

  const annualTaxes = computeAnnualTaxes(
    {
      tax_year: targetYear,
      user_fed_wages_cents: userFedWages,
      spouse_fed_wages_cents: spouseFedWages,
      user_ca_wages_cents: userFedWages + userHsa,
      spouse_ca_wages_cents: spouseFedWages + spouseCommuter,
      ny_sourced_wages_cents:
        rsuInfo.ny_sourced_cents + Number(assumptions.extra_ny_sourced_wages_cents || 0),
      user_oasdi_wages_cents: userFicaWages,
      spouse_oasdi_wages_cents: spouseFicaWages,
      user_medicare_wages_cents: userFicaWages,
      spouse_medicare_wages_cents: spouseFicaWages,
      user_casdi_wages_cents: userFicaWages,
      spouse_casdi_wages_cents: spouseCasdiCovered ? spouseFicaWages : 0,
      ordinary_interest_cents: Number(assumptions.expected_interest_cents || 0),
      us_treasury_interest_cents: Number(assumptions.expected_us_treasury_interest_cents || 0),
      ordinary_dividends_cents: Number(assumptions.expected_ordinary_div_cents || 0),
      qualified_dividends_cents: Number(assumptions.expected_qualified_div_cents || 0),
      short_term_cap_gain_cents: Number(assumptions.expected_st_cap_gain_cents || 0),
      long_term_cap_gain_cents: Number(assumptions.expected_lt_cap_gain_cents || 0),
      fed_cap_loss_carryforward_cents: fedCf,
      ca_cap_loss_carryforward_cents: caCf,
      hsa_fed_exempt_contrib_cents: userHsa,
      ca_commuter_addback_cents: spouseCommuter,
      fed_withheld_cents: totalFedWh,
      ca_withheld_cents: totalCaWh,
      ny_withheld_cents: totalNyWh,
      active_states: activeStatesArg,
      resident_state: residentStateArg,
      custom_state_configs: customCfgsArg,
      state_withheld_cents: extraStateWh,
    },
    taxCfg,
  );

  const quarterlyPlan = computeQuarterlyPlan(annualTaxes, priorYearReturn ?? null, [], taxCfg, {
    asOfDate: `${targetYear}-01-01`,
  });

  let userShare: DecimalValue;
  if (assumptions.split_user_share_pct !== undefined && assumptions.split_user_share_pct !== null) {
    const rawPct = parseDecimal(assumptions.split_user_share_pct, 'split_user_share_pct');
    if (rawPct.lt(ZERO) || rawPct.gt(HUNDRED)) {
      throw new Error(`split_user_share_pct must be in [0, 100], got ${rawPct.toString()}`);
    }
    userShare = rawPct.div(HUNDRED);
  } else if (userAnnualSal > 0 && spouseAnnualSal === 0) {
    userShare = ONE;
  } else if (spouseAnnualSal > 0 && userAnnualSal === 0) {
    userShare = ZERO;
  } else {
    userShare = new Decimal('0.50');
  }

  const jurs = quarterlyPlan.jurisdictions;
  const fedJur = jurs.federal!;
  const safeHarbor: Record<string, WithholdingRecommendation> = {
    federal: buildJurisdictionRecommendation({
      jurisdiction: 'federal',
      targetCents: fedJur.safe_harbor.annual_target_cents,
      ruleUsed: fedJur.safe_harbor.rule_used,
      baselineWithheldCents: baselineFedWh,
      configuredExtraWithheldCents: configuredExtraFed,
      userShare,
      userPaychecks,
      spousePaychecks,
    }),
  };
  const zeroAprilBalance: Record<string, WithholdingRecommendation> = {
    federal: buildJurisdictionRecommendation({
      jurisdiction: 'federal',
      targetCents: fedJur.projected_actual.annual_target_cents,
      ruleUsed: '100pct_current',
      baselineWithheldCents: baselineFedWh,
      configuredExtraWithheldCents: configuredExtraFed,
      userShare,
      userPaychecks,
      spousePaychecks,
    }),
  };

  const projectedWh: WithholdingPlanResponse['projected_withholding'] = {
    rsu_rates: {
      fed: rsuFedRate.toString(),
      ca: rsuCaRate.toString(),
      ny: rsuNyRate.toString(),
    },
    federal: {
      user_scaled_paycheck_cents: userScaledFed,
      spouse_scaled_paycheck_cents: spouseScaledFed,
      rsu_supplemental_cents: rsuInfo.fed_wh_cents,
      baseline_cents: baselineFedWh,
      configured_extra_cents: configuredExtraFed,
      total_cents: totalFedWh,
    },
  };

  for (const st of quarterlyPlan.active_states ?? []) {
    const jurKey = legacyKeyForState(st);
    const jurPlan = jurs[jurKey];
    if (!jurPlan) continue;

    let stBaseWh: number;
    let stExtraWh: number;
    if (st === 'CA') {
      stBaseWh = baselineCaWh;
      stExtraWh = configuredExtraCa;
      projectedWh.california = {
        user_scaled_paycheck_cents: userScaledCa,
        spouse_scaled_paycheck_cents: spouseScaledCa,
        rsu_supplemental_cents: rsuInfo.ca_wh_cents,
        baseline_cents: baselineCaWh,
        configured_extra_cents: configuredExtraCa,
        total_cents: totalCaWh,
      };
    } else if (st === 'NY') {
      stBaseWh = totalNyWh;
      stExtraWh = 0;
      projectedWh.new_york = {
        rsu_supplemental_cents: rsuInfo.ny_wh_cents,
        total_cents: totalNyWh,
      };
    } else {
      stBaseWh = extraStateWh[st] ?? 0;
      stExtraWh = 0;
      projectedWh[st] = {
        total_cents: stBaseWh,
      };
    }

    safeHarbor[jurKey] = buildJurisdictionRecommendation({
      jurisdiction: jurKey,
      targetCents: jurPlan.safe_harbor.annual_target_cents,
      ruleUsed: jurPlan.safe_harbor.rule_used,
      baselineWithheldCents: stBaseWh,
      configuredExtraWithheldCents: stExtraWh,
      userShare,
      userPaychecks,
      spousePaychecks,
    });
    zeroAprilBalance[jurKey] = buildJurisdictionRecommendation({
      jurisdiction: jurKey,
      targetCents: jurPlan.projected_actual.annual_target_cents,
      ruleUsed: '100pct_current',
      baselineWithheldCents: stBaseWh,
      configuredExtraWithheldCents: stExtraWh,
      userShare,
      userPaychecks,
      spousePaychecks,
    });
  }

  return {
    target_year: targetYear,
    active_states: quarterlyPlan.active_states ?? [],
    prior_year_missing: Boolean(quarterlyPlan.prior_year_missing),
    ca_high_income_rule_applied: Boolean(quarterlyPlan.ca_high_income_rule_applied),
    split_user_share_pct: userShare
      .times(HUNDRED)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      .toFixed(2),
    paychecks_per_year: {
      user: userPaychecks,
      spouse: spousePaychecks,
    },
    projected_income: {
      user_annual_salary_cents: userAnnualSal,
      spouse_annual_salary_cents: spouseAnnualSal,
      rsu_total_gross_cents: rsuInfo.total_gross_cents,
      rsu_ca_sourced_cents: rsuInfo.ca_sourced_cents,
      rsu_ny_sourced_cents: rsuInfo.ny_sourced_cents,
      user_annual_401k_cents: user401k,
      spouse_annual_retirement_cents: spouseRetirement,
      user_annual_hsa_cents: userHsa,
      user_annual_sec125_cents: userSec125,
      spouse_annual_sec125_cents: spouseSec125,
      spouse_annual_commuter_cents: spouseCommuter,
    },
    projected_withholding: projectedWh,
    annual_taxes: annualTaxes,
    targets: {
      safe_harbor: safeHarbor,
      zero_april_balance: zeroAprilBalance,
    },
  };
}
