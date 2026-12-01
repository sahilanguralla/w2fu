import type {
  ArithmeticCheck,
  DomainWarning,
  DocumentPageRecord,
  LabelMappingRecord,
  OwnerRole,
} from '../../shared/types.js';
import { inferOwnerFromText } from '../account-registry.js';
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

const AGY_PAY_PERIOD_RE = /\bAGY\/UNIT\s+([A-Z0-9-]+)\s+PAY\s+PERIOD\s+(\d{2}\/\d{2,4})\b/i;
const TAX_YEAR_ISSUE_RE =
  /\bTAX\s+YEAR\s+(\d{2,4})\s+ISSUE\s+DATE\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\b/i;
const ELECTIONS_RE = /^\s*(ST\s+.+?\bFD\s+.+?)\s*$/i;
const FOUR_NUMBERS_RE =
  /^\s*([+-]?[\d,]*\.\d{2}-?)\s+([+-]?[\d,]*\.\d{2}-?)\s+([+-]?[\d,]*\.\d{2}-?)\s+([+-]?[\d,]*\.\d{2}-?)\s*$/;
const SINGLE_NUMBER_RE = /^\s*([+-]?[\d,]*\.\d{2}-?)\s*$/;
const PAIR_RE =
  /((?=[*A-Za-z0-9/&'()-]*[A-Za-z])[*A-Za-z0-9][A-Za-z0-9*/.&'()-]*(?:\s+(?=[A-Za-z0-9*/.&'()-]*[A-Za-z])[A-Za-z0-9*/.&'()-]+)*)\s+([+-]?(?:\d{1,3}(?:,\d{3})+|\d*)?\.\d{2}-?)(?=\s|$)/g;
const AMOUNT_TOKEN_RE = /[+-]?(?:\d{1,3}(?:,\d{3})+|\d*)?\.\d{2}-?/g;

const EARNING_LABELS = new Set([
  'REGULAR',
  'FLEX CASH',
  'COBEN CASH',
  'OVERTIME',
  'LONGEVITY',
  'BONUS',
  'BILINGUAL',
  'DIFFERENTIAL',
  'RETRO',
  'VACATION',
]);

function expandYear(rawYear: string): number {
  const yr = Number(rawYear);
  if (yr < 100) {
    return yr <= 79 ? 2000 + yr : 1900 + yr;
  }
  return yr;
}

function parsePayPeriod(label: string): [string | null, string | null] {
  const slashIdx = label.indexOf('/');
  if (slashIdx === -1) return [null, null];
  const monthStr = label.slice(0, slashIdx);
  const yearStr = label.slice(slashIdx + 1);
  const month = Number(monthStr);
  const year = expandYear(yearStr);
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year)) {
    return [null, null];
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const yrPad = String(year).padStart(4, '0');
  const moPad = String(month).padStart(2, '0');
  const dayPad = String(lastDay).padStart(2, '0');
  return [`${yrPad}-${moPad}-01`, `${yrPad}-${moPad}-${dayPad}`];
}

function classifyCecItem(
  rawLabel: string,
): [string, string, boolean, boolean, boolean, boolean, string] {
  const upper = normalizeWs(rawLabel).toUpperCase();

  if (upper.startsWith('*')) {
    if (
      upper.includes('RETIRE') ||
      upper.includes('SAVINGS') ||
      upper.includes('401') ||
      upper.includes('457')
    ) {
      return [
        'pretax_401k',
        'all',
        false,
        false,
        false,
        true,
        'CalPERS/pre-tax retirement contribution (* prefix): exempt from Federal & CA income tax, subject to FICA.',
      ];
    }
    if (upper.includes('PARKING') || upper.includes('TRANSIT') || upper.includes('COMMUTER')) {
      return [
        'pretax_commuter',
        'all',
        false,
        true,
        false,
        false,
        'Pre-tax commuter/parking benefit (* prefix): exempt from Federal & FICA, but TAXABLE in California (CA non-conformity).',
      ];
    }
    if (upper.includes('HSA')) {
      return [
        'pretax_hsa',
        'all',
        false,
        true,
        false,
        false,
        'Pre-tax HSA contribution (* prefix): exempt from Federal & FICA, but TAXABLE in California (CA non-conformity).',
      ];
    }
    return [
      'pretax_sec125',
      'all',
      false,
      false,
      false,
      false,
      'Section 125 pre-tax health/vision/flex benefit (* prefix): exempt from Federal, CA, and FICA taxes.',
    ];
  }

  if (
    EARNING_LABELS.has(upper) ||
    upper.includes('REGULAR') ||
    upper.includes('FLEX CASH') ||
    upper.includes('COBEN CASH')
  ) {
    return [
      'wage_regular',
      'all',
      true,
      true,
      false,
      true,
      'Taxable California state payroll earning (taxable for Federal, CA, and FICA).',
    ];
  }

  if (upper === 'FEDERAL TAX') {
    return [
      'withholding_fed',
      'federal',
      false,
      false,
      false,
      false,
      'Federal income tax withheld from monthly paycheck.',
    ];
  }
  if (upper === 'FED TAX ADJ') {
    return [
      'withholding_fed_extra',
      'federal',
      false,
      false,
      false,
      false,
      'Extra Federal withholding per W-4 Step 4(c)',
    ];
  }
  if (upper === 'STATE TAX' || upper === 'STATE TAX ADJ') {
    return [
      'withholding_ca',
      'california',
      false,
      false,
      false,
      false,
      'California state income tax withheld from monthly paycheck.',
    ];
  }
  if (upper === 'SOC SEC') {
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
  if (upper === 'MEDICARE') {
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
  if (upper === 'CASDI') {
    return [
      'withholding_casdi',
      'california',
      false,
      false,
      false,
      false,
      'California State Disability Insurance (CASDI) tax withheld.',
    ];
  }

  return [
    'posttax_deduction',
    'all',
    false,
    false,
    false,
    false,
    'Post-tax payroll deduction (union dues / administrative fee; does not reduce Federal, CA, or FICA taxable income).',
  ];
}

function splitEmployerHeaders(upperLine: string): string[] {
  const orderedTokens = [
    'RETIREMNT',
    'RETIREMENT',
    'SOC SEC',
    'HLTH/FLEX',
    'MEDICARE',
    'VISION',
    'LIFE INS',
    'DENTAL',
  ];
  const found: Array<[number, string]> = [];
  for (const tok of orderedTokens) {
    const pos = upperLine.indexOf(tok);
    if (pos !== -1) {
      found.push([pos, tok]);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  if (found.length > 0) {
    return found.map(([, tok]) => tok);
  }
  return upperLine.split(/\s+/).filter(Boolean);
}

function extractEmployerBlock(lines: string[]): Array<[string, number, string]> {
  const items: Array<[string, number, string]> = [];
  const knownHeaders = [
    'RETIREMNT',
    'RETIREMENT',
    'SOC SEC',
    'HLTH/FLEX',
    'MEDICARE',
    'VISION',
    'LIFE INS',
    'DENTAL',
  ];
  let i = 0;
  while (i < lines.length) {
    const line = normalizeWs(lines[i] ?? '');
    const upper = line.toUpperCase();
    if (!line) {
      i += 1;
      continue;
    }

    const inlinePairs = Array.from(line.matchAll(new RegExp(PAIR_RE.source, 'g')));
    if (inlinePairs.length > 0) {
      for (const m of inlinePairs) {
        const lbl = normalizeWs(m[1] ?? '');
        const cents = parseDollarsToCents(m[2] ?? '');
        if (cents !== 0) {
          items.push([`ER ${lbl}`, cents, line]);
        }
      }
      i += 1;
      continue;
    }

    if (knownHeaders.some((h) => upper.includes(h)) && i + 1 < lines.length) {
      const nextLine = normalizeWs(lines[i + 1] ?? '');
      const amounts = nextLine.match(AMOUNT_TOKEN_RE) ?? [];
      if (amounts.length > 0) {
        const labels = splitEmployerHeaders(upper);
        const count = Math.min(labels.length, amounts.length);
        for (let k = 0; k < count; k += 1) {
          const lbl = labels[k]!;
          const amtStr = amounts[k]!;
          const cents = parseDollarsToCents(amtStr);
          if (cents !== 0) {
            items.push([`ER ${lbl}`, cents, `${line} | ${nextLine}`]);
          }
        }
        i += 2;
        continue;
      }
    }
    i += 1;
  }
  return items;
}

function buildCecFilename(periodStart: string | null, taxYear: number | null): string | null {
  if (periodStart === null) return null;
  const startYear = Number(periodStart.slice(0, 4));
  const startMonth = Number(periodStart.slice(5, 7));
  const monthName = MONTH_NAMES[startMonth - 1] ?? '';
  if (!monthName) return null;
  if (taxYear !== null && startYear < taxYear) {
    return `Payslip - ${monthName} (${startYear} Period).pdf`;
  }
  return `Payslip - ${monthName}.pdf`;
}

/** Deterministic fixed-layout text parser for Cal Employee Connect (SCO) monthly payslips. */
export class CalEmployeeConnectPayslipParser implements BaseParser {
  readonly name = 'cal_employee_connect';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const combined = (pages ?? [])
      .map((p) => normalizeCidText(String(p.raw_text ?? '')))
      .join('\n');
    const upper = combined.toUpperCase();
    if (
      upper.includes('CAL EMPLOYEE CONNECT') ||
      (upper.includes('STATE CONTROLLER') && upper.includes('AGY/UNIT'))
    ) {
      return 0.98;
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    _filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const labelMappings = opts?.labelMappings;
    const fullText = (pages ?? [])
      .map((p) => normalizeCidText(String(p.raw_text ?? '')))
      .join('\n');
    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'spouse';

    let agencyUnit = '';
    let payPeriodLabel = '';
    let taxYear: number | null = null;
    let statementDate: string | null = null;
    let electionsRaw = '';

    const agyMatch = AGY_PAY_PERIOD_RE.exec(fullText);
    if (agyMatch && agyMatch[1] && agyMatch[2]) {
      agencyUnit = agyMatch[1].trim();
      payPeriodLabel = agyMatch[2].trim();
    }

    const tyMatch = TAX_YEAR_ISSUE_RE.exec(fullText);
    if (tyMatch && tyMatch[1] && tyMatch[2]) {
      taxYear = expandYear(tyMatch[1]);
      statementDate = parseUsDate(tyMatch[2]);
    }

    const [pStart, pEnd] = parsePayPeriod(payPeriodLabel);
    if (taxYear === null && statementDate !== null) {
      taxYear = Number(statementDate.slice(0, 4));
    }

    const lineItems: ParsedLineItem[] = [];
    const warnings: DomainWarning[] = [];
    const arithmeticChecks: ArithmeticCheck[] = [];

    let grossCents = 0;
    let taxableGrossCents = 0;
    let totalDeductionsCents = 0;
    let netPayCents = 0;
    let ytdGrossCents = 0;
    let pretaxSumCents = 0;
    let hasCasdi = false;

    const safePages = pages ?? [];
    for (let idx = 0; idx < safePages.length; idx += 1) {
      const page = safePages[idx]!;
      const pageNum = Number(page.page_number || idx + 1);
      const lines = normalizeCidText(String(page.raw_text ?? '')).split(/\r?\n/);

      let summaryIdx: number | null = null;
      let erStartIdx: number | null = null;

      for (let liIdx = 0; liIdx < lines.length; liIdx += 1) {
        const stripped = normalizeWs(lines[liIdx] ?? '');
        if (!stripped) continue;

        if (!electionsRaw) {
          const em = ELECTIONS_RE.exec(stripped);
          if (em?.[1]) {
            electionsRaw = normalizeWs(em[1]);
          }
        }

        if (summaryIdx === null) {
          const fourM = FOUR_NUMBERS_RE.exec(stripped);
          if (fourM && fourM[1] && fourM[2] && fourM[3] && fourM[4]) {
            grossCents = parseDollarsToCents(fourM[1]);
            taxableGrossCents = parseDollarsToCents(fourM[2]);
            totalDeductionsCents = parseDollarsToCents(fourM[3]);
            netPayCents = parseDollarsToCents(fourM[4]);
            summaryIdx = liIdx;
            if (liIdx + 1 < lines.length) {
              const nextM = SINGLE_NUMBER_RE.exec(normalizeWs(lines[liIdx + 1] ?? ''));
              if (nextM?.[1]) {
                ytdGrossCents = parseDollarsToCents(nextM[1]);
                summaryIdx = liIdx + 1;
              }
            }
            continue;
          }
        }

        const upperLine = stripped.toUpperCase();
        if (
          erStartIdx === null &&
          (upperLine.includes('EMPLOYER CONTRIBUTIONS') ||
            upperLine.includes('STATE CONTRIBUTIONS') ||
            (upperLine.includes('RETIREMNT') && upperLine.includes('SOC SEC')))
        ) {
          erStartIdx = liIdx;
          break;
        }
      }

      const bodyStart = summaryIdx !== null ? summaryIdx + 1 : 0;
      const bodyEnd = erStartIdx !== null ? erStartIdx : lines.length;

      for (const rawLine of lines.slice(bodyStart, bodyEnd)) {
        const line = normalizeWs(rawLine);
        if (!line) continue;
        if (FOUR_NUMBERS_RE.test(line) || SINGLE_NUMBER_RE.test(line)) continue;
        const pairs = Array.from(line.matchAll(new RegExp(PAIR_RE.source, 'g')));
        if (pairs.length === 0) continue;

        for (const m of pairs) {
          const rawLabel = normalizeWs(m[1] ?? '');
          const amtCents = parseDollarsToCents(m[2] ?? '');
          if (amtCents === 0) continue;

          const [cat, juris, tFed, tCa, tNy, tFica, expl] = classifyCecItem(rawLabel);
          if (
            cat === 'pretax_401k' ||
            cat === 'pretax_sec125' ||
            cat === 'pretax_commuter' ||
            cat === 'pretax_hsa'
          ) {
            pretaxSumCents += amtCents;
          }
          if (cat === 'withholding_casdi') {
            hasCasdi = true;
          }

          const item = createParsedLineItem({
            pageNumber: pageNum,
            category: cat,
            label: rawLabel,
            rawLine: line,
            amountCents: amtCents,
            owner,
            jurisdiction: juris,
            taxableFed: tFed,
            taxableCa: tCa,
            taxableNy: tNy,
            taxableFica: tFica,
            amountScope: 'period',
            statementDate,
            payPeriodStart: pStart,
            payPeriodEnd: pEnd,
            parserTier: 'tier1',
            confidenceStatus: 'confirmed',
            explanation: expl,
            sourceMetadata: {
              agency_unit: agencyUnit,
              pay_period_label: payPeriodLabel,
            },
          });
          applyLabelMapping('Cal Employee Connect', rawLabel, item, labelMappings);
          lineItems.push(item);
        }
      }

      if (erStartIdx !== null) {
        const erItems = extractEmployerBlock(lines.slice(erStartIdx));
        for (const [erLabel, erCents, erRaw] of erItems) {
          const item = createParsedLineItem({
            pageNumber: pageNum,
            category: 'employer_benefit_nontaxable',
            label: erLabel,
            rawLine: erRaw,
            amountCents: erCents,
            owner,
            jurisdiction: 'all',
            taxableFed: false,
            taxableCa: false,
            taxableNy: false,
            taxableFica: false,
            amountScope: 'period',
            statementDate,
            payPeriodStart: pStart,
            payPeriodEnd: pEnd,
            parserTier: 'tier1',
            confidenceStatus: 'confirmed',
            explanation:
              'State of California employer-paid benefit contribution: non-taxable for Federal, CA, and FICA.',
            sourceMetadata: {
              section: 'employer_contributions',
              agency_unit: agencyUnit,
            },
          });
          applyLabelMapping('Cal Employee Connect', erLabel, item, labelMappings);
          lineItems.push(item);
        }
      }
    }

    if (taxableGrossCents > 0) {
      const taxableItem = createParsedLineItem({
        pageNumber: 1,
        category: 'taxable_wages_fed',
        label: 'Taxable Gross (Federal)',
        rawLine: `${(grossCents / 100).toFixed(2)} ${(taxableGrossCents / 100).toFixed(2)} ${(totalDeductionsCents / 100).toFixed(2)} ${(netPayCents / 100).toFixed(2)}`,
        amountCents: taxableGrossCents,
        owner,
        jurisdiction: 'federal',
        taxableFed: true,
        taxableCa: false,
        taxableNy: false,
        taxableFica: false,
        amountScope: 'period',
        statementDate,
        payPeriodStart: pStart,
        payPeriodEnd: pEnd,
        parserTier: 'tier1',
        confidenceStatus: 'confirmed',
        explanation: 'Summary Federal/State Taxable Gross (Gross Pay minus * pre-tax deductions).',
        sourceMetadata: {
          agency_unit: agencyUnit,
          pay_period_label: payPeriodLabel,
        },
      });
      applyLabelMapping(
        'Cal Employee Connect',
        'Taxable Gross (Federal)',
        taxableItem,
        labelMappings,
      );
      lineItems.push(taxableItem);
    }

    if (grossCents > 0) {
      const expectedTaxable = grossCents - pretaxSumCents;
      arithmeticChecks.push({
        page_number: 1,
        check: 'gross_minus_pretax_equals_taxable_gross',
        check_name: 'gross_minus_pretax_equals_taxable_gross',
        expected_cents: taxableGrossCents,
        actual_cents: expectedTaxable,
        diff_cents: expectedTaxable - taxableGrossCents,
        passed: expectedTaxable === taxableGrossCents,
        message: 'Gross Pay minus * pre-tax deductions equals Summary Taxable Gross',
      });

      const expectedNet = grossCents - totalDeductionsCents;
      arithmeticChecks.push({
        page_number: 1,
        check: 'gross_minus_deductions_equals_net_pay',
        check_name: 'gross_minus_deductions_equals_net_pay',
        expected_cents: netPayCents,
        actual_cents: expectedNet,
        diff_cents: expectedNet - netPayCents,
        passed: expectedNet === netPayCents,
        message: 'Gross Pay minus Total Deductions equals Net Pay',
      });
    }

    for (const chk of arithmeticChecks) {
      if (!chk.passed) {
        const chkName = String(chk['check_name'] ?? chk.check);
        warnings.push({
          code: 'payslip_arithmetic_mismatch',
          severity: 'warning',
          title: `Arithmetic mismatch: ${chkName}`,
          message: String(chk['message'] ?? ''),
          details: chk,
        });
      }
    }

    if (agencyUnit && !hasCasdi) {
      warnings.push({
        code: 'casdi_absent',
        severity: 'info',
        title: `CASDI absent for agency unit ${agencyUnit}`,
        message: `Agency unit ${agencyUnit} payslip does not include CASDI withholding (some state bargaining units/appointments are exempt from SDI).`,
        details: {
          agency_unit: agencyUnit,
          pay_period_label: payPeriodLabel,
        },
      });
    }

    const suggestedFilename = buildCecFilename(pStart, taxYear);
    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'payslip',
      docOwner: owner,
      taxYear,
      institution: 'Cal Employee Connect',
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems,
      detectedStates: ['CA'],
      metadata: {
        ytd_taxes_available: false,
        ytd_gross_cents: ytdGrossCents,
        gross_cents: grossCents,
        taxable_gross_cents: taxableGrossCents,
        net_pay_cents: netPayCents,
        pay_period_label: payPeriodLabel,
        agency_unit: agencyUnit,
        pay_frequency: 'monthly',
        withholding_elections: electionsRaw,
        casdi_present: hasCasdi,
      },
      warnings,
      arithmeticChecks,
      suggestedFolderCategory: 'Payslips',
      suggestedFilename,
    });
  }
}
