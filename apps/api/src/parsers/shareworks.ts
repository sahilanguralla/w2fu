import type {
  ArithmeticCheck,
  DomainWarning,
  DocumentPageRecord,
  LabelMappingRecord,
  OwnerRole,
} from '@w2fu/shared';
import { inferOwnerFromText } from '../account-registry.js';
import { Decimal, roundCents } from '../decimal.js';
import {
  type BaseParser,
  type ParsedDocumentResult,
  type ParsedLineItem,
  type ParsedRsuRelease,
  applyLabelMapping,
  createParsedDocumentResult,
  createParsedLineItem,
  normalizeCidText,
  parseDollarsToCents,
  parseUsDate,
} from './base.js';

const MONTH_MAP: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

const PERIOD_RE =
  /For\s+the\s+Period\s+([A-Za-z]+)\s+(\d{1,2})\s*[—–-]\s*([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})/i;
const NUMERIC_PERIOD_RE =
  /For\s+the\s+Period\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\s*[—–-]\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i;
const SUMMARY_PERIOD_RE =
  /Summary\s+Period:\s*(\d{1,2}-[A-Za-z]{3}-\d{4})\s+to\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/i;
const DD_MON_YYYY_RE = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/;
const PLAN_RE = /Plan\s+Number:\s*([A-Za-z0-9-]+)/i;
const ACCT_NUMBER_TOKEN_RE = /Account\s+number:\s*([A-Za-z0-9*-]+)/i;
const ACCT_NUMBER_LAST4_RE =
  /Account\s+number:\s*(?=[A-Za-z0-9*-]*\d)[A-Za-z0-9*-]*?([A-Za-z0-9]{4})\b/i;
const LAST4_RE = /(?:CS)?\*+(\d{4})/;
const YEAR_RE = /\b(20\d{2})\b/;
const SUMMARY_GRANT_ROW_RE =
  /^(.+?)\s+(\d{1,2}-[A-Za-z]{3}-\d{4})\s+([A-Za-z0-9][A-Za-z0-9_-]{2,})\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)(?:\s+([\d,]+(?:\.\d+)?))?(?:\s+\$?([\d,]+\.\d{2})(?:\s*USD)?)?/;

const OPENING_SHARES_RE = /Opening\s+(?:Value|Balance|Shares)[^\n]*?(?<!\$)\b([\d,]+\.\d{3,4})\b/i;
const CLOSING_SHARES_RE = /Closing\s+(?:Value|Balance|Shares)[^\n]*?(?<!\$)\b([\d,]+\.\d{3,4})\b/i;
const SHARE_PRICE_RE = /Share\s+Price[^\d\n]*\$?([\d,]+\.\d{2,4})/i;

const FMV_LINE_4DEC_RE =
  /^\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s+[A-Za-z][A-Za-z\s]{1,25}?\s+[\d,]+\.\d{3}\s+\$?([\d,]+\.\d{4})\b/;
const FMV_LINE_2DEC_RE =
  /^\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s+[A-Za-z][A-Za-z\s]{1,25}?\s+[\d,]+\.\d{3}\s+\$?([\d,]+\.\d{2})\b/;
const RELEASE_LINE1_RE =
  /^\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s+Release\s+([A-Za-z0-9_-]+)\s+([\d,]+\.\d+)\s+(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)\s+(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)\s+(\(?[+-]?\$?[\d,]+\.\d{2}-?\)?)\s*$/;
const RELEASE_LINE2_RE =
  /^\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s+RST\s+\$?([\d,]+\.\d{2,4})\s+(-?[\d,]+\.\d+)\s*$/;
const RELEASE_LINE3_RE = /^\s*(-?[\d,]+\.\d+)\b/;

const MONEY_TOKEN = '(\\(?[+-]?\\$?[\\d,]+\\.\\d{2}-?\\)?)';
const DETAIL_TOTAL_RE = new RegExp(
  `Total\\s+(Short|Long)\\s+Term\\s*[–—-]\\s*(Noncovered|Covered)\\s+Securities\\s+${MONEY_TOKEN}\\s+${MONEY_TOKEN}\\s+${MONEY_TOKEN}`,
  'gi',
);

const STOCK_PLAN_SUPPLEMENT_RE = /\bstock\s+plan\s+transactions?\s+supplement\b/i;
const WASH_SALE_ADJUSTED_TEXT_RES: readonly RegExp[] = [
  /\bwash[\s-]+sale[\s-]+adjusted\b/i,
  /\badjusted\s+for\s+wash[\s-]+sales?\b/i,
  /\bwash[\s-]+sale\s+adjustment\s+(?:statement|summary|report|supplement)\b/i,
  /\bacquired\s+within\s+\d+\s+days\s+of\s+a\s+wash\s+sale\b/i,
  /\bOriginal\s+Adjusted\b[^\n]{0,80}\bAdjusted\s+Cost\b/i,
  STOCK_PLAN_SUPPLEMENT_RE,
];
const WASH_SALE_ADJUSTED_FILENAME_RE =
  /(?:^|[\s._-])wash[\s._-]+sale[\s._-]+adjusted(?:$|[\s._-])/i;

function detectWashSaleAdjustedMarker(fullText: string, filename: string): string | null {
  for (const re of WASH_SALE_ADJUSTED_TEXT_RES) {
    const m = re.exec(fullText);
    if (m?.[0]) {
      return m[0].replace(/\s+/g, ' ').trim();
    }
  }
  const cleanName = filename.replace(/\.pdf$/i, '');
  if (WASH_SALE_ADJUSTED_FILENAME_RE.test(cleanName)) {
    return 'wash-sale-adjusted filename';
  }
  return null;
}

function hasShareworksBrandText(lowered: string): boolean {
  return (
    lowered.includes('www.shareworks.com') ||
    lowered.includes('shareworks') ||
    lowered.includes('morgan stanley capital management') ||
    (lowered.includes('morgan stanley') &&
      (lowered.includes('plan number:') ||
        lowered.includes('stock plan') ||
        lowered.includes('stock option and award activity') ||
        lowered.includes('share units - release')))
  );
}

function isShareworksStockPlanSupplementText(lowered: string): boolean {
  return hasShareworksBrandText(lowered) && STOCK_PLAN_SUPPLEMENT_RE.test(lowered);
}

function buildBlockedWashSaleResult(params: {
  parserName: string;
  parserVersion: string;
  docCategory: 'rsu_statement' | 'form_1099_b';
  owner: OwnerRole;
  taxYear: number | null;
  accountLast4: string;
  planNumber: string;
  marker: string;
}): ParsedDocumentResult {
  const is1099b = params.docCategory === 'form_1099_b';
  const title = is1099b
    ? 'Wash-Sale-Adjusted Shareworks 1099-B / Supplement Blocked'
    : 'Wash-Sale-Adjusted Shareworks RSU Statement Blocked';
  const message = is1099b
    ? 'Detected a wash-sale-adjusted Shareworks 1099-B or Stock Plan Transactions Supplement. Blocked from tax calculations because w2fu computes basis and wash-sale adjustments directly from the original Consolidated Form 1099-B; uploading an adjusted copy risks double-counting wash sales. Upload the original Shareworks Form 1099-B instead.'
    : 'Detected a wash-sale-adjusted Shareworks RSU statement. Blocked from tax calculations to avoid skewed release or basis figures. Upload the original Shareworks RSU statement instead.';

  return createParsedDocumentResult({
    parserName: params.parserName,
    parserVersion: params.parserVersion,
    docCategory: params.docCategory,
    docOwner: params.owner,
    taxYear: params.taxYear,
    institution: 'Shareworks',
    accountLast4: params.accountLast4,
    planNumber: params.planNumber,
    taxWrapper: 'taxable',
    confidence: 0.99,
    parseStatus: 'error',
    lineItems: [],
    rsuReleases: [],
    metadata: {
      blocked_wash_sale_adjusted: true,
      blocked_reason: message,
      wash_sale_adjusted_marker: params.marker,
    },
    warnings: [
      {
        code: 'shareworks_wash_sale_adjusted_blocked',
        severity: 'error',
        title,
        message,
        details: {
          doc_category: params.docCategory,
          matched_marker: params.marker,
        },
      },
    ],
    suggestedFolderCategory: 'Needs Review',
  });
}

function normalizedPages(pages: DocumentPageRecord[]): [number, string][] {
  return pages.map((page, idx) => [
    Number(page.page_number || idx + 1),
    normalizeCidText(String(page.raw_text ?? '')),
  ]);
}

function toDecimalPair(raw: string): [InstanceType<typeof Decimal>, string] | null {
  const cleaned = raw.replaceAll(',', '').trim();
  if (!cleaned) return null;
  try {
    const dec = new Decimal(cleaned);
    if (!dec.isFinite()) return null;
    return [dec, cleaned];
  } catch {
    return null;
  }
}

function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const absDec = new Decimal(Math.abs(cents)).div(100).toFixed(2);
  const [intPart, fracPart] = absDec.split('.');
  const withCommas = (intPart ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}${withCommas}.${fracPart ?? '00'}`;
}

function parseDdMonYyyy(raw: string): string | null {
  const m = DD_MON_YYYY_RE.exec(raw.trim());
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  const day = Number(m[1]);
  const month = MONTH_MAP[m[2].toLowerCase()];
  const year = Number(m[3]);
  if (month === undefined || !Number.isInteger(day) || !Number.isInteger(year)) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function extractAccountLast4(fullText: string): string {
  const tokMatch = ACCT_NUMBER_TOKEN_RE.exec(fullText);
  if (tokMatch?.[1]) {
    const alnum = tokMatch[1].replace(/[^A-Za-z0-9]/g, '');
    if (alnum.length >= 4 && /\d/.test(alnum)) {
      return alnum.slice(-4);
    }
  }
  const fallback = ACCT_NUMBER_LAST4_RE.exec(fullText) ?? LAST4_RE.exec(fullText);
  return fallback?.[1] ?? '';
}

function isShareworksAccountSummaryText(lowered: string): boolean {
  return (
    lowered.includes('account summary') &&
    lowered.includes('summary period:') &&
    (lowered.includes('share units - release') ||
      lowered.includes('rsu - activity') ||
      lowered.includes('summary of share holdings'))
  );
}

function isShareworks1099bText(lowered: string): boolean {
  return (
    lowered.includes('stock plan account') &&
    (lowered.includes('form 1099') || lowered.includes('consolidated tax summary')) &&
    (lowered.includes('shareworks.com') ||
      lowered.includes('morgan stanley capital management') ||
      (lowered.includes('morgan stanley') && lowered.includes('plan number:')))
  );
}

/** Deterministic Tier 1 parser for Morgan Stanley / Shareworks quarterly and YTD RSU statements. */
export class ShareworksQuarterlyParser implements BaseParser {
  readonly name = 'shareworks_quarterly';

  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], filename: string): number {
    const norm = normalizedPages(pages);
    const fullText = norm.map(([, txt]) => txt).join('\n');
    const fullLower = fullText.toLowerCase();
    if (isShareworks1099bText(fullLower) || isShareworksStockPlanSupplementText(fullLower)) {
      return 0.0;
    }
    const isWashAdjusted = detectWashSaleAdjustedMarker(fullText, filename) !== null;
    if (isShareworksAccountSummaryText(fullLower)) {
      return isWashAdjusted ? 0.99 : 0.98;
    }
    const hasMs = fullLower.includes('morgan stanley');
    const hasSw = fullLower.includes('www.shareworks.com') || fullLower.includes('plan number:');
    const hasSection =
      fullLower.includes('stock option and award activity') ||
      fullLower.includes('share purchase and holdings summary') ||
      fullLower.includes('share purchase and holdings');
    if (hasMs && hasSw && hasSection) {
      return isWashAdjusted ? 0.99 : 0.98;
    }
    if (
      isWashAdjusted &&
      hasShareworksBrandText(fullLower) &&
      (fullLower.includes('rsu') ||
        fullLower.includes('restricted stock') ||
        fullLower.includes('account summary') ||
        fullLower.includes('statement'))
    ) {
      return 0.99;
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const labelMappings = opts?.labelMappings;
    const norm = normalizedPages(pages);
    const fullText = norm.map(([, txt]) => txt).join('\n');

    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';

    const planMatch = PLAN_RE.exec(fullText);
    const planNumber = planMatch?.[1] ? planMatch[1].trim() : '';
    const accountLast4 = extractAccountLast4(fullText);

    const washMarker = detectWashSaleAdjustedMarker(fullText, filename);
    if (washMarker !== null) {
      let blockedYear: number | null = null;
      const sumPm = SUMMARY_PERIOD_RE.exec(fullText);
      if (sumPm?.[2]) {
        const endIso = parseDdMonYyyy(sumPm[2]);
        if (endIso) {
          blockedYear = Number(endIso.slice(0, 4));
        }
      }
      if (blockedYear === null) {
        [blockedYear] = this.extractPeriod(fullText);
      }
      return buildBlockedWashSaleResult({
        parserName: this.name,
        parserVersion: this.version,
        docCategory: 'rsu_statement',
        owner,
        taxYear: blockedYear,
        accountLast4,
        planNumber,
        marker: washMarker,
      });
    }

    if (isShareworksAccountSummaryText(fullText.toLowerCase())) {
      return this.parseAccountSummary(
        norm,
        fullText,
        owner,
        accountLast4,
        planNumber,
        labelMappings,
      );
    }

    const [taxYear, quarter, periodEnd] = this.extractPeriod(fullText);
    const [openingShares, closingShares, sharePriceCents] = this.extractPage1Summary(norm);
    const fmvByDate = this.extractPage3Fmvs(norm);
    const [releases, releaseChecks, warnings] = this.extractReleases(norm, fmvByDate);

    const arithmeticChecks: ArithmeticCheck[] = [...releaseChecks];
    if (openingShares !== null && closingShares !== null) {
      let totalNet = new Decimal(0);
      for (const r of releases) {
        totalNet = totalNet.plus(r.netShares);
      }
      const expectedClosing = openingShares[0].plus(totalNet);
      const rollOk = expectedClosing.minus(closingShares[0]).abs().lte('0.001');
      arithmeticChecks.push({
        check: 'shareworks_quarterly_share_rollforward',
        name: 'shareworks_quarterly_share_rollforward',
        passed: rollOk,
        expected: closingShares[1],
        actual: expectedClosing.toString(),
      });
      if (!rollOk) {
        warnings.push({
          code: 'shareworks_rollforward_mismatch',
          severity: 'warning',
          title: 'Shareworks share roll-forward mismatch',
          message: `Opening (${openingShares[1]}) + Net Released (${totalNet.toString()}) = ${expectedClosing.toString()}, expected Closing (${closingShares[1]}).`,
        });
      }
    }

    const lineItems = this.buildLineItems(releases, owner, labelMappings);

    let suggestedFilename: string;
    if (taxYear && quarter) {
      suggestedFilename = `Shareworks - ${taxYear} Q${quarter} Statement.pdf`;
    } else if (periodEnd !== null) {
      suggestedFilename = `Shareworks - ${periodEnd} Statement.pdf`;
    } else {
      suggestedFilename = 'Shareworks - RSU Statement.pdf';
    }

    const fmvPricesSorted: Record<string, number> = {};
    for (const dt of Array.from(fmvByDate.keys()).sort()) {
      fmvPricesSorted[dt] = fmvByDate.get(dt)!;
    }

    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'rsu_statement',
      docOwner: owner,
      taxYear,
      institution: 'Shareworks',
      accountLast4,
      planNumber,
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems,
      rsuReleases: releases,
      metadata: {
        quarter,
        period_end: periodEnd,
        opening_shares: openingShares ? openingShares[1] : null,
        closing_shares: closingShares ? closingShares[1] : null,
        closing_share_price_cents: sharePriceCents,
        fmv_prices_by_date: fmvPricesSorted,
        total_taxes_cents: releases.reduce((acc, r) => acc + r.totalTaxesCents, 0),
      },
      warnings,
      arithmeticChecks,
      suggestedFolderCategory: 'RSU - Shareworks',
      suggestedFilename,
    });
  }

  private extractPeriod(fullText: string): [number | null, number | null, string | null] {
    const m = PERIOD_RE.exec(fullText);
    if (m && m[3] && m[4] && m[5]) {
      const endMonth = MONTH_MAP[m[3].toLowerCase()];
      const taxYear = Number(m[5]);
      const day = Number(m[4]);
      if (endMonth !== undefined) {
        const quarter = Math.floor((endMonth - 1) / 3) + 1;
        const dt = new Date(Date.UTC(taxYear, endMonth - 1, day));
        const isValid =
          dt.getUTCFullYear() === taxYear &&
          dt.getUTCMonth() === endMonth - 1 &&
          dt.getUTCDate() === day;
        const periodEnd = isValid
          ? `${String(taxYear).padStart(4, '0')}-${String(endMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}`
          : null;
        return [taxYear, quarter, periodEnd];
      }
    }

    const mNum = NUMERIC_PERIOD_RE.exec(fullText);
    if (mNum?.[2]) {
      const endDt = parseUsDate(mNum[2]);
      if (endDt !== null) {
        const endYear = Number(endDt.slice(0, 4));
        const endMonth = Number(endDt.slice(5, 7));
        return [endYear, Math.floor((endMonth - 1) / 3) + 1, endDt];
      }
    }

    const ym = YEAR_RE.exec(fullText);
    return [ym?.[1] ? Number(ym[1]) : null, null, null];
  }

  private extractPage1Summary(
    norm: [number, string][],
  ): [
    [InstanceType<typeof Decimal>, string] | null,
    [InstanceType<typeof Decimal>, string] | null,
    number | null,
  ] {
    const p1Text = norm[0]?.[1] ?? '';
    const om = OPENING_SHARES_RE.exec(p1Text);
    const cm = CLOSING_SHARES_RE.exec(p1Text);
    const pm = SHARE_PRICE_RE.exec(p1Text);
    const opening = om?.[1] ? toDecimalPair(om[1]) : null;
    const closing = cm?.[1] ? toDecimalPair(cm[1]) : null;
    const priceCents = pm?.[1] ? parseDollarsToCents(pm[1]) : null;
    return [opening, closing, priceCents];
  }

  private extractPage3Fmvs(norm: [number, string][]): Map<string, number> {
    const fmvs = new Map<string, number>();
    for (const [, txt] of norm) {
      if (!txt.toLowerCase().includes('share purchase and holdings')) continue;
      for (const line of txt.split(/\r?\n/)) {
        const m = FMV_LINE_4DEC_RE.exec(line) ?? FMV_LINE_2DEC_RE.exec(line);
        if (!m || !m[1] || !m[2]) continue;
        const dt = parseUsDate(m[1]);
        if (dt !== null) {
          fmvs.set(dt, parseDollarsToCents(m[2]));
        }
      }
    }
    return fmvs;
  }

  private extractReleases(
    norm: [number, string][],
    fmvByDate: Map<string, number>,
  ): [ParsedRsuRelease[], ArithmeticCheck[], DomainWarning[]] {
    const releases: ParsedRsuRelease[] = [];
    const checks: ArithmeticCheck[] = [];
    const warnings: DomainWarning[] = [];
    let inActivity = false;

    for (const [pnum, txt] of norm) {
      if (txt.toLowerCase().includes('stock option and award activity')) {
        inActivity = true;
      }
      if (!inActivity) continue;

      const lines = txt
        .split(/\r?\n/)
        .map((ln) => ln.trim())
        .filter(Boolean);
      let idx = 0;
      while (idx < lines.length) {
        const m1 = RELEASE_LINE1_RE.exec(lines[idx]!);
        if (!m1) {
          idx += 1;
          continue;
        }
        if (idx + 2 >= lines.length) break;
        const m2 = RELEASE_LINE2_RE.exec(lines[idx + 1]!);
        const m3 = RELEASE_LINE3_RE.exec(lines[idx + 2]!);
        if (!m2 || !m3) {
          idx += 1;
          continue;
        }

        const vestDt = parseUsDate(m1[1] ?? '');
        const settlementDt = parseUsDate(m2[1] ?? '');
        const grantLabel = m1[2] ?? '';
        const grossPair = toDecimalPair(m1[3] ?? '') ?? [new Decimal(0), '0'];
        const grossProceedsCents = Math.abs(parseDollarsToCents(m1[4] ?? '0'));
        const totalTaxesCents = Math.abs(parseDollarsToCents(m1[5] ?? '0'));
        const salePriceCents = parseDollarsToCents(m2[2] ?? '0');
        const taxPairRaw = toDecimalPair(m2[3] ?? '') ?? [new Decimal(0), '0'];
        const taxSoldDec = taxPairRaw[0].abs();
        const taxSoldStr = taxPairRaw[1].startsWith('-') ? taxPairRaw[1].slice(1) : taxPairRaw[1];
        const netPairRaw = toDecimalPair(m3[1] ?? '') ?? [new Decimal(0), '0'];
        const netDec = netPairRaw[0].abs();
        const netStr = netPairRaw[1].startsWith('-') ? netPairRaw[1].slice(1) : netPairRaw[1];

        if (vestDt !== null) {
          const vestFmvCents = fmvByDate.get(vestDt) ?? null;
          releases.push({
            grantLabel,
            vestDate: vestDt,
            settlementDate: settlementDt,
            grossShares: grossPair[1],
            taxSharesSold: taxSoldStr,
            netShares: netStr,
            vestFmvCents,
            salePriceCents,
            grossProceedsCents,
            totalTaxesCents,
            pageNumber: pnum,
          });
          const shareSum = taxSoldDec.plus(netDec);
          const ok = shareSum.minus(grossPair[0]).abs().lte('0.001');
          const checkName = `release_shares_${grantLabel}_${vestDt}`;
          checks.push({
            check: checkName,
            name: checkName,
            passed: ok,
            expected: grossPair[1],
            actual: shareSum.toString(),
          });
          if (!ok) {
            warnings.push({
              code: 'shareworks_release_share_mismatch',
              severity: 'warning',
              title: `Release share mismatch (${grantLabel} on ${vestDt})`,
              message: `Tax shares (${taxSoldStr}) + net shares (${netStr}) = ${shareSum.toString()}, expected gross shares (${grossPair[1]}).`,
            });
          }
        }
        idx += 3;
      }
    }

    return [releases, checks, warnings];
  }

  private buildLineItems(
    releases: ParsedRsuRelease[],
    owner: OwnerRole,
    labelMappings?: LabelMappingRecord[] | null,
  ): ParsedLineItem[] {
    const grouped = new Map<string, ParsedRsuRelease[]>();
    for (const rel of releases) {
      const list = grouped.get(rel.vestDate);
      if (list) list.push(rel);
      else grouped.set(rel.vestDate, [rel]);
    }

    const items: ParsedLineItem[] = [];
    for (const vestDt of Array.from(grouped.keys()).sort()) {
      const rels = grouped.get(vestDt)!;
      let incomeCents = 0;
      let usedFmv = false;
      let totalGross = new Decimal(0);
      let totalTaxes = 0;
      const grants: string[] = [];

      for (const r of rels) {
        const grossDec = new Decimal(r.grossShares);
        totalGross = totalGross.plus(grossDec);
        totalTaxes += r.totalTaxesCents;
        grants.push(r.grantLabel);
        if (r.vestFmvCents !== null) {
          usedFmv = true;
          incomeCents += roundCents(grossDec.mul(r.vestFmvCents));
        } else {
          incomeCents += r.grossProceedsCents;
        }
      }

      const firstRel = rels[0]!;
      const pageNum = firstRel.pageNumber;
      const incItem = createParsedLineItem({
        pageNumber: pageNum,
        category: 'rsu_income',
        label: `RSU Vest Income (${vestDt})`,
        rawLine: `${vestDt} Release ${grants.join(', ')} ${totalGross.toString()} shares`,
        amountCents: incomeCents,
        owner,
        jurisdiction: 'all',
        taxableFed: true,
        taxableCa: true,
        taxableNy: false,
        taxableFica: false,
        amountScope: 'period',
        statementDate: vestDt,
        explanation:
          'RSU vest FMV is ordinary W-2 wage income; multi-state nonresident allocation is computed per grant by the RSU engine and reconciled against employer payslips/W-2 to prevent double counting.',
        sourceMetadata: {
          vest_date: vestDt,
          grants,
          gross_shares: totalGross.toString(),
          vest_fmv_cents: firstRel.vestFmvCents,
          used_page3_fmv: usedFmv,
        },
      });
      items.push(applyLabelMapping('Shareworks', incItem.label, incItem, labelMappings));

      const whItem = createParsedLineItem({
        pageNumber: pageNum,
        category: 'rsu_withholding_total',
        label: `RSU Sell-to-Cover Withholding (${vestDt})`,
        rawLine: `${vestDt} Total Taxes $${formatCents(totalTaxes)}`,
        amountCents: totalTaxes,
        owner,
        jurisdiction: 'all',
        taxableFed: false,
        taxableCa: false,
        taxableNy: false,
        taxableFica: false,
        amountScope: 'period',
        statementDate: vestDt,
        explanation:
          'Combined Federal/State/FICA sell-to-cover tax withholding from Shareworks; reconciled against employer payslips/W-2 so withholding is never double-counted.',
        sourceMetadata: {
          vest_date: vestDt,
          grants,
        },
      });
      items.push(applyLabelMapping('Shareworks', whItem.label, whItem, labelMappings));
    }
    return items;
  }

  private parseAccountSummary(
    norm: [number, string][],
    fullText: string,
    owner: OwnerRole,
    accountLast4: string,
    planNumber: string,
    labelMappings?: LabelMappingRecord[] | null,
  ): ParsedDocumentResult {
    let periodStart: string | null = null;
    let periodEnd: string | null = null;
    let taxYear: number | null = null;

    const pm = SUMMARY_PERIOD_RE.exec(fullText);
    if (pm?.[1] && pm?.[2]) {
      periodStart = parseDdMonYyyy(pm[1]);
      periodEnd = parseDdMonYyyy(pm[2]);
      if (periodEnd) {
        taxYear = Number(periodEnd.slice(0, 4));
      }
    }
    if (taxYear === null) {
      const ym = YEAR_RE.exec(fullText);
      taxYear = ym?.[1] ? Number(ym[1]) : null;
    }

    interface GrantSummaryEntry {
      grantNo: string;
      grantDate: string;
      granted: number;
      released: number;
      unvestedStr: string;
      unvestedDec: InstanceType<typeof Decimal>;
      unvestedValueCents: number | null;
    }
    const grantsByDate = new Map<string, GrantSummaryEntry[]>();
    const unvestedGrants: {
      grant_label: string;
      grant_date: string;
      unvested_shares: string;
      unvested_value_cents: number | null;
    }[] = [];
    const page1Text = norm[0]?.[1] ?? '';
    for (const rawLine of page1Text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const gm = SUMMARY_GRANT_ROW_RE.exec(line);
      if (!gm || !gm[2] || !gm[3] || !gm[4] || !gm[5] || !gm[7]) continue;
      const grantDateIso = parseDdMonYyyy(gm[2]);
      if (!grantDateIso) continue;
      const unvestedPair = toDecimalPair(gm[7]);
      const unvestedDec = unvestedPair ? unvestedPair[0] : new Decimal(0);
      const unvestedStr = unvestedPair ? unvestedPair[1] : '0';
      let unvestedValueCents: number | null = null;
      if (gm[9]) {
        try {
          unvestedValueCents = Math.abs(parseDollarsToCents(gm[9]));
        } catch {
          unvestedValueCents = null;
        }
      }
      const entry: GrantSummaryEntry = {
        grantNo: gm[3].trim(),
        grantDate: grantDateIso,
        granted: Number(gm[4].replaceAll(',', '')),
        released: Number(gm[5].replaceAll(',', '')),
        unvestedStr,
        unvestedDec,
        unvestedValueCents,
      };
      const existing = grantsByDate.get(grantDateIso);
      if (existing) existing.push(entry);
      else grantsByDate.set(grantDateIso, [entry]);
      if (unvestedDec.gt(0)) {
        unvestedGrants.push({
          grant_label: entry.grantNo,
          grant_date: entry.grantDate,
          unvested_shares: entry.unvestedStr,
          unvested_value_cents: entry.unvestedValueCents,
        });
      }
    }
    for (const list of grantsByDate.values()) {
      list.sort(
        (a, b) =>
          a.granted - b.granted || a.released - b.released || a.grantNo.localeCompare(b.grantNo),
      );
    }

    // Concatenate pages while tracking page start offsets so split release blocks keep their start page number.
    const pageOffsets: { offset: number; pageNum: number }[] = [];
    const chunks: string[] = [];
    let cursor = 0;
    for (const [pnum, txt] of norm) {
      pageOffsets.push({ offset: cursor, pageNum: pnum });
      chunks.push(txt);
      cursor += txt.length + 1;
    }
    const joined = chunks.join('\n');
    const pageForOffset = (offset: number): number => {
      let pageNum = norm[0]?.[0] ?? 1;
      for (const po of pageOffsets) {
        if (po.offset <= offset) pageNum = po.pageNum;
        else break;
      }
      return pageNum;
    };

    interface RawSummaryRelease {
      grantName: string;
      grantDate: string;
      vestDate: string;
      settlementDate: string | null;
      grossShares: string;
      grossDec: InstanceType<typeof Decimal>;
      taxSharesSold: string;
      taxSoldDec: InstanceType<typeof Decimal>;
      netShares: string;
      netDec: InstanceType<typeof Decimal>;
      vestFmvCents: number;
      salePriceCents: number;
      grossProceedsCents: number;
      totalTaxesCents: number;
      pageNumber: number;
      grantLabel: string;
    }

    const rawReleases: RawSummaryRelease[] = [];
    const headerMatches = Array.from(joined.matchAll(/Share\s+Units\s*-\s*Release\s*\([^)]*\)/gi));
    for (let i = 0; i < headerMatches.length; i += 1) {
      const start = headerMatches[i]!.index ?? 0;
      const nextStart =
        i + 1 < headerMatches.length
          ? (headerMatches[i + 1]!.index ?? joined.length)
          : joined.length;
      let block = joined.slice(start, nextStart);
      const stopIdx = block.search(
        /\bSummary\s+of\s+(?:Share\s+Holdings|Employee\s+Share\s+Purchase\s+Plan)\b/i,
      );
      if (stopIdx > 0) {
        block = block.slice(0, stopIdx);
      }

      const gn = /Grant\s+Name:\s*(.+?)\s+Settlement\s+Date:\s*(\d{1,2}-[A-Za-z]{3}-\d{4})/i.exec(
        block,
      );
      const gd = /Grant\s+Date:\s*(\d{1,2}-[A-Za-z]{3}-\d{4})/i.exec(block);
      const rp = /Release\s+Price:\s*\$([\d,]+\.\d{2,4})\s+USD/i.exec(block);
      const sp = /Sale\s+Price:\s*\$([\d,]+\.\d{2,4})\s+USD/i.exec(block);
      const qr = /Quantity\s+Released:\s*([\d,]+(?:\.\d+)?)/i.exec(block);
      const sold = /Number\s+of\s+Restricted\s+Awards\s+Sold:\s*([\d,]+(?:\.\d+)?)/i.exec(block);
      const disb = /Number\s+of\s+Restricted\s+Awards\s+Disbursed:\s*([\d,]+(?:\.\d+)?)/i.exec(
        block,
      );
      const rd = /Release\s+Date:\s*(\d{1,2}-[A-Za-z]{3}-\d{4})/i.exec(block);
      const grv = /Gross\s+Release\s+Value:\s*\$([\d,]+\.\d{2})\s+USD/i.exec(block);
      const tv = /Total\s+Value:\s*\$([\d,]+\.\d{2})\s+USD/i.exec(block);

      if (!gn || !gd || !rp || !sp || !qr || !sold || !disb || !rd || !grv || !tv) {
        continue;
      }
      const vestDate = parseDdMonYyyy(rd[1]!);
      const grantDate = parseDdMonYyyy(gd[1]!);
      const settlementDate = parseDdMonYyyy(gn[2]!);
      const grossPair = toDecimalPair(qr[1]!);
      const soldPair = toDecimalPair(sold[1]!);
      const netPair = toDecimalPair(disb[1]!);
      if (!vestDate || !grantDate || !grossPair || !soldPair || !netPair) {
        continue;
      }

      rawReleases.push({
        grantName: gn[1]!.trim(),
        grantDate,
        vestDate,
        settlementDate,
        grossShares: grossPair[1],
        grossDec: grossPair[0],
        taxSharesSold: soldPair[1],
        taxSoldDec: soldPair[0].abs(),
        netShares: netPair[1],
        netDec: netPair[0].abs(),
        vestFmvCents: parseDollarsToCents(rp[1]!),
        salePriceCents: parseDollarsToCents(sp[1]!),
        grossProceedsCents: Math.abs(parseDollarsToCents(grv[1]!)),
        totalTaxesCents: Math.abs(parseDollarsToCents(tv[1]!)),
        pageNumber: pageForOffset(start),
        grantLabel: gn[1]!.trim(),
      });
    }

    // Resolve Grant No. labels for same-date grants using Page 1 grant sizes + multi-vest share distributions.
    const byGrantDateAndVest = new Map<string, Map<string, RawSummaryRelease[]>>();
    for (const rel of rawReleases) {
      let vestMap = byGrantDateAndVest.get(rel.grantDate);
      if (!vestMap) {
        vestMap = new Map();
        byGrantDateAndVest.set(rel.grantDate, vestMap);
      }
      const list = vestMap.get(rel.vestDate);
      if (list) list.push(rel);
      else vestMap.set(rel.vestDate, [rel]);
    }

    for (const [gDate, vestMap] of byGrantDateAndVest.entries()) {
      const candidates = grantsByDate.get(gDate) ?? [];
      if (candidates.length === 0) continue;
      if (candidates.length === 1) {
        for (const list of vestMap.values()) {
          for (const rel of list) rel.grantLabel = candidates[0]!.grantNo;
        }
        continue;
      }

      const learnedShares = new Map<string, number[]>();
      const unresolvedDates: RawSummaryRelease[][] = [];
      for (const list of vestMap.values()) {
        if (list.length === candidates.length) {
          const sortedRels = [...list].sort((a, b) => a.grossDec.cmp(b.grossDec));
          for (let idx = 0; idx < candidates.length; idx += 1) {
            const { grantNo } = candidates[idx]!;
            const rel = sortedRels[idx]!;
            rel.grantLabel = grantNo;
            const samples = learnedShares.get(grantNo);
            const val = rel.grossDec.toNumber();
            if (samples) samples.push(val);
            else learnedShares.set(grantNo, [val]);
          }
        } else {
          unresolvedDates.push(list);
        }
      }

      const typicalByGrant = new Map<string, number>();
      for (const c of candidates) {
        const samples = learnedShares.get(c.grantNo);
        if (samples && samples.length > 0) {
          const avg = samples.reduce((acc, v) => acc + v, 0) / samples.length;
          typicalByGrant.set(c.grantNo, avg);
        } else {
          typicalByGrant.set(c.grantNo, c.granted / 48);
        }
      }

      for (const list of unresolvedDates) {
        const used = new Set<string>();
        const sortedRels = [...list].sort((a, b) => a.grossDec.cmp(b.grossDec));
        for (const rel of sortedRels) {
          const qty = rel.grossDec.toNumber();
          let bestGrant = candidates[0]!.grantNo;
          let bestDist = Number.POSITIVE_INFINITY;
          for (const c of candidates) {
            if (used.has(c.grantNo)) continue;
            const dist = Math.abs(qty - (typicalByGrant.get(c.grantNo) ?? 0));
            if (dist < bestDist) {
              bestDist = dist;
              bestGrant = c.grantNo;
            }
          }
          used.add(bestGrant);
          rel.grantLabel = bestGrant;
        }
      }
    }

    const releases: ParsedRsuRelease[] = [];
    const arithmeticChecks: ArithmeticCheck[] = [];
    const warnings: DomainWarning[] = [];

    for (const rel of rawReleases) {
      releases.push({
        grantLabel: rel.grantLabel,
        vestDate: rel.vestDate,
        settlementDate: rel.settlementDate,
        grossShares: rel.grossShares,
        taxSharesSold: rel.taxSharesSold,
        netShares: rel.netShares,
        vestFmvCents: rel.vestFmvCents,
        salePriceCents: rel.salePriceCents,
        grossProceedsCents: rel.grossProceedsCents,
        totalTaxesCents: rel.totalTaxesCents,
        pageNumber: rel.pageNumber,
      });

      const shareSum = rel.taxSoldDec.plus(rel.netDec);
      const shareOk = shareSum.minus(rel.grossDec).abs().lte('0.001');
      const shareCheckName = `release_shares_${rel.grantLabel}_${rel.vestDate}`;
      arithmeticChecks.push({
        check: shareCheckName,
        name: shareCheckName,
        passed: shareOk,
        expected: rel.grossShares,
        actual: shareSum.toString(),
      });
      if (!shareOk) {
        warnings.push({
          code: 'shareworks_release_share_mismatch',
          severity: 'warning',
          title: `Release share mismatch (${rel.grantLabel} on ${rel.vestDate})`,
          message: `Tax shares (${rel.taxSharesSold}) + net shares (${rel.netShares}) = ${shareSum.toString()}, expected gross shares (${rel.grossShares}).`,
        });
      }

      const expectedGrossCents = roundCents(rel.grossDec.mul(rel.vestFmvCents));
      const grossOk = Math.abs(expectedGrossCents - rel.grossProceedsCents) <= 1;
      const grossCheckName = `release_gross_${rel.grantLabel}_${rel.vestDate}`;
      arithmeticChecks.push({
        check: grossCheckName,
        name: grossCheckName,
        passed: grossOk,
        expected: rel.grossProceedsCents,
        actual: expectedGrossCents,
      });
      if (!grossOk) {
        warnings.push({
          code: 'shareworks_release_gross_mismatch',
          severity: 'warning',
          title: `Release gross value mismatch (${rel.grantLabel} on ${rel.vestDate})`,
          message: `Gross shares (${rel.grossShares}) x Release Price (${rel.vestFmvCents}c) = ${expectedGrossCents}c, expected Gross Release Value (${rel.grossProceedsCents}c).`,
        });
      }
    }

    const lineItems = this.buildLineItems(releases, owner, labelMappings);
    const suggestedFilename = periodEnd
      ? `Shareworks - ${periodEnd} Statement.pdf`
      : 'Shareworks - RSU Statement.pdf';

    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'rsu_statement',
      docOwner: owner,
      taxYear,
      institution: 'Shareworks',
      accountLast4,
      planNumber,
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems,
      rsuReleases: releases,
      metadata: {
        statement_format: 'account_summary',
        period_start: periodStart,
        period_end: periodEnd,
        total_taxes_cents: releases.reduce((acc, r) => acc + r.totalTaxesCents, 0),
        release_count: releases.length,
        unvested_grants: unvestedGrants,
        has_unvested_rsu_grants: unvestedGrants.length > 0,
      },
      warnings,
      arithmeticChecks,
      suggestedFolderCategory: 'RSU - Shareworks',
      suggestedFilename,
    });
  }
}

/** Deterministic Tier 1 parser for Shareworks Stock Plan Form 1099-B / Consolidated Tax Summary. */
export class Shareworks1099BParser implements BaseParser {
  readonly name = 'shareworks_1099b';

  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], filename: string): number {
    const norm = normalizedPages(pages);
    const fullText = norm.map(([, txt]) => txt).join('\n');
    const fullLower = fullText.toLowerCase();
    if (isShareworksStockPlanSupplementText(fullLower)) {
      return 0.99;
    }
    if (isShareworks1099bText(fullLower)) {
      return detectWashSaleAdjustedMarker(fullText, filename) !== null ? 0.99 : 0.98;
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const labelMappings = opts?.labelMappings;
    const norm = normalizedPages(pages);
    const fullText = norm.map(([, txt]) => txt).join('\n');

    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';
    const planMatch = PLAN_RE.exec(fullText);
    const planNumber = planMatch?.[1] ? planMatch[1].trim() : '';
    const last4Match = ACCT_NUMBER_LAST4_RE.exec(fullText) ?? LAST4_RE.exec(fullText);
    const accountLast4 = last4Match?.[1] ?? '';

    const ym =
      /(?:20\d{2})\s+(?:FORM\s+1099|STOCK\s+PLAN\s+TRANSACTIONS?\s+SUPPLEMENT)|TAX\s+YEAR\s+(20\d{2})/i.exec(
        fullText,
      );
    let taxYear: number | null = null;
    if (ym) {
      if (ym[1]) {
        taxYear = Number(ym[1]);
      } else {
        const inner = /20\d{2}/.exec(ym[0]);
        taxYear = inner ? Number(inner[0]) : null;
      }
    } else {
      const yAny = /(?<!\*)\b(20\d{2})\b/.exec(fullText);
      taxYear = yAny?.[1] ? Number(yAny[1]) : null;
    }

    const washMarker = detectWashSaleAdjustedMarker(fullText, filename);
    if (washMarker !== null) {
      return buildBlockedWashSaleResult({
        parserName: this.name,
        parserVersion: this.version,
        docCategory: 'form_1099_b',
        owner,
        taxYear,
        accountLast4,
        planNumber,
        marker: washMarker,
      });
    }

    const [summaryPage, summaryText] = this.findSummaryPage(norm);
    const divSummary = this.parse1099divSummary(summaryText);
    const bSummary = this.parse1099bSummary(summaryText);
    const detailTotals = this.parseDetailTotals(norm);

    const stProc = detailTotals.short.proceeds;
    const stBasis = detailTotals.short.basis;
    const stWash = detailTotals.short.wash;
    const stIrsBasis = detailTotals.short.irs_basis;
    const stGain = stProc - stBasis + stWash;

    const ltProc = detailTotals.long.proceeds;
    const ltBasis = detailTotals.long.basis;
    const ltWash = detailTotals.long.wash;
    const ltIrsBasis = detailTotals.long.irs_basis;
    const ltGain = ltProc - ltBasis + ltWash;

    const totalProc = stProc + ltProc;
    const totalBasis = stBasis + ltBasis;
    const totalWash = stWash + ltWash;
    const totalGain = stGain + ltGain;

    const arithmeticChecks: ArithmeticCheck[] = [];
    const warnings: DomainWarning[] = [];

    if (bSummary['1d_proceeds'] !== undefined) {
      const expected = bSummary['1d_proceeds'];
      const okProc = totalProc === expected;
      arithmeticChecks.push({
        check: 'shareworks_1099b_proceeds_crosscheck',
        name: 'shareworks_1099b_proceeds_crosscheck',
        passed: okProc,
        expected,
        actual: totalProc,
      });
      if (!okProc) {
        warnings.push({
          code: 'shareworks_1099b_proceeds_mismatch',
          severity: 'warning',
          title: 'Shareworks 1099-B proceeds mismatch',
          message: `Detail proceeds (${totalProc}) != Summary Box 1d (${expected}).`,
        });
      }
    }

    if (bSummary['1g_wash'] !== undefined) {
      const expected = bSummary['1g_wash'];
      const okWash = totalWash === expected;
      arithmeticChecks.push({
        check: 'shareworks_1099b_wash_crosscheck',
        name: 'shareworks_1099b_wash_crosscheck',
        passed: okWash,
        expected,
        actual: totalWash,
      });
      if (!okWash) {
        warnings.push({
          code: 'shareworks_1099b_wash_mismatch',
          severity: 'warning',
          title: 'Shareworks 1099-B wash sale mismatch',
          message: `Detail wash sales (${totalWash}) != Summary Box 1g (${expected}).`,
        });
      }
    }

    const hasNoncovered =
      detailTotals.short.has_noncovered ||
      detailTotals.long.has_noncovered ||
      (bSummary.noncovered_securities ?? 0) > 0 ||
      (bSummary['1e_covered_basis'] === 0 && totalProc > 0);

    const trapMsg =
      'Shareworks reports $0.00 IRS covered basis (Box 1e) for noncovered RSU/ESPP sales. Using supplemental informational cost basis + wash sales (Form 8949 Box B/E, adjustment code B) instead of $0.00 to prevent double taxation on already-taxed W-2 vest income.';

    if (hasNoncovered) {
      warnings.push({
        code: 'noncovered_1099b_trap',
        severity: 'warning',
        title: 'Noncovered 1099-B $0.00 IRS Basis Trap',
        message: trapMsg,
        details: {
          proceeds_cents: totalProc,
          informational_basis_cents: totalBasis,
          wash_sale_cents: totalWash,
          adjusted_gain_cents: totalGain,
        },
      });
    }

    const lineItems: ParsedLineItem[] = [];
    const detailPage = detailTotals.page_number ?? summaryPage;

    if (stProc > 0 || stBasis > 0 || stWash > 0) {
      const stItem = createParsedLineItem({
        pageNumber: detailPage,
        category: 'cap_gain_short_term',
        label: 'Shareworks 1099-B Short-Term Gain/(Loss)',
        rawLine: `Short-Term Proceeds $${formatCents(stProc)} - Basis $${formatCents(stBasis)} + Wash $${formatCents(stWash)} = $${formatCents(stGain)}`,
        amountCents: stGain,
        owner,
        jurisdiction: 'all',
        taxableFed: true,
        taxableCa: true,
        taxableNy: false,
        taxableFica: false,
        amountScope: 'annual',
        explanation:
          'Adjusted short-term capital gain/loss computed as Proceeds - Informational Basis + Disallowed Wash Sales (Form 8949 Box B adjustment code B).',
        sourceMetadata: {
          proceeds_cents: stProc,
          informational_basis_cents: stBasis,
          wash_sale_cents: stWash,
          irs_reported_basis_cents: stIrsBasis,
        },
      });
      lineItems.push(applyLabelMapping('Shareworks', stItem.label, stItem, labelMappings));
    }

    if (ltProc > 0 || ltBasis > 0 || ltWash > 0) {
      const ltItem = createParsedLineItem({
        pageNumber: detailPage,
        category: 'cap_gain_long_term',
        label: 'Shareworks 1099-B Long-Term Gain/(Loss)',
        rawLine: `Long-Term Proceeds $${formatCents(ltProc)} - Basis $${formatCents(ltBasis)} + Wash $${formatCents(ltWash)} = $${formatCents(ltGain)}`,
        amountCents: ltGain,
        owner,
        jurisdiction: 'all',
        taxableFed: true,
        taxableCa: true,
        taxableNy: false,
        taxableFica: false,
        amountScope: 'annual',
        explanation:
          'Adjusted long-term capital gain/loss computed as Proceeds - Informational Basis + Disallowed Wash Sales (Form 8949 Box E adjustment code B); preferential rates Fed, ordinary in CA.',
        sourceMetadata: {
          proceeds_cents: ltProc,
          informational_basis_cents: ltBasis,
          wash_sale_cents: ltWash,
          irs_reported_basis_cents: ltIrsBasis,
        },
      });
      lineItems.push(applyLabelMapping('Shareworks', ltItem.label, ltItem, labelMappings));
    }

    const divSpecs: [
      string,
      string,
      string,
      boolean,
      boolean,
      'annual' | 'informational',
      string,
    ][] = [
      [
        '1a',
        'dividend_ordinary',
        '1099-DIV Ordinary Dividends (Box 1a)',
        true,
        true,
        'annual',
        'Ordinary dividends from Shareworks 1099-DIV summary.',
      ],
      [
        '1b',
        'dividend_qualified',
        '1099-DIV Qualified Dividends (Box 1b)',
        true,
        true,
        'informational',
        'Qualified subset of Box 1a ordinary dividends (preferential Federal rate).',
      ],
      [
        '2a',
        'cap_gain_distrib',
        '1099-DIV Capital Gain Distributions (Box 2a)',
        true,
        true,
        'annual',
        'Long-term capital gain distributions.',
      ],
      [
        '4',
        'withholding_fed',
        '1099-DIV Federal Tax Withheld (Box 4)',
        false,
        false,
        'annual',
        'Federal income tax withheld on dividends.',
      ],
      [
        '7',
        'foreign_tax_paid',
        '1099-DIV Foreign Tax Paid (Box 7)',
        false,
        false,
        'annual',
        'Foreign tax paid eligible for Foreign Tax Credit.',
      ],
    ];
    for (const [boxKey, cat, lbl, tfed, tca, scope, expl] of divSpecs) {
      const amt = divSummary[boxKey] ?? 0;
      if (amt > 0) {
        const item = createParsedLineItem({
          pageNumber: summaryPage,
          category: cat,
          label: lbl,
          rawLine: `1099-DIV Box ${boxKey}: $${formatCents(amt)}`,
          amountCents: amt,
          owner,
          jurisdiction: 'all',
          taxableFed: tfed,
          taxableCa: tca,
          taxableNy: false,
          taxableFica: false,
          amountScope: scope,
          explanation: expl,
        });
        lineItems.push(applyLabelMapping('Shareworks', item.label, item, labelMappings));
      }
    }

    const bWh = bSummary['4_fed_withheld'] ?? 0;
    if (bWh > 0) {
      const whItem = createParsedLineItem({
        pageNumber: summaryPage,
        category: 'withholding_fed',
        label: '1099-B Federal Tax Withheld (Box 4)',
        rawLine: `1099-B Box 4 Federal Income Tax Withheld: $${formatCents(bWh)}`,
        amountCents: bWh,
        owner,
        jurisdiction: 'fed',
        taxableFed: false,
        taxableCa: false,
        taxableNy: false,
        taxableFica: false,
        amountScope: 'annual',
        explanation: 'Federal backup/income tax withheld reported on 1099-B Box 4.',
      });
      lineItems.push(applyLabelMapping('Shareworks', whItem.label, whItem, labelMappings));
    }

    const suffix = accountLast4 ? ` (${accountLast4})` : '';
    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'form_1099_b',
      docOwner: owner,
      taxYear,
      institution: 'Shareworks',
      accountLast4,
      planNumber,
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems,
      metadata: {
        noncovered_basis_trap: hasNoncovered,
        noncovered_basis_message: hasNoncovered ? trapMsg : '',
        proceeds_cents: totalProc,
        informational_basis_cents: totalBasis,
        wash_sale_cents: totalWash,
        adjusted_gain_cents: totalGain,
        irs_reported_basis_cents: stIrsBasis + ltIrsBasis,
        summary_1099div: divSummary,
        summary_1099b: bSummary,
      },
      warnings,
      arithmeticChecks,
      suggestedFolderCategory: '1099s',
      suggestedFilename: `Form 1099-B - Shareworks${suffix}.pdf`,
    });
  }

  private findSummaryPage(norm: [number, string][]): [number, string] {
    for (const [pnum, txt] of norm) {
      const low = txt.toLowerCase();
      if (low.includes('consolidated tax summary') || low.includes('form 1099-b')) {
        return [pnum, txt];
      }
    }
    if (norm.length >= 3) return norm[2]!;
    if (norm.length >= 1) return norm[0]!;
    return [1, ''];
  }

  private parse1099divSummary(txt: string): Record<string, number> {
    const out: Record<string, number> = {};
    const lower = txt.toLowerCase();
    const start = lower.indexOf('1099-div');
    const end = start !== -1 ? lower.indexOf('1099-b', start) : -1;
    const section =
      start !== -1 && end !== -1 ? txt.slice(start, end) : start !== -1 ? txt.slice(start) : '';
    if (!section) return out;

    const patterns: Record<string, RegExp> = {
      '1a': /\b1a\b[^\d\n$-]*(\$?[\d,]+\.\d{2})/i,
      '1b': /\b1b\b[^\d\n$-]*(\$?[\d,]+\.\d{2})/i,
      '2a': /\b2a\b[^\d\n$-]*(\$?[\d,]+\.\d{2})/i,
      '4': /\b4\b[^\d\n$-]*(\$?[\d,]+\.\d{2})/i,
      '7': /\b7\b[^\d\n$-]*(\$?[\d,]+\.\d{2})/i,
    };
    for (const [key, pat] of Object.entries(patterns)) {
      const m = pat.exec(section);
      if (m?.[1]) {
        out[key] = parseDollarsToCents(m[1]);
      }
    }
    return out;
  }

  private parse1099bSummary(txt: string): Record<string, number> {
    const out: Record<string, number> = {};
    const lower = txt.toLowerCase();
    const start = lower.indexOf('1099-b');
    const section = start !== -1 ? txt.slice(start) : txt;
    const patterns: Record<string, RegExp> = {
      '1d_proceeds': new RegExp(`1d\\.?\\s+PROCEEDS[^\\d\\n$-]*${MONEY_TOKEN}`, 'i'),
      covered_securities: new RegExp(
        `(?<!NON)COVERED\\s+SECURITIES[^\\d\\n$-]*${MONEY_TOKEN}`,
        'i',
      ),
      noncovered_securities: new RegExp(`NONCOVERED\\s+SECURITIES[^\\d\\n$-]*${MONEY_TOKEN}`, 'i'),
      '1e_covered_basis': new RegExp(
        `1e\\.?\\s+COST\\s+OR\\s+OTHER\\s+BASIS[^\\n]*?${MONEY_TOKEN}`,
        'i',
      ),
      '1g_wash': new RegExp(
        `1g\\.?\\s+WASH\\s+SALE\\s+LOSS\\s+DISALLOWED[^\\d\\n$-]*${MONEY_TOKEN}`,
        'i',
      ),
      '4_fed_withheld': new RegExp(
        `4\\.?\\s+FEDERAL\\s+INCOME\\s+TAX\\s+WITHHELD[^\\d\\n$-]*${MONEY_TOKEN}`,
        'i',
      ),
    };
    for (const [key, pat] of Object.entries(patterns)) {
      const m = pat.exec(section);
      if (m?.[1]) {
        out[key] = parseDollarsToCents(m[1]);
      }
    }
    return out;
  }

  private parseDetailTotals(norm: [number, string][]): {
    page_number: number | null;
    short: {
      proceeds: number;
      basis: number;
      wash: number;
      irs_basis: number;
      has_noncovered: boolean;
    };
    long: {
      proceeds: number;
      basis: number;
      wash: number;
      irs_basis: number;
      has_noncovered: boolean;
    };
  } {
    const totals = {
      page_number: null as number | null,
      short: { proceeds: 0, basis: 0, wash: 0, irs_basis: 0, has_noncovered: false },
      long: { proceeds: 0, basis: 0, wash: 0, irs_basis: 0, has_noncovered: false },
    };
    for (const [pnum, txt] of norm) {
      for (const m of txt.matchAll(new RegExp(DETAIL_TOTAL_RE.source, 'gi'))) {
        const term = (m[1] ?? '').toLowerCase() as 'short' | 'long';
        const cov = (m[2] ?? '').toLowerCase();
        const proc = parseDollarsToCents(m[3] ?? '0');
        const basis = parseDollarsToCents(m[4] ?? '0');
        const wash = parseDollarsToCents(m[5] ?? '0');
        const bucket = totals[term];
        bucket.proceeds += proc;
        bucket.basis += basis;
        bucket.wash += wash;
        if (cov === 'covered') {
          bucket.irs_basis += basis;
        } else {
          bucket.has_noncovered = true;
        }
        if (totals.page_number === null) {
          totals.page_number = pnum;
        }
      }
    }
    return totals;
  }
}
