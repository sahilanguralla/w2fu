import type {
  AccountRecord,
  DocumentGroupMember,
  DocumentGroupsResponse,
  DocumentOwnerFilter,
  DocumentRecord,
  DocumentSeriesGroup,
  IgnoredMissingPeriodRecord,
  LineItemRecord,
  OwnerRole,
  PeriodCadence,
  SeriesPeriodSlot,
  SeriesTotals,
  SeriesYearCoverage,
} from '@w2fu/shared';

const CATEGORY_LABELS: Record<string, string> = {
  payslip: 'Payslips',
  w2: 'W-2',
  rsu_statement: 'RSU Statements',
  brokerage_statement: 'Brokerage Statements',
  bank_statement: 'Bank Statements',
  form_1099_consolidated: '1099 Consolidated',
  form_1099_int: '1099-INT',
  form_1099_div: '1099-DIV',
  form_1099_b: '1099-B',
  retirement_401k: '401(k) Statements',
  retirement_ira: 'IRA Statements',
  roth: 'Roth Statements',
  plan_529: '529 Statements',
  credit_card: 'Credit Card Statements',
  tax_return: 'Tax Returns',
  unreadable_scan: 'Unreadable Scans',
  unclassified: 'Unclassified',
};

const CATEGORY_PRIORITY: Record<string, number> = {
  payslip: 10,
  w2: 20,
  rsu_statement: 30,
  brokerage_statement: 40,
  bank_statement: 50,
  form_1099_consolidated: 60,
  form_1099_int: 61,
  form_1099_div: 62,
  form_1099_b: 63,
  retirement_401k: 70,
  retirement_ira: 71,
  roth: 72,
  plan_529: 73,
  credit_card: 80,
  tax_return: 90,
  unreadable_scan: 95,
  unclassified: 100,
};

const OWNER_SORT_ORDER: Record<string, number> = {
  user: 1,
  spouse: 2,
  joint: 3,
  unassigned: 4,
};

const MONTHLY_DOC_CATEGORIES = new Set(['brokerage_statement', 'bank_statement', 'credit_card']);
const QUARTERLY_DOC_CATEGORIES = new Set(['retirement_401k']);
const NON_TAXABLE_DOC_CATEGORIES = new Set([
  'retirement_401k',
  'retirement_ira',
  'roth',
  'plan_529',
  'credit_card',
]);
const NON_TAXABLE_WRAPPERS = new Set([
  'tax_deferred_401k_ira',
  'roth',
  '529',
  'credit_card',
  'real_estate',
  'loan_mortgage',
  'other_asset',
  'other_liability',
]);
const YEAR_END_1099_CATEGORIES = new Set([
  'form_1099_int',
  'form_1099_div',
  'form_1099_b',
  'form_1099_consolidated',
]);

const GROSS_INCOME_CATEGORIES = new Set([
  'wage_regular',
  'wage_imputed',
  'rsu_income',
  'w2_box1_wages',
  'bonus',
  'supplemental_wages',
]);

const FED_WITHHELD_CATEGORIES = new Set(['withholding_fed', 'withholding_fed_extra']);

const STATE_WITHHELD_CATEGORIES = new Set([
  'withholding_ca',
  'withholding_ny',
  'withholding_state',
]);

const PAYROLL_TAX_CATEGORIES = new Set([
  'withholding_oasdi',
  'withholding_medicare',
  'withholding_casdi',
]);

const INVESTMENT_INCOME_CATEGORIES = new Set([
  'interest_income',
  'interest_taxable',
  'interest_us_treasury',
  'dividend_ordinary',
  'cap_gain_short_term',
  'cap_gain_long_term',
  'cap_gain_distrib',
  'cap_gain_dist',
]);

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

export function buildDocumentSeriesKey(
  docCategory: string | null | undefined,
  docOwner: OwnerRole | null | undefined,
  institution: string | null | undefined,
): string {
  const normCat = (docCategory ?? '').trim().toLowerCase() || 'unclassified';
  const normOwner =
    docOwner === 'user' || docOwner === 'spouse' || docOwner === 'joint' ? docOwner : 'unassigned';
  const normInst = (institution ?? '').trim().toLowerCase().replace(/\s+/g, ' ') || 'unknown';
  return `${normCat}|${normOwner}|${normInst}`;
}

export function getDocumentCategoryLabel(docCategory: string | null | undefined): string {
  const key = (docCategory ?? '').trim().toLowerCase() || 'unclassified';
  if (CATEGORY_LABELS[key]) {
    return CATEGORY_LABELS[key];
  }
  return key
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function toIsoDate(val: unknown): string | null {
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  }
  if (typeof val === 'string' && val.length >= 10) {
    const head = val.slice(0, 10);
    if (!ISO_DATE_RE.test(head)) return null;
    const [y, m, d] = head.split('-').map(Number);
    if (y === undefined || m === undefined || d === undefined) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return head;
  }
  return null;
}

function parseAsOfDate(asOfDate?: Date | string): {
  year: number;
  month: number;
  day: number;
  iso: string;
} {
  if (asOfDate instanceof Date && !Number.isNaN(asOfDate.getTime())) {
    const iso = asOfDate.toISOString().slice(0, 10);
    return {
      year: asOfDate.getUTCFullYear(),
      month: asOfDate.getUTCMonth() + 1,
      day: asOfDate.getUTCDate(),
      iso,
    };
  }
  if (typeof asOfDate === 'string') {
    const iso = toIsoDate(asOfDate);
    if (iso) {
      const [y, m, d] = iso.split('-').map(Number);
      return { year: y!, month: m!, day: d!, iso };
    }
  }
  const now = new Date();
  const iso = now.toISOString().slice(0, 10);
  return {
    year: now.getUTCFullYear(),
    month: now.getUTCMonth() + 1,
    day: now.getUTCDate(),
    iso,
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return dt.toISOString().slice(0, 10);
}

function diffDaysIso(startIso: string, endIso: string): number {
  const [y1 = 0, m1 = 1, d1 = 1] = startIso.split('-').map(Number);
  const [y2 = 0, m2 = 1, d2 = 1] = endIso.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t2 - t1) / 86_400_000);
}

function formatMonthLabel(year: number, month: number): string {
  const short = MONTH_SHORT_NAMES[month - 1] ?? String(month).padStart(2, '0');
  return `${short} ${year}`;
}

function formatSemiMonthlyLabel(year: number, month: number, half: 1 | 2): string {
  const short = MONTH_SHORT_NAMES[month - 1] ?? String(month).padStart(2, '0');
  if (half === 1) {
    return `${short} 1–15, ${year}`;
  }
  return `${short} 16–${daysInMonth(year, month)}, ${year}`;
}

function formatIsoShortDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const short = MONTH_SHORT_NAMES[(m ?? 1) - 1] ?? String(m ?? 1).padStart(2, '0');
  return `${short} ${d}, ${y}`;
}

function parseMonthLabelMmYy(raw: unknown): { year: number; month: number; key: string } | null {
  const text = String(raw ?? '').trim();
  const slashIdx = text.indexOf('/');
  if (slashIdx === -1) return null;
  const p0 = text.slice(0, slashIdx).trim();
  const p1 = text.slice(slashIdx + 1).trim();
  if (!/^\d{1,2}$/.test(p0) || !/^\d{2,4}$/.test(p1)) return null;
  const month = Number.parseInt(p0, 10);
  if (month < 1 || month > 12) return null;
  const rawYr = Number.parseInt(p1, 10);
  const year = p1.length === 2 ? 2000 + rawYr : rawYr;
  if (year < 2000 || year > 2099) return null;
  return { year, month, key: `${year}-${String(month).padStart(2, '0')}` };
}

interface ExtractedDocPeriodInfo {
  paySpans: { start: string; end: string }[];
  monthKeys: string[];
  quarterKeys: string[];
  statementDates: string[];
  periodLabel: string | null;
  periodSortKey: string | null;
}

function extractDocPeriodInfo(
  doc: DocumentRecord,
  docItems: LineItemRecord[],
): ExtractedDocPeriodInfo {
  const meta = doc.parse_metadata_json ?? {};
  const spanMap = new Map<string, { start: string; end: string }>();
  const monthSet = new Set<string>();
  const quarterSet = new Set<string>();
  const stmtDateSet = new Set<string>();

  for (const item of docItems) {
    const pStart = toIsoDate(item.pay_period_start);
    const pEnd = toIsoDate(item.pay_period_end);
    if (pStart && pEnd) {
      spanMap.set(`${pStart}\0${pEnd}`, { start: pStart, end: pEnd });
      monthSet.add(pEnd.slice(0, 7));
    } else if (pEnd) {
      monthSet.add(pEnd.slice(0, 7));
      stmtDateSet.add(pEnd);
    }
    const sDate = toIsoDate(item.statement_date);
    if (sDate) {
      stmtDateSet.add(sDate);
      monthSet.add(sDate.slice(0, 7));
    }
  }

  const mmYy = parseMonthLabelMmYy(meta.pay_period_label);
  if (mmYy) {
    monthSet.add(mmYy.key);
  }

  const metaStmtMonth = typeof meta.statement_month === 'string' ? meta.statement_month.trim() : '';
  if (/^\d{4}-(?:0[1-9]|1[0-2])$/.test(metaStmtMonth)) {
    monthSet.add(metaStmtMonth);
  }

  const metaPeriodEnd =
    toIsoDate(meta.statement_period_end) ?? toIsoDate(meta.statement_date) ?? null;
  if (metaPeriodEnd) {
    stmtDateSet.add(metaPeriodEnd);
    monthSet.add(metaPeriodEnd.slice(0, 7));
  }

  const metaQuarter =
    typeof meta.quarter === 'number' && Number.isInteger(meta.quarter)
      ? meta.quarter
      : typeof meta.quarter === 'string' && /^[1-4]$/.test(meta.quarter.trim())
        ? Number.parseInt(meta.quarter.trim(), 10)
        : null;
  if (metaQuarter !== null && metaQuarter >= 1 && metaQuarter <= 4) {
    const yr =
      doc.tax_year ??
      (metaPeriodEnd ? Number.parseInt(metaPeriodEnd.slice(0, 4), 10) : null) ??
      (stmtDateSet.size > 0
        ? Number.parseInt(Array.from(stmtDateSet).sort().at(-1)!.slice(0, 4), 10)
        : null);
    if (yr !== null) {
      quarterSet.add(`${yr}-Q${metaQuarter}`);
    }
  } else if ((doc.doc_category ?? '').toLowerCase() === 'retirement_401k') {
    for (const mKey of monthSet) {
      const [yStr, mStr] = mKey.split('-');
      const q = Math.ceil(Number(mStr) / 3);
      if (q >= 1 && q <= 4) {
        quarterSet.add(`${yStr}-Q${q}`);
      }
    }
  }

  const paySpans = Array.from(spanMap.values()).sort((a, b) => a.end.localeCompare(b.end));
  const monthKeys = Array.from(monthSet).sort();
  const quarterKeys = Array.from(quarterSet).sort();
  const statementDates = Array.from(stmtDateSet).sort();

  let periodLabel: string | null = null;
  let periodSortKey: string | null = null;

  if (quarterKeys.length > 0 && (doc.doc_category ?? '').toLowerCase() === 'retirement_401k') {
    const latestQ = quarterKeys[quarterKeys.length - 1]!;
    const [yrStr, qPart] = latestQ.split('-');
    const qNum = Number(qPart?.replace('Q', '') || 1);
    periodLabel = `${qPart} ${yrStr}`;
    periodSortKey = `${yrStr}-${String(qNum * 3).padStart(2, '0')}-28`;
  } else if (paySpans.length > 0) {
    const latest = paySpans[paySpans.length - 1]!;
    periodLabel = `${formatIsoShortDate(latest.start)} – ${formatIsoShortDate(latest.end)}`;
    periodSortKey = latest.end;
  } else if (mmYy) {
    periodLabel = formatMonthLabel(mmYy.year, mmYy.month);
    periodSortKey = `${mmYy.key}-28`;
  } else if (monthKeys.length > 0) {
    const latestM = monthKeys[monthKeys.length - 1]!;
    const [yStr, mStr] = latestM.split('-');
    periodLabel = formatMonthLabel(Number(yStr), Number(mStr));
    periodSortKey = statementDates[statementDates.length - 1] ?? `${latestM}-28`;
  } else if (statementDates.length > 0) {
    const latestS = statementDates[statementDates.length - 1]!;
    periodLabel = formatIsoShortDate(latestS);
    periodSortKey = latestS;
  } else if (doc.tax_year !== null && doc.tax_year !== undefined) {
    periodLabel = String(doc.tax_year);
    periodSortKey = `${doc.tax_year}-01-01`;
  }

  return {
    paySpans,
    monthKeys,
    quarterKeys,
    statementDates,
    periodLabel,
    periodSortKey,
  };
}

function isSemiMonthlySpan(span: { start: string; end: string }): boolean {
  const startDay = Number(span.start.slice(8, 10));
  const endDay = Number(span.end.slice(8, 10));
  const endMonth = Number(span.end.slice(5, 7));
  const endYear = Number(span.end.slice(0, 4));
  const lastDay = daysInMonth(endYear, endMonth);
  const firstHalf = startDay === 1 && endDay === 15;
  const secondHalf = startDay === 16 && endDay >= lastDay - 1;
  return firstHalf || secondHalf;
}

function spanToSemiMonthlyKey(span: { start: string; end: string }): string {
  const ym = span.end.slice(0, 7);
  const endDay = Number(span.end.slice(8, 10));
  return `${ym}-${endDay <= 15 ? 'H1' : 'H2'}`;
}

function inferCadenceForYear(
  docCategory: string,
  activeDocs: DocumentRecord[],
  periodInfoByDoc: Map<string, ExtractedDocPeriodInfo>,
): PeriodCadence {
  if (MONTHLY_DOC_CATEGORIES.has(docCategory)) {
    return 'monthly';
  }
  if (QUARTERLY_DOC_CATEGORIES.has(docCategory)) {
    return 'quarterly';
  }
  if (docCategory !== 'payslip') {
    return 'none';
  }

  let hasSemiMonthlyMeta = false;
  let hasSemiMonthlySpan = false;
  let hasBiweeklySpan = false;

  for (const doc of activeDocs) {
    const meta = doc.parse_metadata_json ?? {};
    const freq = String(meta.pay_frequency ?? '')
      .trim()
      .toLowerCase();
    if (freq === 'semi_monthly' || freq === 'semimonthly') {
      hasSemiMonthlyMeta = true;
    }
    if (freq === 'biweekly' || freq === 'bi_weekly') {
      hasBiweeklySpan = true;
    }
    const info = periodInfoByDoc.get(doc.id);
    if (!info) continue;
    for (const span of info.paySpans) {
      if (isSemiMonthlySpan(span)) {
        hasSemiMonthlySpan = true;
      } else {
        const diff = diffDaysIso(span.start, span.end);
        if (diff >= 12 && diff <= 14) {
          hasBiweeklySpan = true;
        }
      }
    }
  }

  if (hasSemiMonthlyMeta || hasSemiMonthlySpan) {
    return 'semi_monthly';
  }
  if (hasBiweeklySpan) {
    return 'biweekly';
  }
  return 'monthly';
}

function extractDocPeriodKeysForCadence(
  cadence: PeriodCadence,
  info: ExtractedDocPeriodInfo,
): string[] {
  if (cadence === 'semi_monthly') {
    const keys = new Set<string>();
    for (const span of info.paySpans) {
      keys.add(spanToSemiMonthlyKey(span));
    }
    if (keys.size === 0) {
      for (const dt of info.statementDates) {
        const day = Number(dt.slice(8, 10));
        keys.add(`${dt.slice(0, 7)}-${day <= 15 ? 'H1' : 'H2'}`);
      }
    }
    return Array.from(keys).sort();
  }
  if (cadence === 'biweekly') {
    const keys = new Set<string>();
    for (const span of info.paySpans) {
      keys.add(span.end);
    }
    return Array.from(keys).sort();
  }
  if (cadence === 'monthly') {
    return [...info.monthKeys];
  }
  if (cadence === 'quarterly') {
    return [...info.quarterKeys];
  }
  return [];
}

function buildExpectedSlotsForYear(opts: {
  seriesKey: string;
  taxYear: number;
  cadence: PeriodCadence;
  docCategory: string;
  activeDocs: DocumentRecord[];
  itemsByDoc: Map<string, LineItemRecord[]>;
  periodInfoByDoc: Map<string, ExtractedDocPeriodInfo>;
  ignoredMap: Map<string, IgnoredMissingPeriodRecord>;
  asOf: { year: number; month: number; day: number; iso: string };
}): { slots: SeriesPeriodSlot[]; docPeriodKeys: Map<string, string[]> } {
  const {
    seriesKey,
    taxYear,
    cadence,
    docCategory,
    activeDocs,
    itemsByDoc,
    periodInfoByDoc,
    ignoredMap,
    asOf,
  } = opts;
  const docPeriodKeys = new Map<string, string[]>();

  if (cadence === 'none') {
    return { slots: [], docPeriodKeys };
  }

  const docsByPeriodKey = new Map<string, string[]>();
  for (const doc of activeDocs) {
    const info = periodInfoByDoc.get(doc.id);
    if (!info) continue;
    const keys = extractDocPeriodKeysForCadence(cadence, info);
    docPeriodKeys.set(doc.id, keys);
    for (const k of keys) {
      const list = docsByPeriodKey.get(k);
      if (list) {
        list.push(doc.id);
      } else {
        docsByPeriodKey.set(k, [doc.id]);
      }
    }
  }

  const expectedEntries: { key: string; label: string }[] = [];

  if (cadence === 'monthly') {
    // Prior-year December check for non-YTD monthly payslips (Cal Employee Connect)
    if (docCategory === 'payslip') {
      let janTotalGross = 0;
      let janMaxYtd = 0;
      let isNonYtd = false;
      for (const doc of activeDocs) {
        const meta = doc.parse_metadata_json ?? {};
        if (meta.ytd_taxes_available === false) {
          isNonYtd = true;
        }
        const lbl = String(meta.pay_period_label ?? '').trim();
        const keys = docPeriodKeys.get(doc.id) ?? [];
        const isJan = lbl.startsWith('01/') || keys.includes(`${taxYear}-01`);
        if (isJan) {
          const metaGross = Number(meta.gross_cents || 0);
          const docItems = itemsByDoc.get(doc.id) ?? [];
          const fallbackGross = docItems
            .filter(
              (it) =>
                String(it.amount_scope || 'period') === 'period' && it.category === 'wage_regular',
            )
            .reduce((acc, it) => acc + Number(it.amount_cents || 0), 0);
          janTotalGross += metaGross > 0 ? metaGross : fallbackGross;
          const ytdGross = Number(meta.ytd_gross_cents || 0);
          if (ytdGross > janMaxYtd) {
            janMaxYtd = ytdGross;
          }
        }
      }
      const priorDecKey = `${taxYear - 1}-12`;
      if (
        (isNonYtd || janMaxYtd > 0) &&
        janMaxYtd > janTotalGross &&
        !docsByPeriodKey.has(priorDecKey)
      ) {
        expectedEntries.push({
          key: priorDecKey,
          label: formatMonthLabel(taxYear - 1, 12),
        });
      } else if (docsByPeriodKey.has(priorDecKey)) {
        expectedEntries.push({
          key: priorDecKey,
          label: formatMonthLabel(taxYear - 1, 12),
        });
      }
    }

    const observedMonths = Array.from(docsByPeriodKey.keys())
      .filter((k) => k.startsWith(`${taxYear}-`))
      .map((k) => Number.parseInt(k.slice(5, 7), 10))
      .filter((m) => Number.isInteger(m) && m >= 1 && m <= 12);
    const maxObservedMonth = observedMonths.length > 0 ? Math.max(...observedMonths) : 0;

    let endMonth = 0;
    if (taxYear < asOf.year) {
      endMonth = 12;
    } else if (taxYear === asOf.year) {
      const completedMonth = asOf.month - 1;
      endMonth = Math.max(completedMonth, maxObservedMonth);
    } else {
      endMonth = maxObservedMonth;
    }

    for (let m = 1; m <= endMonth; m += 1) {
      const key = `${taxYear}-${String(m).padStart(2, '0')}`;
      expectedEntries.push({ key, label: formatMonthLabel(taxYear, m) });
    }
  } else if (cadence === 'semi_monthly') {
    const semiIndex = (m: number, h: 1 | 2) => (m - 1) * 2 + (h === 1 ? 1 : 2);
    const observedIndices = Array.from(docsByPeriodKey.keys())
      .filter((k) => k.startsWith(`${taxYear}-`) && /-H[12]$/.test(k))
      .map((k) => {
        const m = Number.parseInt(k.slice(5, 7), 10);
        const h = k.endsWith('H1') ? 1 : 2;
        return semiIndex(m, h);
      });
    const maxObservedIdx = observedIndices.length > 0 ? Math.max(...observedIndices) : 0;

    let endIdx = 0;
    if (taxYear < asOf.year) {
      endIdx = 24;
    } else if (taxYear === asOf.year) {
      const completedIdx =
        asOf.day >= 16
          ? semiIndex(asOf.month, 1)
          : asOf.month > 1
            ? semiIndex(asOf.month - 1, 2)
            : 0;
      endIdx = Math.max(completedIdx, maxObservedIdx);
    } else {
      endIdx = maxObservedIdx;
    }

    for (let idx = 1; idx <= endIdx; idx += 1) {
      const m = Math.ceil(idx / 2);
      const half: 1 | 2 = idx % 2 === 1 ? 1 : 2;
      const key = `${taxYear}-${String(m).padStart(2, '0')}-H${half}`;
      expectedEntries.push({ key, label: formatSemiMonthlyLabel(taxYear, m, half) });
    }
  } else if (cadence === 'biweekly') {
    const observedEnds = Array.from(docsByPeriodKey.keys())
      .filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k) && k.startsWith(`${taxYear}-`))
      .sort();
    if (observedEnds.length > 0) {
      const earliest = observedEnds[0]!;
      const latestObserved = observedEnds[observedEnds.length - 1]!;
      const yearEndIso = `${taxYear}-12-31`;
      let endBoundIso = latestObserved;
      if (taxYear < asOf.year) {
        endBoundIso = yearEndIso;
      } else if (taxYear === asOf.year) {
        const yesterdayIso = addDaysIso(asOf.iso, -1);
        endBoundIso = latestObserved > yesterdayIso ? latestObserved : yesterdayIso;
      }

      // Walk backward to Jan 1 of taxYear on 14-day cadence, then forward to endBoundIso
      let anchor = earliest;
      const yearStartIso = `${taxYear}-01-01`;
      while (addDaysIso(anchor, -14) >= yearStartIso) {
        anchor = addDaysIso(anchor, -14);
      }

      const generated = new Set<string>();
      let cursor = anchor;
      while (cursor <= endBoundIso) {
        generated.add(cursor);
        cursor = addDaysIso(cursor, 14);
      }
      for (const obs of observedEnds) {
        generated.add(obs);
      }
      for (const k of Array.from(generated).sort()) {
        expectedEntries.push({ key: k, label: formatIsoShortDate(k) });
      }
    }
  } else if (cadence === 'quarterly') {
    const observedQuarters = Array.from(docsByPeriodKey.keys())
      .filter((k) => k.startsWith(`${taxYear}-Q`))
      .map((k) => Number.parseInt(k.slice(6), 10))
      .filter((q) => Number.isInteger(q) && q >= 1 && q <= 4);
    const maxObservedQ = observedQuarters.length > 0 ? Math.max(...observedQuarters) : 0;

    let endQ = 0;
    if (taxYear < asOf.year) {
      endQ = 4;
    } else if (taxYear === asOf.year) {
      const completedQ = Math.floor((asOf.month - 1) / 3);
      endQ = Math.max(completedQ, maxObservedQ);
    } else {
      endQ = maxObservedQ;
    }

    for (let q = 1; q <= endQ; q += 1) {
      const key = `${taxYear}-Q${q}`;
      expectedEntries.push({ key, label: `Q${q} ${taxYear}` });
    }
  }

  const slots: SeriesPeriodSlot[] = expectedEntries.map(({ key, label }) => {
    const matchingDocs = docsByPeriodKey.get(key) ?? [];
    if (matchingDocs.length > 0) {
      return {
        period_key: key,
        label,
        status: 'present',
        document_ids: matchingDocs,
        ignore_reason: null,
      };
    }
    const ignored = ignoredMap.get(`${seriesKey}\0${taxYear}\0${key}`) ?? null;
    if (ignored) {
      return {
        period_key: key,
        label,
        status: 'ignored',
        document_ids: [],
        ignore_reason: ignored.reason,
      };
    }
    return {
      period_key: key,
      label,
      status: 'missing',
      document_ids: [],
      ignore_reason: null,
    };
  });

  return { slots, docPeriodKeys };
}

function emptySeriesTotals(): SeriesTotals {
  return {
    gross_income_cents: 0,
    federal_withheld_cents: 0,
    state_withheld_cents: 0,
    payroll_tax_withheld_cents: 0,
    investment_income_cents: 0,
    latest_balance_cents: null,
    period_activity_cents: null,
    period_activity_label: null,
    superseded_by: null,
    is_non_taxable_wrapper: false,
    active_line_items_count: 0,
    superseded_line_items_count: 0,
  };
}

function isNonTaxableSeries(
  docCategory: string,
  activeDocs: DocumentRecord[],
  itemsByDoc: Map<string, LineItemRecord[]>,
  accountsById: Map<number, AccountRecord>,
): boolean {
  if (NON_TAXABLE_DOC_CATEGORIES.has(docCategory)) {
    return true;
  }
  if (activeDocs.length === 0) {
    return false;
  }
  let sawAnyItem = false;
  let allExcludedWrapper = true;
  for (const doc of activeDocs) {
    const acct =
      doc.account_id !== null && doc.account_id !== undefined
        ? accountsById.get(Number(doc.account_id))
        : undefined;
    const docItems = itemsByDoc.get(doc.id) ?? [];
    if (docItems.length === 0 && acct && NON_TAXABLE_WRAPPERS.has(acct.tax_wrapper)) {
      return true;
    }
    for (const item of docItems) {
      if (item.reconciliation_status === 'excluded_user') continue;
      sawAnyItem = true;
      if (item.reconciliation_status !== 'excluded_wrapper') {
        allExcludedWrapper = false;
      }
    }
  }
  return sawAnyItem && allExcludedWrapper;
}

function computeSeriesTotalsForDocs(opts: {
  docCategory: string;
  activeDocs: DocumentRecord[];
  itemsByDoc: Map<string, LineItemRecord[]>;
  periodInfoByDoc: Map<string, ExtractedDocPeriodInfo>;
  accountsById: Map<number, AccountRecord>;
}): SeriesTotals {
  const { docCategory, activeDocs, itemsByDoc, periodInfoByDoc, accountsById } = opts;
  const totals = emptySeriesTotals();
  if (activeDocs.length === 0) {
    return totals;
  }

  const nonTaxable = isNonTaxableSeries(docCategory, activeDocs, itemsByDoc, accountsById);
  if (nonTaxable) {
    totals.is_non_taxable_wrapper = true;
    let latestBalanceSort = '';
    let latestBalance: number | null = null;
    let activitySum = 0;
    let hasActivity = false;
    let activityLabel: string | null = null;

    for (const doc of activeDocs) {
      const sortKey = periodInfoByDoc.get(doc.id)?.periodSortKey ?? doc.created_at ?? '';
      const docItems = itemsByDoc.get(doc.id) ?? [];
      for (const item of docItems) {
        if (item.reconciliation_status === 'excluded_user') continue;
        totals.active_line_items_count += 1;
        const cat = String(item.category || '');
        const amt = Number(item.amount_cents || 0);
        if (cat === 'retirement_balance' || cat === 'credit_card_balance') {
          const itemSort = toIsoDate(item.statement_date) ?? sortKey;
          if (latestBalance === null || itemSort >= latestBalanceSort) {
            latestBalanceSort = itemSort;
            latestBalance = amt;
          }
        } else if (
          cat === 'retirement_contribution' &&
          !/market\s+value/i.test(String(item.label || ''))
        ) {
          activitySum += amt;
          hasActivity = true;
          activityLabel = 'Total Contributions';
        } else if (cat === 'credit_card_charges') {
          activitySum += amt;
          hasActivity = true;
          activityLabel = 'Total Charges';
        }
      }
    }

    totals.latest_balance_cents = latestBalance;
    totals.period_activity_cents = hasActivity ? activitySum : null;
    totals.period_activity_label = hasActivity ? activityLabel : null;
    return totals;
  }

  // Determine whether cross-series superseding applies (W-2 or 1099)
  let hasSupersededByW2 = false;
  let hasSupersededBy1099 = false;
  for (const doc of activeDocs) {
    for (const item of itemsByDoc.get(doc.id) ?? []) {
      if (item.reconciliation_status === 'superseded_by_w2') hasSupersededByW2 = true;
      if (item.reconciliation_status === 'superseded_by_1099') hasSupersededBy1099 = true;
    }
  }
  totals.superseded_by = hasSupersededByW2 ? 'w2' : hasSupersededBy1099 ? '1099' : null;

  // Group docs by tax year so YTD snapshots never double-count across multiple docs in the same year
  const docsByYear = new Map<number, DocumentRecord[]>();
  for (const doc of activeDocs) {
    const yr = doc.tax_year ?? 0;
    const list = docsByYear.get(yr);
    if (list) {
      list.push(doc);
    } else {
      docsByYear.set(yr, [doc]);
    }
  }

  for (const yearDocs of docsByYear.values()) {
    // Identify latest YTD document per (tax_year, account stream) when cross-series superseded,
    // using a deterministic comparator (periodSortKey, totalYtdAmountCents, doc.id)
    const latestYtdDocByStream = new Map<
      string,
      { docId: string; sortKey: string; ytdTotal: number }
    >();
    if (totals.superseded_by !== null) {
      for (const doc of yearDocs) {
        const docItems = itemsByDoc.get(doc.id) ?? [];
        const ytdItems = docItems.filter(
          (it) =>
            it.amount_scope === 'ytd' &&
            it.reconciliation_status !== 'excluded_user' &&
            it.reconciliation_status !== 'superseded_by_newer_ytd',
        );
        if (ytdItems.length === 0) continue;
        const streamKey =
          doc.account_id !== null && doc.account_id !== undefined
            ? `acct:${doc.account_id}`
            : 'default';
        const sortKey = periodInfoByDoc.get(doc.id)?.periodSortKey ?? doc.created_at ?? '';
        const ytdTotal = ytdItems.reduce(
          (sum, it) => sum + Math.abs(Number(it.amount_cents || 0)),
          0,
        );
        const current = latestYtdDocByStream.get(streamKey);
        const isBetter =
          !current ||
          sortKey > current.sortKey ||
          (sortKey === current.sortKey && ytdTotal > current.ytdTotal) ||
          (sortKey === current.sortKey && ytdTotal === current.ytdTotal && doc.id > current.docId);
        if (isBetter) {
          latestYtdDocByStream.set(streamKey, { docId: doc.id, sortKey, ytdTotal });
        }
      }
    }

    for (const doc of yearDocs) {
      const streamKey =
        doc.account_id !== null && doc.account_id !== undefined
          ? `acct:${doc.account_id}`
          : 'default';
      const streamWinnerDocId = latestYtdDocByStream.get(streamKey)?.docId ?? null;
      const docItems = itemsByDoc.get(doc.id) ?? [];
      for (const item of docItems) {
        const recon = item.reconciliation_status ?? 'active';
        if (
          recon === 'excluded_user' ||
          recon === 'excluded_wrapper' ||
          recon === 'matched_rsu_dedup' ||
          recon === 'superseded_by_newer_ytd'
        ) {
          if (recon !== 'excluded_user') {
            totals.superseded_line_items_count += 1;
          }
          continue;
        }

        if (totals.superseded_by === null) {
          if (recon !== 'active') {
            totals.superseded_line_items_count += 1;
            continue;
          }
        } else {
          // Cross-series superseded: keep the winning YTD document per account stream
          if (
            item.amount_scope === 'ytd' &&
            streamWinnerDocId !== null &&
            doc.id !== streamWinnerDocId
          ) {
            totals.superseded_line_items_count += 1;
            continue;
          }
          if (item.amount_scope === 'period' && streamWinnerDocId !== null) {
            totals.superseded_line_items_count += 1;
            continue;
          }
        }

        totals.active_line_items_count += 1;
        const cat = String(item.category || '');
        const amt = Number(item.amount_cents || 0);
        if (GROSS_INCOME_CATEGORIES.has(cat)) {
          totals.gross_income_cents += amt;
        } else if (FED_WITHHELD_CATEGORIES.has(cat)) {
          totals.federal_withheld_cents += amt;
        } else if (STATE_WITHHELD_CATEGORIES.has(cat)) {
          totals.state_withheld_cents += amt;
        } else if (PAYROLL_TAX_CATEGORIES.has(cat)) {
          totals.payroll_tax_withheld_cents += amt;
        } else if (INVESTMENT_INCOME_CATEGORIES.has(cat)) {
          totals.investment_income_cents += amt;
        }
      }
    }
  }

  return totals;
}

function mergeYearTotals(
  yearCoverages: SeriesYearCoverage[],
  fallback: SeriesTotals,
): SeriesTotals {
  if (yearCoverages.length === 0) {
    return fallback;
  }
  const merged = emptySeriesTotals();
  // yearCoverages are sorted newest year first
  const newest = yearCoverages[0]!.totals;
  merged.is_non_taxable_wrapper = yearCoverages.every((c) => c.totals.is_non_taxable_wrapper);

  const allW2 = yearCoverages.every((c) => c.totals.superseded_by === 'w2');
  const all1099 = yearCoverages.every((c) => c.totals.superseded_by === '1099');
  let activitySum = 0;
  let hasActivity = false;
  let activityLabel: string | null = null;

  for (const cov of yearCoverages) {
    const t = cov.totals;
    merged.gross_income_cents += t.gross_income_cents;
    merged.federal_withheld_cents += t.federal_withheld_cents;
    merged.state_withheld_cents += t.state_withheld_cents;
    merged.payroll_tax_withheld_cents += t.payroll_tax_withheld_cents;
    merged.investment_income_cents += t.investment_income_cents;
    merged.active_line_items_count += t.active_line_items_count;
    merged.superseded_line_items_count += t.superseded_line_items_count;
    if (t.period_activity_cents !== null) {
      activitySum += t.period_activity_cents;
      hasActivity = true;
      activityLabel = activityLabel ?? t.period_activity_label;
    }
  }

  if (merged.is_non_taxable_wrapper) {
    merged.latest_balance_cents =
      yearCoverages.find((c) => c.totals.latest_balance_cents !== null)?.totals
        .latest_balance_cents ?? newest.latest_balance_cents;
    merged.period_activity_cents = hasActivity ? activitySum : null;
    merged.period_activity_label = hasActivity ? activityLabel : null;
  }
  merged.superseded_by = allW2 ? 'w2' : all1099 ? '1099' : null;
  return merged;
}

export interface BuildDocumentGroupsInput {
  documents: DocumentRecord[];
  lineItems: LineItemRecord[];
  accountsById: Map<number, AccountRecord>;
  ignoredPeriods: IgnoredMissingPeriodRecord[];
  taxYearFilter?: number | 'unassigned' | null;
  ownerFilter?: DocumentOwnerFilter | null;
  includeArchived?: boolean;
  asOfDate?: Date | string;
}

export function buildDocumentGroups(input: BuildDocumentGroupsInput): DocumentGroupsResponse {
  const {
    documents,
    lineItems,
    accountsById,
    ignoredPeriods,
    taxYearFilter = null,
    ownerFilter = null,
    includeArchived = false,
  } = input;
  const asOf = parseAsOfDate(input.asOfDate);

  // Catalog available years and owners across all documents respecting includeArchived
  const catalogDocs = includeArchived
    ? documents
    : documents.filter((d) => (d.status ?? 'active') === 'active');

  const yearsSet = new Set<number>();
  let hasUnassignedYearGlobal = false;
  const ownersSet = new Set<'user' | 'spouse' | 'joint' | 'unassigned'>();

  // Also track active W-2s and 1099s across all active docs for superseding badges
  const w2OwnerYears = new Set<string>();
  const form1099OwnerInstYears = new Set<string>();

  for (const doc of documents) {
    if ((doc.status ?? 'active') === 'active' && typeof doc.tax_year === 'number') {
      const cat = (doc.doc_category ?? '').trim().toLowerCase();
      if (cat === 'w2' && doc.doc_owner) {
        w2OwnerYears.add(`${doc.doc_owner}\0${doc.tax_year}`);
      }
      if (YEAR_END_1099_CATEGORIES.has(cat)) {
        const ownerKey = doc.doc_owner ?? 'unassigned';
        const instKey = (doc.institution ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
        if (instKey) {
          form1099OwnerInstYears.add(`${ownerKey}\0${instKey}\0${doc.tax_year}`);
        }
      }
    }
  }

  for (const doc of catalogDocs) {
    if (typeof doc.tax_year === 'number') {
      yearsSet.add(doc.tax_year);
    } else {
      hasUnassignedYearGlobal = true;
    }
    const ownerTag: 'user' | 'spouse' | 'joint' | 'unassigned' =
      doc.doc_owner === 'user' || doc.doc_owner === 'spouse' || doc.doc_owner === 'joint'
        ? doc.doc_owner
        : 'unassigned';
    ownersSet.add(ownerTag);
  }

  const availableYears = Array.from(yearsSet).sort((a, b) => b - a);
  const availableOwners = Array.from(ownersSet).sort(
    (a, b) => (OWNER_SORT_ORDER[a] ?? 99) - (OWNER_SORT_ORDER[b] ?? 99),
  );

  // Apply year + owner filters
  const visibleDocs = catalogDocs.filter((doc) => {
    if (taxYearFilter === 'unassigned') {
      if (doc.tax_year !== null && doc.tax_year !== undefined) return false;
    } else if (typeof taxYearFilter === 'number') {
      if (doc.tax_year !== taxYearFilter) return false;
    }

    if (ownerFilter && ownerFilter !== 'all') {
      if (ownerFilter === 'unassigned') {
        if (doc.doc_owner !== null && doc.doc_owner !== undefined) return false;
      } else if (doc.doc_owner !== ownerFilter) {
        return false;
      }
    }
    return true;
  });

  const itemsByDoc = new Map<string, LineItemRecord[]>();
  for (const item of lineItems) {
    const list = itemsByDoc.get(item.document_id);
    if (list) {
      list.push(item);
    } else {
      itemsByDoc.set(item.document_id, [item]);
    }
  }

  const ignoredMap = new Map<string, IgnoredMissingPeriodRecord>();
  for (const ig of ignoredPeriods) {
    ignoredMap.set(`${ig.series_key}\0${ig.tax_year}\0${ig.period_key}`, ig);
  }

  const periodInfoByDoc = new Map<string, ExtractedDocPeriodInfo>();
  for (const doc of visibleDocs) {
    periodInfoByDoc.set(doc.id, extractDocPeriodInfo(doc, itemsByDoc.get(doc.id) ?? []));
  }

  // Group visible documents into canonical series
  const docsBySeries = new Map<string, DocumentRecord[]>();
  for (const doc of visibleDocs) {
    const key = buildDocumentSeriesKey(doc.doc_category, doc.doc_owner, doc.institution);
    const list = docsBySeries.get(key);
    if (list) {
      list.push(doc);
    } else {
      docsBySeries.set(key, [doc]);
    }
  }

  const groups: DocumentSeriesGroup[] = [];
  let totalMissingPeriods = 0;

  for (const [seriesKey, seriesDocs] of docsBySeries.entries()) {
    const first = seriesDocs[0]!;
    const docCategory = (first.doc_category ?? '').trim().toLowerCase() || 'unclassified';
    const docOwner = first.doc_owner ?? null;
    const institution =
      seriesDocs
        .find((d) => typeof d.institution === 'string' && d.institution.trim().length > 0)
        ?.institution?.trim() ?? null;

    const activeDocs = seriesDocs.filter((d) => (d.status ?? 'active') === 'active');
    const archivedCount = seriesDocs.length - activeDocs.length;

    const seriesYearsSet = new Set<number>();
    let hasUnassignedYear = false;
    for (const doc of seriesDocs) {
      if (typeof doc.tax_year === 'number') {
        seriesYearsSet.add(doc.tax_year);
      } else {
        hasUnassignedYear = true;
      }
    }
    const taxYears = Array.from(seriesYearsSet).sort((a, b) => b - a);

    const docPeriodKeysAll = new Map<string, string[]>();
    const yearCoverages: SeriesYearCoverage[] = [];

    for (const yr of taxYears) {
      const yearActiveDocs = activeDocs.filter((d) => d.tax_year === yr);
      const yearCadence = inferCadenceForYear(docCategory, yearActiveDocs, periodInfoByDoc);
      const { slots, docPeriodKeys } = buildExpectedSlotsForYear({
        seriesKey,
        taxYear: yr,
        cadence: yearCadence,
        docCategory,
        activeDocs: yearActiveDocs,
        itemsByDoc,
        periodInfoByDoc,
        ignoredMap,
        asOf,
      });
      for (const [docId, keys] of docPeriodKeys.entries()) {
        docPeriodKeysAll.set(docId, keys);
      }

      const yearTotals = computeSeriesTotalsForDocs({
        docCategory,
        activeDocs: yearActiveDocs,
        itemsByDoc,
        periodInfoByDoc,
        accountsById,
      });

      const normInst = (institution ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
      const supersededByW2 =
        docCategory === 'payslip' &&
        (yearTotals.superseded_by === 'w2' ||
          (docOwner !== null && w2OwnerYears.has(`${docOwner}\0${yr}`)));
      const supersededBy1099 =
        MONTHLY_DOC_CATEGORIES.has(docCategory) &&
        (yearTotals.superseded_by === '1099' ||
          (normInst.length > 0 &&
            form1099OwnerInstYears.has(`${docOwner ?? 'unassigned'}\0${normInst}\0${yr}`)));

      if (supersededByW2 && yearTotals.superseded_by === null) {
        yearTotals.superseded_by = 'w2';
      } else if (supersededBy1099 && yearTotals.superseded_by === null) {
        yearTotals.superseded_by = '1099';
      }

      const presentCount = slots.filter((s) => s.status === 'present').length;
      const missingCount = slots.filter((s) => s.status === 'missing').length;
      const ignoredCount = slots.filter((s) => s.status === 'ignored').length;

      yearCoverages.push({
        tax_year: yr,
        cadence: yearCadence,
        superseded_by_w2: supersededByW2,
        superseded_by_1099: supersededBy1099,
        present_count: presentCount,
        missing_count: missingCount,
        ignored_count: ignoredCount,
        slots,
        totals: yearTotals,
      });
    }

    const overallCadence: PeriodCadence =
      yearCoverages.find((c) => c.cadence !== 'none')?.cadence ??
      inferCadenceForYear(docCategory, activeDocs, periodInfoByDoc);

    const missingCount = yearCoverages.reduce((sum, c) => sum + c.missing_count, 0);
    const ignoredMissingCount = yearCoverages.reduce((sum, c) => sum + c.ignored_count, 0);
    totalMissingPeriods += missingCount;

    const fallbackTotals = computeSeriesTotalsForDocs({
      docCategory,
      activeDocs,
      itemsByDoc,
      periodInfoByDoc,
      accountsById,
    });
    const totals = mergeYearTotals(yearCoverages, fallbackTotals);

    let needsConfirmationCount = 0;
    let errorCount = 0;

    const members: DocumentGroupMember[] = seriesDocs.map((doc) => {
      const info = periodInfoByDoc.get(doc.id);
      const docItems = itemsByDoc.get(doc.id) ?? [];
      const docNeedsConfirm = docItems.filter(
        (it) => it.confidence_status === 'needs_confirmation',
      ).length;
      if ((doc.status ?? 'active') === 'active') {
        if (doc.parse_status === 'needs_confirmation' || docNeedsConfirm > 0) {
          needsConfirmationCount += 1;
        }
        if (doc.parse_status === 'error' || doc.extraction_status === 'error') {
          errorCount += 1;
        }
      }
      return {
        document: doc,
        period_label: info?.periodLabel ?? null,
        period_sort_key: info?.periodSortKey ?? null,
        period_keys: docPeriodKeysAll.get(doc.id) ?? [],
        line_items_count: docItems.length,
        needs_confirmation_count: docNeedsConfirm,
      };
    });

    members.sort((a, b) => {
      const aSort = a.period_sort_key ?? '';
      const bSort = b.period_sort_key ?? '';
      if (aSort !== bSort) {
        return bSort.localeCompare(aSort);
      }
      const aActive = (a.document.status ?? 'active') === 'active' ? 0 : 1;
      const bActive = (b.document.status ?? 'active') === 'active' ? 0 : 1;
      if (aActive !== bActive) {
        return aActive - bActive;
      }
      return a.document.original_filename.localeCompare(b.document.original_filename);
    });

    const periodLabelsOrdered = members
      .filter((m) => (m.document.status ?? 'active') === 'active' && m.period_sort_key !== null)
      .sort((a, b) => (a.period_sort_key ?? '').localeCompare(b.period_sort_key ?? ''));

    const earliestPeriod = periodLabelsOrdered[0]?.period_label ?? null;
    const latestPeriod = periodLabelsOrdered[periodLabelsOrdered.length - 1]?.period_label ?? null;

    groups.push({
      series_key: seriesKey,
      doc_category: docCategory,
      category_label: getDocumentCategoryLabel(docCategory),
      doc_owner: docOwner,
      institution,
      tax_years: taxYears,
      has_unassigned_year: hasUnassignedYear,
      cadence: overallCadence,
      active_count: activeDocs.length,
      archived_count: archivedCount,
      needs_confirmation_count: needsConfirmationCount,
      error_count: errorCount,
      missing_count: missingCount,
      ignored_missing_count: ignoredMissingCount,
      earliest_period: earliestPeriod,
      latest_period: latestPeriod,
      totals,
      year_coverages: yearCoverages,
      documents: members,
    });
  }

  groups.sort((a, b) => {
    const pA = CATEGORY_PRIORITY[a.doc_category] ?? 99;
    const pB = CATEGORY_PRIORITY[b.doc_category] ?? 99;
    if (pA !== pB) return pA - pB;
    const oA = OWNER_SORT_ORDER[a.doc_owner ?? 'unassigned'] ?? 99;
    const oB = OWNER_SORT_ORDER[b.doc_owner ?? 'unassigned'] ?? 99;
    if (oA !== oB) return oA - oB;
    return (a.institution ?? '').localeCompare(b.institution ?? '');
  });

  return {
    groups,
    available_years: availableYears,
    has_unassigned_year: hasUnassignedYearGlobal,
    available_owners: availableOwners,
    total_documents: visibleDocs.length,
    total_missing_periods: totalMissingPeriods,
  };
}
