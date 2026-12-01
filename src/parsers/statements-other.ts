import type { DocumentPageRecord, LabelMappingRecord, OwnerRole } from '../../shared/types.js';
import { inferOwnerFromText } from '../account-registry.js';
import {
  type BaseParser,
  type ParsedDocumentResult,
  type ParsedLineItem,
  applyLabelMapping,
  createParsedDocumentResult,
  createParsedLineItem,
  normalizeCidText,
  parseDollarsToCents,
  parseUsDate,
} from './base.js';

const MONEY_RE = '(\\(?[+-]?\\$?[\\d,]+\\.\\d{2}-?\\)?)';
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

function normalizedText(pages: DocumentPageRecord[]): string {
  return pages.map((p) => normalizeCidText(String(p.raw_text ?? ''))).join('\n');
}

function extractItemsFromSpecs(
  text: string,
  opts: {
    institution: string;
    owner: OwnerRole;
    pageNumber: number;
    statementDate: string | null;
    periodStart: string | null;
    periodEnd: string | null;
    specs: Array<[string, string, string, string]>;
    labelMappings?: LabelMappingRecord[] | null;
  },
): ParsedLineItem[] {
  const items: ParsedLineItem[] = [];
  for (const [pat, cat, lbl, expl] of opts.specs) {
    const re = new RegExp(pat, 'im');
    const m = re.exec(text);
    if (!m || m[1] === undefined) continue;
    const amt = parseDollarsToCents(m[1]);
    const item = createParsedLineItem({
      pageNumber: opts.pageNumber,
      category: cat,
      label: lbl,
      rawLine: m[0].trim(),
      amountCents: amt,
      owner: opts.owner,
      jurisdiction: 'all',
      taxableFed: false,
      taxableCa: false,
      taxableNy: false,
      taxableFica: false,
      amountScope: 'informational',
      statementDate: opts.statementDate,
      payPeriodStart: opts.periodStart,
      payPeriodEnd: opts.periodEnd,
      explanation: expl,
    });
    items.push(applyLabelMapping(opts.institution, lbl, item, opts.labelMappings));
  }
  return items;
}

/** Deterministic Tier 1 parser for Fidelity NetBenefits 401(k) quarterly statements. */
export class FidelityNetBenefits401kParser implements BaseParser {
  readonly name = 'fidelity_netbenefits_401k';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const lower = normalizedText(pages).toLowerCase();
    if (lower.includes('fidelity netbenefits') && lower.includes('401(k) plan')) {
      return 0.98;
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    _filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const fullText = normalizedText(pages);
    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';

    const mLast4 = /Account\s*(?:Number|No\.?|#)?[:\s]*\*+(\d{4})\b/i.exec(fullText);
    const accountLast4 = mLast4?.[1] ?? '';

    const mPeriod =
      /Statement\s+Period:\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*(?:to|[-—–])\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec(
        fullText,
      );
    const periodStart = mPeriod?.[1] ? parseUsDate(mPeriod[1]) : null;
    const periodEnd = mPeriod?.[2] ? parseUsDate(mPeriod[2]) : null;
    const taxYear = periodEnd ? Number(periodEnd.slice(0, 4)) : null;
    const endMonth = periodEnd ? Number(periodEnd.slice(5, 7)) : null;
    const quarter = endMonth !== null ? Math.floor((endMonth - 1) / 3) + 1 : null;

    const specs: Array<[string, string, string, string]> = [
      [
        `Your\\s+Contributions[^\\n$+-]*${MONEY_RE}`,
        'retirement_contribution',
        '401(k) Your Contributions',
        'Tax-deferred 401(k) employee contributions (already reflected on payslip/W-2; excluded as standalone income).',
      ],
      [
        `Employer\\s+Contributions[^\\n$+-]*${MONEY_RE}`,
        'retirement_contribution',
        '401(k) Employer Contributions',
        'Non-taxable employer 401(k) matching/profit-sharing contributions inside tax-deferred wrapper.',
      ],
      [
        `Change\\s+in\\s+Market\\s+Value[^\\n$+-]*${MONEY_RE}`,
        'retirement_contribution',
        '401(k) Change in Market Value',
        'Unrealized market value change inside tax-deferred 401(k); non-taxable in current year.',
      ],
      [
        `Ending\\s+Balance[^\\n$+-]*${MONEY_RE}`,
        'retirement_balance',
        '401(k) Ending Balance',
        'Tax-deferred 401(k) account ending balance (informational only).',
      ],
    ];
    const pageNum = pages.length > 0 ? Number(pages[0]?.page_number || 1) : 1;
    const items = extractItemsFromSpecs(fullText, {
      institution: 'Fidelity NetBenefits',
      owner,
      pageNumber: pageNum,
      statementDate: periodEnd,
      periodStart,
      periodEnd,
      specs,
      labelMappings: opts?.labelMappings,
    });

    let suggestedFilename: string;
    if (taxYear && quarter) {
      suggestedFilename = `Fidelity 401k - ${taxYear} Q${quarter} Statement.pdf`;
    } else if (periodEnd) {
      suggestedFilename = `Fidelity 401k - ${periodEnd} Statement.pdf`;
    } else {
      suggestedFilename = 'Fidelity 401k - Statement.pdf';
    }

    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'retirement_401k',
      docOwner: owner,
      taxYear,
      institution: 'Fidelity NetBenefits',
      accountLast4,
      taxWrapper: 'tax_deferred_401k_ira',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems: items,
      metadata: { quarter },
      suggestedFolderCategory: 'Brokerage',
      suggestedFilename,
    });
  }
}

/** Deterministic Tier 1 parser for Apple Card (Goldman Sachs Bank USA) monthly statements. */
export class AppleCardStatementParser implements BaseParser {
  readonly name = 'apple_card_statement';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const lower = normalizedText(pages).toLowerCase();
    if (
      lower.includes('apple card') &&
      lower.includes('goldman sachs bank usa') &&
      !lower.includes('form 1099-int')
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
    const fullText = normalizedText(pages);
    const inferred = inferOwnerFromText(fullText);
    const owner: OwnerRole =
      fullText.toLowerCase().includes('apple card co-owners') || inferred === 'joint'
        ? 'joint'
        : (inferred ?? 'user');

    const [periodStart, periodEnd, yearMonth] = this.extractStatementMonth(fullText);
    const taxYear = yearMonth ? Number(yearMonth.slice(0, 4)) : null;

    const specs: Array<[string, string, string, string]> = [
      [
        `(?<!Previous\\s)\\bTotal\\s+Balance[^\\n$+-]*${MONEY_RE}`,
        'credit_card_balance',
        'Apple Card Total Balance',
        'Credit card statement balance (non-taxable liability; informational only).',
      ],
      [
        `Total\\s+payments\\s+for\\s+this\\s+period[^\\n$+-]*${MONEY_RE}`,
        'credit_card_payment',
        'Apple Card Period Payments',
        'Credit card payments made during statement period (non-taxable).',
      ],
      [
        `Total\\s+charges,\\s+credits,\\s+and\\s+returns\\s+for\\s+this\\s+period[^\\n$+-]*${MONEY_RE}`,
        'credit_card_charges',
        'Apple Card Period Charges & Credits',
        'Credit card purchases, credits, and returns (non-taxable personal spending).',
      ],
      [
        `Total\\s+Daily\\s+Cash(?:\\s+to\\s+account)?[^\\n$+-]*${MONEY_RE}`,
        'credit_card_daily_cash',
        'Apple Card Daily Cash',
        'Apple Card Daily Cash is a non-taxable purchase rebate/price adjustment per IRS Rev. Rul. 76-96.',
      ],
    ];
    const pageNum = pages.length > 0 ? Number(pages[0]?.page_number || 1) : 1;
    const items = extractItemsFromSpecs(fullText, {
      institution: 'Apple Card',
      owner,
      pageNumber: pageNum,
      statementDate: periodEnd,
      periodStart,
      periodEnd,
      specs,
      labelMappings: opts?.labelMappings,
    });

    const suggestedFilename = yearMonth
      ? `Apple Card - ${yearMonth} Statement.pdf`
      : 'Apple Card - Statement.pdf';

    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'credit_card',
      docOwner: owner,
      taxYear,
      institution: 'Apple Card',
      taxWrapper: 'credit_card',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems: items,
      metadata: { statement_month: yearMonth },
      suggestedFolderCategory: 'Credit Cards',
      suggestedFilename,
    });
  }

  private extractStatementMonth(text: string): [string | null, string | null, string | null] {
    const mNum =
      /(?:Statement\s+Period[:\s]*)?(\d{1,2}\/\d{1,2}\/\d{2,4})\s*(?:to|[-—–])\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec(
        text,
      );
    if (mNum && mNum[1] && mNum[2]) {
      const startDt = parseUsDate(mNum[1]);
      const endDt = parseUsDate(mNum[2]);
      if (endDt) {
        return [startDt, endDt, endDt.slice(0, 7)];
      }
    }

    const mNamed = /([A-Za-z]+)\s+\d{1,2}\s*[—–-]\s*([A-Za-z]+)\s+\d{1,2},?\s*(20\d{2})/i.exec(
      text,
    );
    if (mNamed && mNamed[2] && mNamed[3]) {
      const mon = MONTH_MAP[mNamed[2].toLowerCase()];
      const yr = Number(mNamed[3]);
      if (mon) {
        return [null, null, `${String(yr).padStart(4, '0')}-${String(mon).padStart(2, '0')}`];
      }
    }

    const mMonYr =
      /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b/i.exec(
        text,
      );
    if (mMonYr && mMonYr[1] && mMonYr[2]) {
      const mon = MONTH_MAP[mMonYr[1].toLowerCase()];
      const yr = Number(mMonYr[2]);
      if (mon) {
        return [null, null, `${String(yr).padStart(4, '0')}-${String(mon).padStart(2, '0')}`];
      }
    }

    return [null, null, null];
  }
}
