import type {
  ArithmeticCheck,
  DomainWarning,
  DocumentPageRecord,
  LabelMappingRecord,
  OwnerRole,
  PdfTable,
  PdfTableCell,
} from '../../shared/types.js';
import { inferOwnerFromText } from '../account-registry.js';
import { normalizeStateCode } from '../state-registry.js';
import {
  type BaseParser,
  type ParsedDocumentResult,
  type ParsedLineItem,
  applyLabelMapping,
  createParsedDocumentResult,
  createParsedLineItem,
  normalizeCidText,
  normalizeWs,
  parseDollarsToCents,
  parseUsDate,
} from './base.js';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const DATE_RANGE_RE = /\b\d{1,2}\/\d{1,2}\/\d{2,4}\s*-\s*\d{1,2}\/\d{1,2}\/\d{2,4}\b/;
const DATE_RANGE_FULL_RE = /^\d{1,2}\/\d{1,2}\/\d{2,4}\s*-\s*\d{1,2}\/\d{1,2}\/\d{2,4}$/;
const MONEY_TOKEN_FULL_RE = /^\(?[+-]?\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}-?\)?$/;
const NUMERIC_TOKEN_RE = /\(?[+-]?\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?-?\)?/g;
const WORK_STATE_RE = /\bwork(?:\s+taxable\s+wages)?\s*-\s*([A-Z]{2})\b/i;

const HEADER_FIELD_PATTERNS = {
  company: /\bCompany\b\s*:?\s*([^\n]+?)(?=\s+(?:Employee ID|Pay Period|Check Date|Name|$))/i,
  name: /\bName\b\s*:?\s*([A-Za-z][A-Za-z .'-]+?)(?=\s+(?:Pay Period|Check Date|Employee ID|$))/i,
  payPeriodBegin: /\bPay Period Begin\b\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i,
  payPeriodEnd: /\bPay Period End\b\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i,
  checkDate: /\bCheck Date\b\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i,
};

const SECTION_KEYWORDS: Array<[string, string[]]> = [
  [
    'earnings',
    ['salary pay', 'restricted stock units', 'wellbeing reimbursement', 'commuter credits', 'gtl'],
  ],
  [
    'employee_taxes',
    ['federal withholding', 'work - ca', 'work - ny', 'ca vdi', 'cavdi', 'oasdi', 'medicare'],
  ],
  [
    'pretax_deductions',
    ['401(k)', 'medical pre-tax', 'dental pre-tax', 'vision pre-tax', 'health care reimb'],
  ],
  ['posttax_deductions', ['espp', 'restricted stock unit offset']],
  ['employer_benefits', ['401(k) match', 'medical er', 'dental er', 'vision er', 'ltd er']],
  ['taxable_wages', ['taxable wages']],
];

function cleanCell(cell: PdfTableCell | unknown): string {
  if (cell === null || cell === undefined) return '';
  return normalizeWs(normalizeCidText(String(cell)));
}

function flattenPageText(page: DocumentPageRecord): string {
  const parts: string[] = [];
  const rawText = normalizeCidText(String(page.raw_text ?? ''));
  if (rawText) {
    parts.push(rawText);
  }
  for (const table of page.tables_json ?? []) {
    for (const row of table ?? []) {
      const rowTxt = (row ?? [])
        .map((c) => cleanCell(c))
        .filter(Boolean)
        .join(' ');
      if (rowTxt) {
        parts.push(rowTxt);
      }
    }
  }
  return parts.join('\n');
}

function tryParseCents(token: string): number | null {
  try {
    return parseDollarsToCents(token);
  } catch {
    return null;
  }
}

function isMoneyLike(token: string): boolean {
  return MONEY_TOKEN_FULL_RE.test(token.trim());
}

function classifyTable(table: PdfTable): string | null {
  if (!table || table.length === 0) return null;
  const headerCells = (table[0] ?? []).map((c) => cleanCell(c).toLowerCase()).filter(Boolean);
  const headerJoined = headerCells.join(' ');
  const footerJoined = (table[table.length - 1] ?? [])
    .map((c) => cleanCell(c).toLowerCase())
    .filter(Boolean)
    .join(' ');
  const allText = table
    .flatMap((row) => (row ?? []).map((c) => cleanCell(c).toLowerCase()).filter(Boolean))
    .join(' ');

  if (
    allText.includes('pay period begin') ||
    (headerJoined.includes('company') &&
      (allText.includes('employee id') || allText.includes('pay period')))
  ) {
    return 'header';
  }
  if (allText.includes('gross pay') && allText.includes('net pay')) {
    return 'summary';
  }
  if (
    headerJoined.includes('taxable wages') ||
    allText.includes('oasdi - taxable wages') ||
    allText.includes('work taxable wages')
  ) {
    return 'taxable_wages';
  }
  if (
    headerJoined.includes('marital status') ||
    headerJoined.includes('allowances') ||
    allText.includes('federal w-4') ||
    allText.includes('ca de-4')
  ) {
    return 'withholding_elections';
  }
  if (headerJoined.includes('payment information') || allText.includes('direct deposit')) {
    return 'payment_info';
  }
  if (headerJoined.includes('absence plans')) {
    return 'absence';
  }

  const titledSections: Array<[string, string]> = [
    ['earnings', 'earnings'],
    ['employee_taxes', 'employee taxes'],
    ['pretax_deductions', 'pre tax deductions'],
    ['posttax_deductions', 'post tax deductions'],
    ['employer_benefits', 'employer paid benefits'],
  ];
  for (const [sec, title] of titledSections) {
    if (headerJoined.includes(title) || footerJoined.startsWith(title)) {
      return sec;
    }
  }

  for (const [sec, hints] of SECTION_KEYWORDS) {
    if (hints.some((hint) => allText.includes(hint))) {
      return sec;
    }
  }
  return null;
}

interface HeaderInfo {
  company: string;
  name: string;
  pay_period_start: string | null;
  pay_period_end: string | null;
  statement_date: string | null;
}

function extractHeaderInfo(headerTables: PdfTable[], rawText: string): HeaderInfo {
  const info: HeaderInfo = {
    company: '',
    name: '',
    pay_period_start: null,
    pay_period_end: null,
    statement_date: null,
  };
  const keyMap: Record<string, keyof HeaderInfo> = {
    company: 'company',
    name: 'name',
    'employee name': 'name',
    'pay period begin': 'pay_period_start',
    'pay period end': 'pay_period_end',
    'check date': 'statement_date',
  };

  for (const table of headerTables) {
    for (const row of table) {
      const cells = (row ?? []).map((c) => cleanCell(c));
      for (let idx = 0; idx < cells.length; idx += 1) {
        const cell = cells[idx];
        if (!cell) continue;
        const lowered = cell.toLowerCase().replace(/:+$/, '');
        const field = keyMap[lowered];
        if (field && idx + 1 < cells.length && cells[idx + 1]) {
          const val = cells[idx + 1]!;
          if (field === 'name' || field === 'company') {
            info[field] = val;
          } else if (info[field] === null) {
            info[field] = parseUsDate(val);
          }
        }
      }
    }

    if (table.length >= 2) {
      const headers = (table[0] ?? []).map((c) => cleanCell(c).toLowerCase().replace(/:+$/, ''));
      const values = (table[1] ?? []).map((c) => cleanCell(c));
      const len = Math.min(headers.length, values.length);
      for (let idx = 0; idx < len; idx += 1) {
        const h = headers[idx]!;
        const v = values[idx]!;
        const field = keyMap[h];
        if (field && v) {
          if (field === 'name' || field === 'company') {
            if (!info[field]) info[field] = v;
          } else if (info[field] === null) {
            info[field] = parseUsDate(v);
          }
        }
      }
    }
  }

  const cleanChunks: string[] = [normalizeCidText(rawText)];
  for (const table of headerTables) {
    for (const row of table) {
      for (const cell of row ?? []) {
        const cleaned = cleanCell(cell);
        if (cleaned) cleanChunks.push(cleaned);
      }
    }
  }
  const cleanText = cleanChunks.join('\n');

  if (!info.company) {
    const m = HEADER_FIELD_PATTERNS.company.exec(cleanText);
    if (m?.[1]) info.company = normalizeWs(m[1]);
  }
  if (!info.name) {
    const m = HEADER_FIELD_PATTERNS.name.exec(cleanText);
    if (m?.[1]) info.name = normalizeWs(m[1]);
  }
  if (info.pay_period_start === null) {
    const m = HEADER_FIELD_PATTERNS.payPeriodBegin.exec(cleanText);
    if (m?.[1]) info.pay_period_start = parseUsDate(m[1]);
  }
  if (info.pay_period_end === null) {
    const m = HEADER_FIELD_PATTERNS.payPeriodEnd.exec(cleanText);
    if (m?.[1]) info.pay_period_end = parseUsDate(m[1]);
  }
  if (info.statement_date === null) {
    const m = HEADER_FIELD_PATTERNS.checkDate.exec(cleanText);
    if (m?.[1]) info.statement_date = parseUsDate(m[1]);
  }

  return info;
}

function findColumnIndices(headerRow: PdfTableCell[]): Record<string, number> {
  const colMap: Record<string, number> = {};
  const row = headerRow ?? [];
  for (let idx = 0; idx < row.length; idx += 1) {
    const txt = cleanCell(row[idx]).toLowerCase();
    if (txt === 'current' || txt === 'amount') {
      colMap['current'] = idx;
    } else if (txt === 'ytd') {
      colMap['ytd'] = idx;
    } else if (txt === 'hours' || txt === 'rate' || txt === 'dates') {
      colMap[txt] = idx;
    }
  }
  return colMap;
}

function extractCurrentYtdFromRow(
  row: PdfTableCell[],
  colMap: Record<string, number>,
): [string, number, number] | null {
  const cells = (row ?? []).map((c) => cleanCell(c));
  if (cells.length === 0 || !cells[0]) return null;
  const label = cells[0];

  const skipIndices = new Set<number>();
  for (const k of ['dates', 'hours', 'rate']) {
    if (colMap[k] !== undefined) skipIndices.add(colMap[k]!);
  }
  const curIdx = colMap['current'];
  const ytdIdx = colMap['ytd'];

  const moneyValues: number[] = [];
  for (let idx = 1; idx < cells.length; idx += 1) {
    if (skipIndices.has(idx)) continue;
    const cell = cells[idx] ?? '';
    if (!cell || DATE_RANGE_FULL_RE.test(cell)) continue;
    if (isMoneyLike(cell)) {
      const parsed = tryParseCents(cell);
      if (parsed !== null) {
        moneyValues.push(parsed);
      }
    } else if (cell === '0' && idx !== curIdx && idx !== ytdIdx) {
      continue;
    } else if (cell === '0' && idx === curIdx) {
      continue;
    }
  }

  if (moneyValues.length === 0) return null;

  if (moneyValues.length === 1) {
    if (
      curIdx !== undefined &&
      ytdIdx !== undefined &&
      ytdIdx < cells.length &&
      isMoneyLike(cells[ytdIdx] ?? '')
    ) {
      return [label, 0, moneyValues[0]!];
    }
    if (
      curIdx !== undefined &&
      ytdIdx !== undefined &&
      curIdx < cells.length &&
      isMoneyLike(cells[curIdx] ?? '') &&
      !cells[ytdIdx]
    ) {
      return [label, 0, moneyValues[0]!];
    }
    return [label, 0, moneyValues[0]!];
  }

  return [label, moneyValues[moneyValues.length - 2]!, moneyValues[moneyValues.length - 1]!];
}

function extractCurrentYtdFromTextLine(line: string): [string, number, number] | null {
  const cleaned = normalizeWs(normalizeCidText(line));
  if (!cleaned) return null;
  const withoutDates = cleaned.replace(new RegExp(DATE_RANGE_RE.source, 'g'), ' ');
  const matches = Array.from(withoutDates.matchAll(new RegExp(NUMERIC_TOKEN_RE.source, 'g')));
  if (matches.length === 0) return null;

  const tailTokens: RegExpExecArray[] = [];
  let cursor = withoutDates.length;
  for (let idx = matches.length - 1; idx >= 0; idx -= 1) {
    const m = matches[idx]!;
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const between = withoutDates.slice(end, cursor).trim();
    if (between) break;
    tailTokens.push(m);
    cursor = start;
  }
  tailTokens.reverse();
  if (tailTokens.length === 0) return null;

  const firstIdx = tailTokens[0]!.index ?? 0;
  const label = normalizeWs(withoutDates.slice(0, firstIdx));
  if (!label) return null;

  const moneyVals: number[] = [];
  for (const tokMatch of tailTokens) {
    const tok = tokMatch[0];
    if (isMoneyLike(tok)) {
      const parsed = tryParseCents(tok);
      if (parsed !== null) {
        moneyVals.push(parsed);
      }
    }
  }

  if (moneyVals.length === 0) return null;
  if (moneyVals.length === 1) return [label, 0, moneyVals[0]!];
  return [label, moneyVals[moneyVals.length - 2]!, moneyVals[moneyVals.length - 1]!];
}

function classifyItem(
  section: string,
  label: string,
): [string, string, boolean, boolean, boolean, boolean, string] {
  const low = label.toLowerCase();
  if (section === 'earnings') {
    if (low.includes('restricted stock') || low === 'rsu') {
      return [
        'rsu_income',
        'all',
        true,
        true,
        false,
        true,
        'RSU vest ordinary wage income (taxable for Federal, CA, and FICA; NY-sourced portion tracked in NY taxable wages).',
      ];
    }
    if (low === 'gtl' || low.includes('group term life')) {
      return [
        'wage_imputed',
        'all',
        true,
        true,
        false,
        true,
        'Group Term Life (GTL) imputed income for coverage over $50,000 (taxable for Federal, CA, and FICA).',
      ];
    }
    if (
      low.includes('imputed') ||
      low.includes('commuter credits') ||
      low.includes('benefit credit')
    ) {
      return [
        'wage_imputed',
        'all',
        true,
        true,
        false,
        true,
        'Imputed employer benefit income (taxable for Federal, CA, and FICA).',
      ];
    }
    if (low.includes('salary')) {
      return [
        'wage_regular',
        'all',
        true,
        true,
        false,
        true,
        'Regular semi-monthly salary pay (taxable for Federal, CA, and FICA).',
      ];
    }
    if (low.includes('wellbeing')) {
      return [
        'wage_regular',
        'all',
        true,
        true,
        false,
        true,
        'Taxable Wellbeing reimbursement in Earnings (taxable for Federal, CA, and FICA).',
      ];
    }
    if (low.includes('cell phone')) {
      return [
        'wage_regular',
        'all',
        true,
        true,
        false,
        true,
        'Taxable cell phone stipend in Earnings (taxable for Federal, CA, and FICA).',
      ];
    }
    return [
      'wage_regular',
      'all',
      true,
      true,
      false,
      true,
      'Taxable Workday wage earning (taxable for Federal, CA, and FICA).',
    ];
  }

  if (section === 'employee_taxes') {
    if (low.includes('oasdi')) {
      return [
        'withholding_oasdi',
        'federal',
        false,
        false,
        false,
        false,
        'Social Security (OASDI) payroll tax withheld.',
      ];
    }
    if (low.includes('medicare')) {
      return [
        'withholding_medicare',
        'federal',
        false,
        false,
        false,
        false,
        'Medicare payroll tax withheld.',
      ];
    }
    if (low.includes('federal')) {
      return [
        'withholding_fed',
        'federal',
        false,
        false,
        false,
        false,
        'Federal income tax withheld from paycheck.',
      ];
    }
    const mSt = WORK_STATE_RE.exec(label);
    const st = mSt?.[1] ? normalizeStateCode(mSt[1]) : null;
    if (st === 'NY' || (st === null && (low.includes('work - ny') || low.endsWith(' ny')))) {
      return [
        'withholding_ny',
        'new_york',
        false,
        false,
        false,
        false,
        'New York non-resident income tax withheld.',
      ];
    }
    if (low.includes('vdi') || low.includes('cavdi') || low.includes('sdi')) {
      return [
        'withholding_casdi',
        'california',
        false,
        false,
        false,
        false,
        'California VDI/SDI disability payroll tax withheld.',
      ];
    }
    if (st && st !== 'CA') {
      return [
        'withholding_state',
        st.toLowerCase(),
        false,
        false,
        false,
        false,
        `${st} state income tax withheld from paycheck.`,
      ];
    }
    return [
      'withholding_ca',
      'california',
      false,
      false,
      false,
      false,
      'California state income tax withheld from paycheck.',
    ];
  }

  if (section === 'pretax_deductions') {
    if (low.includes('401(k)') || low.includes('401k')) {
      return [
        'pretax_401k',
        'all',
        false,
        false,
        false,
        true,
        'Pre-tax 401(k) contribution: exempt from Federal & CA income tax, but subject to FICA (OASDI/Medicare).',
      ];
    }
    if (low.includes('hsa')) {
      return [
        'pretax_hsa',
        'all',
        false,
        true,
        false,
        false,
        'Pre-tax HSA contribution: exempt from Federal & FICA, but TAXABLE in California (CA non-conformity).',
      ];
    }
    return [
      'pretax_sec125',
      'all',
      false,
      false,
      false,
      false,
      'Section 125 pre-tax cafeteria/FSA deduction: exempt from Federal, CA, and FICA taxes.',
    ];
  }

  if (section === 'posttax_deductions') {
    return [
      'posttax_deduction',
      'all',
      false,
      false,
      false,
      false,
      'Post-tax deduction or RSU net-share offset (does not reduce Federal, CA, or FICA taxable wages).',
    ];
  }

  if (section === 'employer_benefits') {
    return [
      'employer_benefit_nontaxable',
      'all',
      false,
      false,
      false,
      false,
      'Employer-paid benefit or 401(k) match: non-taxable for Federal, CA, NY, and FICA.',
    ];
  }

  // taxable_wages
  if (low.includes('oasdi')) {
    return [
      'taxable_wages_oasdi',
      'federal',
      false,
      false,
      false,
      true,
      'OASDI taxable wages (Earnings minus Section 125/HSA pre-tax deductions, subject to annual SS wage cap).',
    ];
  }
  if (low.includes('medicare')) {
    return [
      'taxable_wages_medicare',
      'federal',
      false,
      false,
      false,
      true,
      'Medicare taxable wages (Earnings minus Section 125/HSA pre-tax deductions).',
    ];
  }
  if (low.includes('federal')) {
    return [
      'taxable_wages_fed',
      'federal',
      true,
      false,
      false,
      false,
      'Federal taxable wages (Earnings minus Section 125, HSA, and pre-tax 401(k) deductions).',
    ];
  }
  if (low.includes('work taxable wages - ny') || low.includes(' ny')) {
    return [
      'taxable_wages_ny',
      'new_york',
      false,
      false,
      true,
      false,
      'New York non-resident sourced taxable wages (NY-allocated RSU/workday earnings).',
    ];
  }
  const mSt = WORK_STATE_RE.exec(label);
  const st = mSt?.[1] ? normalizeStateCode(mSt[1]) : null;
  if (st && st !== 'CA') {
    return [
      'taxable_wages_state',
      st.toLowerCase(),
      false,
      false,
      false,
      false,
      `${st} sourced taxable wages.`,
    ];
  }
  return [
    'taxable_wages_ca',
    'california',
    false,
    true,
    false,
    false,
    'California taxable wages (Earnings minus Section 125 and pre-tax 401(k); HSA remains CA-taxable).',
  ];
}

function extractSectionsFromText(rawText: string): Record<string, PdfTable> {
  const sectionHeaders: Array<[string, string]> = [
    ['summary', 'summary'],
    ['earnings', 'earnings'],
    ['employee taxes', 'employee_taxes'],
    ['pre tax deductions', 'pretax_deductions'],
    ['post tax deductions', 'posttax_deductions'],
    ['employer paid benefits', 'employer_benefits'],
    ['taxable wages', 'taxable_wages'],
  ];
  const sections: Record<string, PdfTable> = {};
  let currentSec: string | null = null;

  for (const rawLine of normalizeCidText(rawText).split(/\r?\n/)) {
    const line = normalizeWs(rawLine);
    if (!line) continue;
    const low = line.toLowerCase();
    let matchedSec: string | null = null;
    for (const [prefix, secName] of sectionHeaders) {
      if (low === prefix || (secName === 'summary' && low.startsWith('summary '))) {
        matchedSec = secName;
        break;
      }
    }
    if (matchedSec) {
      currentSec = matchedSec;
      if (!sections[currentSec]) {
        sections[currentSec] = [[line]];
      }
      continue;
    }
    if (currentSec === null) continue;
    const parsed = extractCurrentYtdFromTextLine(line);
    if (parsed) {
      const [lbl, cur, ytd] = parsed;
      sections[currentSec]!.push([lbl, (cur / 100).toFixed(2), (ytd / 100).toFixed(2)]);
    }
  }
  return sections;
}

function makeCheck(
  pageNumber: number,
  checkName: string,
  expectedCents: number,
  actualCents: number,
  message: string,
): ArithmeticCheck {
  const diff = actualCents - expectedCents;
  return {
    page_number: pageNumber,
    check: checkName,
    check_name: checkName,
    expected_cents: expectedCents,
    actual_cents: actualCents,
    diff_cents: diff,
    passed: diff === 0,
    message,
  };
}

function buildWorkdayFilename(
  periods: Array<[string | null, string | null, string | null]>,
): string | null {
  const endDates = periods
    .map(([, pEnd, stmt]) => pEnd ?? stmt)
    .filter((d): d is string => d !== null);
  if (endDates.length === 0) return null;

  const uniqueYearMonths = new Set(endDates.map((d) => d.slice(0, 7)));
  if (endDates.length >= 2 && uniqueYearMonths.size === 1) {
    const monthIdx = Number(endDates[0]!.slice(5, 7)) - 1;
    const monthName = MONTH_NAMES[monthIdx] ?? '';
    return monthName ? `Payslip - ${monthName}.pdf` : null;
  }

  let latest = endDates[0]!;
  for (const d of endDates) {
    if (d > latest) latest = d;
  }
  const monthIdx = Number(latest.slice(5, 7)) - 1;
  const monthName = MONTH_NAMES[monthIdx] ?? '';
  const day = Number(latest.slice(8, 10));
  return monthName ? `Payslip - ${monthName} ${day}.pdf` : null;
}

/** Deterministic parser for multi-page Workday semi-monthly payslips. */
export class WorkdayPayslipParser implements BaseParser {
  readonly name = 'workday_payslip';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    for (const page of pages ?? []) {
      const lowered = flattenPageText(page).toLowerCase();
      const hasSections =
        lowered.includes('employee taxes') ||
        lowered.includes('oasdi - taxable wages') ||
        lowered.includes('work taxable wages') ||
        (lowered.includes('earnings') &&
          lowered.includes('gross pay') &&
          lowered.includes('net pay'));
      if (
        lowered.includes('pay period begin') &&
        (lowered.includes('pay period end') || hasSections)
      ) {
        return 0.98;
      }
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    _filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const labelMappings = opts?.labelMappings;
    const lineItems: ParsedLineItem[] = [];
    const arithmeticChecks: ArithmeticCheck[] = [];
    const warnings: DomainWarning[] = [];
    const allElections: Array<Record<string, unknown>> = [];
    const periods: Array<[string | null, string | null, string | null]> = [];

    let latestKey: [string, number] | null = null;
    let latestSalaryCents = 0;
    let latestFedWhCents = 0;
    let latestCaWhCents = 0;
    let detectedOwner: OwnerRole | null = null;
    let detectedInstitution: string | null = null;
    let detectedTaxYear: number | null = null;
    const detectedStates = new Set<string>();

    const safePages = pages ?? [];
    for (let idx = 0; idx < safePages.length; idx += 1) {
      const page = safePages[idx]!;
      const pageNum = Number(page.page_number || idx + 1);
      const rawText = String(page.raw_text ?? '');
      const tables = page.tables_json ?? [];

      const groupedTables: Record<string, PdfTable[]> = {};
      for (const tbl of tables) {
        const sec = classifyTable(tbl);
        if (sec) {
          if (!groupedTables[sec]) groupedTables[sec] = [];
          groupedTables[sec]!.push(tbl);
        }
      }

      if (tables.length === 0 && rawText) {
        const textSections = extractSectionsFromText(rawText);
        for (const [sec, tbl] of Object.entries(textSections)) {
          if (!groupedTables[sec]) groupedTables[sec] = [];
          groupedTables[sec]!.push(tbl);
        }
      }

      const headerInfo = extractHeaderInfo(groupedTables['header'] ?? [], rawText);
      if (headerInfo.company && detectedInstitution === null) {
        detectedInstitution = headerInfo.company.replace(/,?\s+Inc\.?$/i, '').trim();
      }
      const pStart = headerInfo.pay_period_start;
      const pEnd = headerInfo.pay_period_end;
      const stmtDate = headerInfo.statement_date;
      periods.push([pStart, pEnd, stmtDate]);

      const pageOwner: OwnerRole =
        inferOwnerFromText(headerInfo.name || flattenPageText(page)) ?? 'user';
      if (detectedOwner === null) {
        detectedOwner = pageOwner;
      }
      const refDate = pEnd ?? stmtDate;
      if (refDate) {
        const refYear = Number(refDate.slice(0, 4));
        if (detectedTaxYear === null || refYear > detectedTaxYear) {
          detectedTaxYear = refYear;
        }
      }

      // Withholding elections
      for (const tbl of groupedTables['withholding_elections'] ?? []) {
        if (!tbl || tbl.length === 0) continue;
        const headers = (tbl[0] ?? []).map((c) => cleanCell(c));
        for (const row of tbl.slice(1)) {
          const vals = (row ?? []).map((c) => cleanCell(c));
          if (!vals.some(Boolean)) continue;
          const entry: Record<string, unknown> = {};
          for (let i = 0; i < vals.length; i += 1) {
            const key = i < headers.length && headers[i] ? headers[i]! : `col_${i}`;
            entry[key] = vals[i];
          }
          entry['page_number'] = pageNum;
          allElections.push(entry);
          for (const val of vals) {
            const upperVal = val.toUpperCase();
            if (upperVal.includes('DE-4')) detectedStates.add('CA');
            else if (upperVal.includes('IT-2104')) detectedStates.add('NY');
          }
        }
      }

      // Summary table
      const summary: Record<string, [number, number]> = {};
      for (const tbl of groupedTables['summary'] ?? []) {
        if (!tbl || tbl.length === 0) continue;
        const hdrCells = (tbl[0] ?? []).map((c) => cleanCell(c).toLowerCase());
        if (hdrCells.some((h) => h === 'gross pay') && hdrCells.some((h) => h === 'net pay')) {
          const colToRow: Record<string, [number, number]> = {};
          for (const row of tbl.slice(1)) {
            const rcells = (row ?? []).map((c) => cleanCell(c));
            if (rcells.length === 0) continue;
            const rlabel = (rcells[0] ?? '').toLowerCase();
            if (rlabel === 'current' || rlabel === 'ytd') {
              for (let cIdx = 0; cIdx < hdrCells.length; cIdx += 1) {
                const hName = hdrCells[cIdx];
                if (!hName || cIdx >= rcells.length) continue;
                const val = tryParseCents(rcells[cIdx] ?? '');
                if (val !== null) {
                  if (!colToRow[hName]) colToRow[hName] = [0, 0];
                  colToRow[hName]![rlabel === 'current' ? 0 : 1] = val;
                }
              }
            }
          }
          for (const [hName, pair] of Object.entries(colToRow)) {
            summary[hName] = pair;
          }
        } else {
          const colMap = findColumnIndices(tbl[0] ?? []);
          for (const row of tbl.slice(1)) {
            const parsed = extractCurrentYtdFromRow(row ?? [], colMap);
            if (parsed) {
              summary[parsed[0].toLowerCase()] = [parsed[1], parsed[2]];
            }
          }
        }
      }

      // Data sections
      const sectionSumsCur: Record<string, number> = {};
      const sectionSumsYtd: Record<string, number> = {};
      const sectionFooters: Record<string, [number, number]> = {};
      const pageTotals = {
        sec125_cur: 0,
        sec125_ytd: 0,
        hsa_cur: 0,
        hsa_ytd: 0,
        k401_cur: 0,
        k401_ytd: 0,
        oasdi_wages_cur: 0,
        oasdi_wages_ytd: 0,
        fed_wages_cur: 0,
        fed_wages_ytd: 0,
        ca_wages_cur: 0,
        ca_wages_ytd: 0,
        salary_cur: 0,
        fed_wh_cur: 0,
        ca_wh_cur: 0,
      };

      const orderedSections = [
        'earnings',
        'employee_taxes',
        'pretax_deductions',
        'posttax_deductions',
        'employer_benefits',
        'taxable_wages',
      ] as const;
      const footerPrefixes: Record<string, string> = {
        earnings: 'earnings',
        employee_taxes: 'employee taxes',
        pretax_deductions: 'pre tax deductions',
        posttax_deductions: 'post tax deductions',
        employer_benefits: 'employer paid benefits',
      };
      const sectionHeaderNames = new Set([
        'earnings',
        'employee taxes',
        'pre tax deductions',
        'post tax deductions',
        'employer paid benefits',
        'taxable wages',
      ]);

      for (const sec of orderedSections) {
        let sumCur = 0;
        let sumYtd = 0;
        for (const tbl of groupedTables[sec] ?? []) {
          if (!tbl || tbl.length === 0) continue;
          const firstRow = tbl[0] ?? [];
          const colMap = findColumnIndices(firstRow);
          const hasHeaderRow =
            Object.keys(colMap).length > 0 ||
            sectionHeaderNames.has(cleanCell(firstRow[0]).toLowerCase());
          const startRow = hasHeaderRow ? 1 : 0;

          for (const row of tbl.slice(startRow)) {
            const cellsRaw = row ?? [];
            const firstRaw = cellsRaw.length > 0 ? String(cellsRaw[0] ?? '') : '';
            const restEmpty = cellsRaw.slice(1).every((c) => !cleanCell(c));
            const parsedRows: Array<[string, number, number, string]> = [];

            if (firstRaw.includes('\n') || (restEmpty && cleanCell(firstRaw))) {
              for (const sub of firstRaw.split(/\r?\n/)) {
                const subClean = normalizeWs(normalizeCidText(sub));
                if (!subClean) continue;
                const subLow = subClean.toLowerCase();
                if (subLow.startsWith('description ') || subLow === 'description') continue;
                const parsed = extractCurrentYtdFromTextLine(subClean);
                if (parsed) {
                  parsedRows.push([parsed[0], parsed[1], parsed[2], subClean]);
                }
              }
            } else {
              const parsed = extractCurrentYtdFromRow(cellsRaw, colMap);
              if (parsed) {
                const rawLineStr = cellsRaw
                  .map((c) => cleanCell(c))
                  .filter(Boolean)
                  .join(' | ');
                parsedRows.push([parsed[0], parsed[1], parsed[2], rawLineStr]);
              }
            }

            for (const [rawLabel, curCents, ytdCents, rawLineStr] of parsedRows) {
              const lowLbl = rawLabel.toLowerCase();
              const fp = footerPrefixes[sec];
              if (fp && (lowLbl === fp || lowLbl === `total ${fp}`)) {
                sectionFooters[sec] = [curCents, ytdCents];
                continue;
              }

              sumCur += curCents;
              sumYtd += ytdCents;

              const [cat, juris, tFed, tCa, tNy, tFica, expl] = classifyItem(sec, rawLabel);

              if (cat === 'pretax_sec125') {
                pageTotals.sec125_cur += curCents;
                pageTotals.sec125_ytd += ytdCents;
              } else if (cat === 'pretax_hsa') {
                pageTotals.hsa_cur += curCents;
                pageTotals.hsa_ytd += ytdCents;
              } else if (cat === 'pretax_401k') {
                pageTotals.k401_cur += curCents;
                pageTotals.k401_ytd += ytdCents;
              } else if (cat === 'taxable_wages_oasdi') {
                pageTotals.oasdi_wages_cur = curCents;
                pageTotals.oasdi_wages_ytd = ytdCents;
              } else if (cat === 'taxable_wages_fed') {
                pageTotals.fed_wages_cur = curCents;
                pageTotals.fed_wages_ytd = ytdCents;
              } else if (cat === 'taxable_wages_ca') {
                pageTotals.ca_wages_cur = curCents;
                pageTotals.ca_wages_ytd = ytdCents;
              } else if (cat === 'wage_regular' && lowLbl.includes('salary')) {
                pageTotals.salary_cur += curCents;
              } else if (cat === 'withholding_fed') {
                pageTotals.fed_wh_cur += curCents;
              } else if (cat === 'withholding_ca') {
                pageTotals.ca_wh_cur += curCents;
              }

              const scopesToEmit: Array<['period' | 'ytd', number]> = [];
              if (curCents !== 0) scopesToEmit.push(['period', curCents]);
              if (ytdCents !== 0) scopesToEmit.push(['ytd', ytdCents]);

              const itemStateCode = normalizeStateCode(juris);
              if (itemStateCode) {
                detectedStates.add(itemStateCode);
              }

              for (const [scope, amt] of scopesToEmit) {
                const item = createParsedLineItem({
                  pageNumber: pageNum,
                  category: cat,
                  label: rawLabel,
                  rawLine: rawLineStr,
                  amountCents: amt,
                  owner: pageOwner,
                  jurisdiction: juris,
                  stateCode: itemStateCode,
                  taxableFed: tFed,
                  taxableCa: tCa,
                  taxableNy: tNy,
                  taxableFica: tFica,
                  amountScope: scope,
                  statementDate: stmtDate,
                  payPeriodStart: pStart,
                  payPeriodEnd: pEnd,
                  parserTier: 'tier1',
                  confidenceStatus: 'confirmed',
                  explanation: expl,
                  sourceMetadata: { section: sec },
                });
                applyLabelMapping(
                  detectedInstitution ?? 'Workday Employer',
                  rawLabel,
                  item,
                  labelMappings,
                );
                lineItems.push(item);
              }
            }
          }
        }
        sectionSumsCur[sec] = sumCur;
        sectionSumsYtd[sec] = sumYtd;
      }

      // Section sum checks against footer rows
      for (const [sec, [ftCur, ftYtd]] of Object.entries(sectionFooters)) {
        arithmeticChecks.push(
          makeCheck(
            pageNum,
            `${sec}_current_sum`,
            ftCur,
            sectionSumsCur[sec] ?? 0,
            `Page ${pageNum} ${sec} current sum equals footer`,
          ),
        );
        arithmeticChecks.push(
          makeCheck(
            pageNum,
            `${sec}_ytd_sum`,
            ftYtd,
            sectionSumsYtd[sec] ?? 0,
            `Page ${pageNum} ${sec} YTD sum equals footer`,
          ),
        );
      }

      // Summary Net Pay arithmetic check
      if (
        summary['gross pay'] !== undefined &&
        summary['pre tax deductions'] !== undefined &&
        summary['employee taxes'] !== undefined &&
        summary['post tax deductions'] !== undefined &&
        summary['net pay'] !== undefined
      ) {
        const expectedNetCur =
          summary['gross pay'][0] -
          summary['pre tax deductions'][0] -
          summary['employee taxes'][0] -
          summary['post tax deductions'][0];
        arithmeticChecks.push(
          makeCheck(
            pageNum,
            'summary_net_pay_current',
            summary['net pay'][0],
            expectedNetCur,
            `Page ${pageNum} Gross - PreTax - Taxes - PostTax == Net Pay (Current)`,
          ),
        );
      }

      const earningsCur = sectionSumsCur['earnings'] ?? 0;
      const earningsYtd = sectionSumsYtd['earnings'] ?? 0;
      if (pageTotals.oasdi_wages_cur > 0 && earningsCur > 0) {
        const expectedOasdiCur = earningsCur - pageTotals.sec125_cur - pageTotals.hsa_cur;
        arithmeticChecks.push(
          makeCheck(
            pageNum,
            'earnings_minus_sec125_equals_oasdi_wages_current',
            pageTotals.oasdi_wages_cur,
            expectedOasdiCur,
            `Page ${pageNum} Earnings - Section 125/HSA == OASDI Taxable Wages (Current)`,
          ),
        );
      }
      if (pageTotals.oasdi_wages_ytd > 0 && earningsYtd > 0) {
        const expectedOasdiYtd = earningsYtd - pageTotals.sec125_ytd - pageTotals.hsa_ytd;
        arithmeticChecks.push(
          makeCheck(
            pageNum,
            'earnings_minus_sec125_equals_oasdi_wages_ytd',
            pageTotals.oasdi_wages_ytd,
            expectedOasdiYtd,
            `Page ${pageNum} Earnings - Section 125/HSA == OASDI Taxable Wages (YTD)`,
          ),
        );
      }
      if (pageTotals.fed_wages_cur > 0 && pageTotals.oasdi_wages_cur > 0) {
        const expectedFedCur = pageTotals.oasdi_wages_cur - pageTotals.k401_cur;
        arithmeticChecks.push(
          makeCheck(
            pageNum,
            'oasdi_wages_minus_401k_equals_fed_wages_current',
            pageTotals.fed_wages_cur,
            expectedFedCur,
            `Page ${pageNum} OASDI Taxable Wages - 401(k) == Fed Taxable Wages (Current)`,
          ),
        );
      }
      if (pageTotals.fed_wages_ytd > 0 && pageTotals.oasdi_wages_ytd > 0) {
        const expectedFedYtd = pageTotals.oasdi_wages_ytd - pageTotals.k401_ytd;
        arithmeticChecks.push(
          makeCheck(
            pageNum,
            'oasdi_wages_minus_401k_equals_fed_wages_ytd',
            pageTotals.fed_wages_ytd,
            expectedFedYtd,
            `Page ${pageNum} OASDI Taxable Wages - 401(k) == Fed Taxable Wages (YTD)`,
          ),
        );
      }

      const pageKey: [string, number] = [pEnd ?? stmtDate ?? '0001-01-01', pageNum];
      if (
        latestKey === null ||
        pageKey[0] > latestKey[0] ||
        (pageKey[0] === latestKey[0] && pageKey[1] > latestKey[1])
      ) {
        latestKey = pageKey;
        latestSalaryCents = pageTotals.salary_cur;
        latestFedWhCents = pageTotals.fed_wh_cur;
        latestCaWhCents = pageTotals.ca_wh_cur;
      }
    }

    for (const chk of arithmeticChecks) {
      if (!chk.passed) {
        const pageNumber = Number(chk['page_number'] ?? 1);
        const chkName = String(chk['check_name'] ?? chk.check);
        warnings.push({
          code: 'payslip_arithmetic_mismatch',
          severity: 'warning',
          title: `Arithmetic mismatch on page ${pageNumber}: ${chkName}`,
          message: String(chk['message'] ?? ''),
          details: chk,
        });
      }
    }

    const suggestedFilename = buildWorkdayFilename(periods);
    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'payslip',
      docOwner: detectedOwner ?? 'user',
      taxYear: detectedTaxYear,
      institution: detectedInstitution ?? 'Workday Employer',
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems,
      detectedStates: Array.from(detectedStates).sort(),
      metadata: {
        ytd_taxes_available: true,
        pay_frequency: 'semi_monthly',
        regular_salary_cents: latestSalaryCents,
        regular_fed_withholding_cents: latestFedWhCents,
        regular_ca_withholding_cents: latestCaWhCents,
        withholding_elections: allElections,
      },
      warnings,
      arithmeticChecks,
      suggestedFolderCategory: 'Payslips',
      suggestedFilename,
    });
  }
}
