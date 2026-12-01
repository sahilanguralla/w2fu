import type {
  AmountScope,
  ArithmeticCheck,
  DomainWarning,
  DocumentPageRecord,
  LabelMappingRecord,
  OwnerRole,
} from '../../shared/types.js';
import { inferOwnerFromText } from '../account-registry.js';
import { Decimal } from '../decimal.js';
import {
  type BaseParser,
  type ParsedDocumentResult,
  type ParsedLineItem,
  applyLabelMapping,
  createParsedDocumentResult,
  createParsedLineItem,
  normalizeCidText,
  parseDollarsToCents,
} from './base.js';

const MONEY_RE = '(\\(?[+-]?\\$?[\\d,]+\\.\\d{2}-?\\)?)';

function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const absDec = new Decimal(Math.abs(cents)).div(100).toFixed(2);
  const [intPart, fracPart] = absDec.split('.');
  const withCommas = (intPart ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}${withCommas}.${fracPart ?? '00'}`;
}

function normalizedPages(pages: DocumentPageRecord[]): Array<[number, string]> {
  return pages.map((page, idx) => {
    const pnum = Number(page.page_number || idx + 1);
    let raw = normalizeCidText(String(page.raw_text ?? ''));
    raw = raw.replace(/\bF\s+orm\b/g, 'Form');
    return [pnum, raw];
  });
}

function extractTaxYear(text: string): number | null {
  const patterns = [
    /Tax\s+Year\s*:?\s*(20\d{2})\b/i,
    /Statement\s+Date:\s*\d{2}\/\d{2}\/\d{4}\s+(20\d{2})\b/i,
    /\b(20\d{2})\s+(?:Form\s+1099|1099-(?:DIV|INT|B|MISC)|TAX\s+REPORTING|Tax\s+Information)/i,
    /FORM\s+1099(?:-[A-Z]+)?\s+FOR\s+(20\d{2})\b/i,
  ];
  for (const pat of patterns) {
    const m = pat.exec(text);
    if (m?.[1]) return Number(m[1]);
  }
  const mAny = /(?<![/\d-])(20\d{2})(?![/\d-])/.exec(text);
  return mAny?.[1] ? Number(mAny[1]) : null;
}

function extractLast4(text: string): string {
  const mNum =
    /Account\s+(?:Number|No\.?|#)\s*:?\s*(?=[A-Za-z0-9*-]*\d)[A-Za-z0-9*-]*?([A-Za-z0-9]{4})\b/i.exec(
      text,
    );
  if (mNum?.[1]) return mNum[1];

  const mAcctId = /\bAccount\s+(?=[A-Z0-9-]*\d)([A-Z0-9-]{6,16})\b/.exec(text);
  if (mAcctId?.[1]) return mAcctId[1].slice(-4);

  const mRow = /^\s*(?:\*{2,}|X{2,}|\d{4,})(\d{4})\s+\$[\d,]+\.\d{2}/m.exec(text);
  if (mRow?.[1]) return mRow[1];

  const mStars = /(?:\*{2,}|X{2,})(\d{4})\b/.exec(text);
  return mStars?.[1] ?? '';
}

function makeItem(opts: {
  institution: string;
  pageNumber: number;
  category: string;
  label: string;
  rawLine: string;
  amountCents: number;
  owner: OwnerRole;
  taxableFed: boolean;
  taxableCa: boolean;
  taxableNy?: boolean;
  amountScope?: AmountScope;
  jurisdiction?: string;
  explanation?: string;
  sourceMetadata?: Record<string, unknown>;
  labelMappings?: LabelMappingRecord[] | null;
}): ParsedLineItem {
  const item = createParsedLineItem({
    pageNumber: opts.pageNumber,
    category: opts.category,
    label: opts.label,
    rawLine: opts.rawLine,
    amountCents: opts.amountCents,
    owner: opts.owner,
    jurisdiction: opts.jurisdiction ?? 'all',
    taxableFed: opts.taxableFed,
    taxableCa: opts.taxableCa,
    taxableNy: opts.taxableNy ?? false,
    taxableFica: false,
    amountScope: opts.amountScope ?? 'annual',
    explanation: opts.explanation ?? '',
    sourceMetadata: opts.sourceMetadata ?? {},
  });
  return applyLabelMapping(opts.institution, opts.label, item, opts.labelMappings);
}

function extract1099intBoxes(sectionText: string): Record<string, [number, string]> {
  const boxPatterns: Array<[string, string]> = [
    [
      '1',
      `(?:^|\\s{2,}|\\n)\\s*1\\s*[-.]?\\s*Interest\\s+income(?:\\s*\\([^)]*\\))?[.\\s:-]*${MONEY_RE}`,
    ],
    [
      '2',
      `(?:^|\\s{2,}|\\n)\\s*2\\s*[-.]?\\s*Early\\s+withdrawal\\s+penalty(?:\\s*\\([^)]*\\))?[.\\s:-]*${MONEY_RE}`,
    ],
    [
      '3',
      `(?:^|\\s{2,}|\\n)\\s*3\\s*[-.]?\\s*Interest\\s+on\\s+U\\.?S\\.?\\s+Savings\\s+Bonds[^\\n]*?${MONEY_RE}`,
    ],
    [
      '4',
      `(?:^|\\s{2,}|\\n)\\s*4\\s*[-.]?\\s*Federal\\s+income\\s+tax\\s+withheld(?:\\s*\\([^)]*\\))?[.\\s:-]*${MONEY_RE}`,
    ],
    [
      '6',
      `(?:^|\\s{2,}|\\n)\\s*6\\s*[-.]?\\s*Foreign\\s+tax\\s+paid(?:\\s*\\([^)]*\\))?[.\\s:-]*${MONEY_RE}`,
    ],
    [
      '8',
      `(?:^|\\s{2,}|\\n)\\s*8\\s*[-.]?\\s*Tax[-\\s]?exempt\\s+interest(?:\\s*\\([^)]*\\))?[.\\s:-]*${MONEY_RE}`,
    ],
    [
      '17',
      `(?:^|\\s{2,}|\\n)\\s*17\\s*[-.]?\\s*State\\s+tax\\s+withheld(?:\\s*\\([^)]*\\))?[.\\s:-]*${MONEY_RE}`,
    ],
  ];
  const found: Record<string, [number, string]> = {};
  for (const [box, pat] of boxPatterns) {
    const m = new RegExp(pat, 'im').exec(sectionText);
    if (m?.[1]) {
      found[box] = [parseDollarsToCents(m[1]), m[0].trim()];
    }
  }
  return found;
}

const INT_BOX_SPECS: Array<[string, string, string, boolean, boolean, string, string]> = [
  [
    '1',
    'interest_income',
    '1099-INT Interest Income (Box 1)',
    true,
    true,
    'all',
    'Taxable ordinary interest income (taxable Federal and California).',
  ],
  [
    '2',
    'early_withdrawal_penalty',
    '1099-INT Early Withdrawal Penalty (Box 2)',
    false,
    false,
    'all',
    'Above-the-line deduction for early savings withdrawal penalty.',
  ],
  [
    '3',
    'interest_us_treasury',
    '1099-INT U.S. Treasury Interest (Box 3)',
    true,
    false,
    'fed',
    'Interest on U.S. Savings Bonds and Treasury obligations: taxable Federal, exempt from California state tax.',
  ],
  [
    '4',
    'withholding_fed',
    '1099-INT Federal Tax Withheld (Box 4)',
    false,
    false,
    'fed',
    'Federal income tax withheld on interest income.',
  ],
  [
    '6',
    'foreign_tax_paid',
    '1099-INT Foreign Tax Paid (Box 6)',
    false,
    false,
    'fed',
    'Foreign tax paid on interest income (eligible for Foreign Tax Credit).',
  ],
  [
    '8',
    'interest_tax_exempt',
    '1099-INT Tax-Exempt Interest (Box 8)',
    false,
    true,
    'ca',
    'Federally tax-exempt municipal bond interest (taxable in CA unless CA-issued).',
  ],
  [
    '17',
    'withholding_ca',
    '1099-INT State Tax Withheld (Box 17)',
    false,
    false,
    'ca',
    'State income tax withheld on interest income.',
  ],
];

function emitIntItems(opts: {
  institution: string;
  pageNumber: number;
  boxes: Record<string, [number, string]>;
  owner: OwnerRole;
  labelMappings?: LabelMappingRecord[] | null;
}): ParsedLineItem[] {
  const items: ParsedLineItem[] = [];
  for (const [box, cat, lbl, tfed, tca, juris, expl] of INT_BOX_SPECS) {
    const entry = opts.boxes[box];
    if (!entry) continue;
    const [amt, raw] = entry;
    if (amt === 0 && box !== '1') continue;
    items.push(
      makeItem({
        institution: opts.institution,
        pageNumber: opts.pageNumber,
        category: cat,
        label: lbl,
        rawLine: raw,
        amountCents: amt,
        owner: opts.owner,
        taxableFed: tfed,
        taxableCa: tca,
        jurisdiction: juris,
        explanation: expl,
        labelMappings: opts.labelMappings,
      }),
    );
  }
  return items;
}

function splitSections(text: string, markers: Array<[string, string]>): Record<string, string> {
  const positions: Array<[number, string]> = [];
  const lower = text.toLowerCase();
  for (const [name, pat] of markers) {
    const m = new RegExp(pat, 'i').exec(lower);
    if (m && m.index !== undefined) {
      positions.push([m.index, name]);
    }
  }
  positions.sort((a, b) => a[0] - b[0]);
  const sections: Record<string, string> = {};
  for (let idx = 0; idx < positions.length; idx += 1) {
    const [pos, name] = positions[idx]!;
    const end = idx + 1 < positions.length ? positions[idx + 1]![0] : text.length;
    sections[name] = text.slice(pos, end);
  }
  return sections;
}

function extractDivAndMiscBoxes(
  divText: string,
  miscText: string,
  opts: {
    institution: string;
    pageNumber: number;
    owner: OwnerRole;
    labelMappings?: LabelMappingRecord[] | null;
  },
): ParsedLineItem[] {
  const items: ParsedLineItem[] = [];
  if (divText) {
    const divSpecs: Array<[string, string, string, string, boolean, boolean, AmountScope, string]> =
      [
        [
          '1a',
          `(?:^|\\s{2,}|\\n)\\s*1a\\s*[-.]?\\s*Total\\s+Ordinary\\s+Dividends[.\\s:-]*${MONEY_RE}`,
          'dividend_ordinary',
          '1099-DIV Ordinary Dividends (Box 1a)',
          true,
          true,
          'annual',
          'Total ordinary dividends (taxable Federal and California).',
        ],
        [
          '1b',
          `(?:^|\\s{2,}|\\n)\\s*1b\\s*[-.]?\\s*Qualified\\s+Dividends[.\\s:-]*${MONEY_RE}`,
          'dividend_qualified',
          '1099-DIV Qualified Dividends (Box 1b)',
          true,
          true,
          'informational',
          'Qualified subset of Box 1a ordinary dividends (preferential Federal rate; ordinary in CA).',
        ],
        [
          '2a',
          `(?:^|\\s{2,}|\\n)\\s*2a\\s*[-.]?\\s*Total\\s+Capital\\s+Gain\\s+Distr[^\\n]*?${MONEY_RE}`,
          'cap_gain_distrib',
          '1099-DIV Capital Gain Distributions (Box 2a)',
          true,
          true,
          'annual',
          'Long-term capital gain distributions.',
        ],
        [
          '4',
          `(?:^|\\s{2,}|\\n)\\s*4\\s*[-.]?\\s*Federal\\s+Income\\s+Tax\\s+Withheld[.\\s:-]*${MONEY_RE}`,
          'withholding_fed',
          '1099-DIV Federal Tax Withheld (Box 4)',
          false,
          false,
          'annual',
          'Federal income tax withheld on dividends.',
        ],
        [
          '5',
          `(?:^|\\s{2,}|\\n)\\s*5\\s*[-.]?\\s*Section\\s+199A\\s+Dividends[.\\s:-]*${MONEY_RE}`,
          'section_199a_dividend',
          '1099-DIV Section 199A Dividends (Box 5)',
          true,
          true,
          'informational',
          'Section 199A REIT dividend subset of Box 1a.',
        ],
        [
          '7',
          `(?:^|\\s{2,}|\\n)\\s*7\\s*[-.]?\\s*Foreign\\s+Tax\\s+Paid[.\\s:-]*${MONEY_RE}`,
          'foreign_tax_paid',
          '1099-DIV Foreign Tax Paid (Box 7)',
          false,
          false,
          'annual',
          'Foreign tax paid eligible for Foreign Tax Credit.',
        ],
        [
          '12',
          `(?:^|\\s{2,}|\\n)\\s*12\\s*[-.]?\\s*Exempt[-\\s]?Interest\\s+Dividends[.\\s:-]*${MONEY_RE}`,
          'exempt_interest_dividend',
          '1099-DIV Exempt-Interest Dividends (Box 12)',
          false,
          true,
          'annual',
          'Federally exempt-interest dividends (taxable in CA unless CA municipal).',
        ],
        [
          '16',
          `(?:^|\\s{2,}|\\n)\\s*16\\s*[-.]?\\s*State\\s+Tax\\s+Withheld[.\\s:-]*${MONEY_RE}`,
          'withholding_ca',
          '1099-DIV State Tax Withheld (Box 16)',
          false,
          false,
          'annual',
          'State tax withheld on dividends.',
        ],
      ];
    for (const [box, pat, cat, lbl, tfed, tca, scope, expl] of divSpecs) {
      const m = new RegExp(pat, 'im').exec(divText);
      if (!m?.[1]) continue;
      const amt = parseDollarsToCents(m[1]);
      if (amt === 0 && box !== '1a') continue;
      items.push(
        makeItem({
          institution: opts.institution,
          pageNumber: opts.pageNumber,
          category: cat,
          label: lbl,
          rawLine: m[0].trim(),
          amountCents: amt,
          owner: opts.owner,
          taxableFed: tfed,
          taxableCa: tca,
          amountScope: scope,
          explanation: expl,
          labelMappings: opts.labelMappings,
        }),
      );
    }
  }

  if (miscText) {
    const miscSpecs: Array<[string, string, string, string, boolean, boolean, string]> = [
      [
        '3',
        `(?:^|\\s{2,}|\\n)\\s*3\\s*[-.]?\\s*Other\\s+Income[.\\s:-]*${MONEY_RE}`,
        'other_income_misc',
        '1099-MISC Other Income (Box 3)',
        true,
        true,
        'Other miscellaneous income from 1099-MISC.',
      ],
      [
        '4',
        `(?:^|\\s{2,}|\\n)\\s*4\\s*[-.]?\\s*Federal\\s+Income\\s+Tax\\s+Withheld[.\\s:-]*${MONEY_RE}`,
        'withholding_fed',
        '1099-MISC Federal Tax Withheld (Box 4)',
        false,
        false,
        'Federal income tax withheld on 1099-MISC.',
      ],
    ];
    for (const [, pat, cat, lbl, tfed, tca, expl] of miscSpecs) {
      const m = new RegExp(pat, 'im').exec(miscText);
      if (!m?.[1]) continue;
      const amt = parseDollarsToCents(m[1]);
      if (amt === 0) continue;
      items.push(
        makeItem({
          institution: opts.institution,
          pageNumber: opts.pageNumber,
          category: cat,
          label: lbl,
          rawLine: m[0].trim(),
          amountCents: amt,
          owner: opts.owner,
          taxableFed: tfed,
          taxableCa: tca,
          explanation: expl,
          labelMappings: opts.labelMappings,
        }),
      );
    }
  }

  return items;
}

/** Deterministic Tier 1 parser for Apple Card Savings (Goldman Sachs Bank USA) Form 1099-INT. */
export class AppleSavings1099IntParser implements BaseParser {
  readonly name = 'apple_savings_1099_int';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const norm = normalizedPages(pages);
    const lower = norm
      .map(([, txt]) => txt)
      .join('\n')
      .toLowerCase();
    if (
      lower.includes('goldman sachs bank usa') &&
      lower.includes('form 1099-int') &&
      lower.includes('savings')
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
    const norm = normalizedPages(pages);
    const fullText = norm.map(([, txt]) => txt).join('\n');
    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';
    const taxYear = extractTaxYear(fullText);
    const accountLast4 = extractLast4(fullText);

    const boxes = extract1099intBoxes(fullText);
    const pageNum = norm[0]?.[0] ?? 1;
    const items = emitIntItems({
      institution: 'Apple Savings',
      pageNumber: pageNum,
      boxes,
      owner,
      labelMappings: opts?.labelMappings,
    });

    const suffix = accountLast4 ? ` (${accountLast4})` : '';
    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'form_1099_int',
      docOwner: owner,
      taxYear,
      institution: 'Apple Savings',
      accountLast4,
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems: items,
      suggestedFolderCategory: '1099s',
      suggestedFilename: `Form 1099-INT - Apple Savings${suffix}.pdf`,
    });
  }
}

/** Deterministic Tier 1 parser for JPMorgan Chase Bank Form 1099-INT. */
export class Chase1099IntParser implements BaseParser {
  readonly name = 'chase_1099_int';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const norm = normalizedPages(pages);
    const lower = norm
      .map(([, txt]) => txt)
      .join('\n')
      .toLowerCase();
    if (lower.includes('jpmorgan chase bank') && lower.includes('form 1099-int')) {
      return 0.98;
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    _filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const norm = normalizedPages(pages);
    const fullText = norm.map(([, txt]) => txt).join('\n');
    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'spouse';
    const taxYear = extractTaxYear(fullText);
    let accountLast4 = extractLast4(fullText);
    const includesBonus = fullText.toLowerCase().includes('includes cash bonus');

    const lowerText = fullText.toLowerCase();
    let detailsIdx = lowerText.indexOf('details of form 1099-int');
    if (detailsIdx === -1) {
      detailsIdx = lowerText.indexOf('details');
    }
    const summaryText = detailsIdx !== -1 ? fullText.slice(0, detailsIdx) : fullText;
    const detailsText = detailsIdx !== -1 ? fullText.slice(detailsIdx) : '';

    let boxes = extract1099intBoxes(summaryText);
    const mSumB1 = new RegExp(`Box\\s+1\\s+Interest\\s+Income[:\\s]*${MONEY_RE}`, 'i').exec(
      summaryText,
    );
    if (!boxes['1'] && mSumB1?.[1]) {
      boxes['1'] = [parseDollarsToCents(mSumB1[1]), mSumB1[0].trim()];
    }

    const detBoxes = detailsText ? extract1099intBoxes(detailsText) : {};
    const detRowMatch = new RegExp(`^\\s*(?:\\*+|X+|\\d{4,})(\\d{4})\\s+${MONEY_RE}`, 'm').exec(
      detailsText,
    );
    let detBox1Cents: number | null = null;
    if (detBoxes['1']) {
      detBox1Cents = detBoxes['1'][0];
      if (Object.keys(boxes).length === 0) {
        boxes = detBoxes;
      }
    } else if (detRowMatch?.[1] && detRowMatch[2]) {
      detBox1Cents = parseDollarsToCents(detRowMatch[2]);
      if (!accountLast4) {
        accountLast4 = detRowMatch[1];
      }
      if (!boxes['1']) {
        boxes['1'] = [detBox1Cents, detRowMatch[0].trim()];
      }
    }

    const checks: ArithmeticCheck[] = [];
    const warnings: DomainWarning[] = [];
    if (boxes['1'] && detBox1Cents !== null) {
      const sumCents = boxes['1'][0];
      const ok = sumCents === detBox1Cents;
      checks.push({
        check: 'chase_1099int_summary_details_box1',
        name: 'chase_1099int_summary_details_box1',
        passed: ok,
        expected: sumCents,
        actual: detBox1Cents,
      });
      if (!ok) {
        warnings.push({
          code: 'chase_1099int_mismatch',
          severity: 'warning',
          title: 'Chase 1099-INT Summary vs Details mismatch',
          message: `Summary Box 1 (${sumCents}) != Details Box 1 (${detBox1Cents}).`,
        });
      }
    }

    const pageNum = norm[0]?.[0] ?? 1;
    const items = emitIntItems({
      institution: 'Chase Bank',
      pageNumber: pageNum,
      boxes,
      owner,
      labelMappings: opts?.labelMappings,
    });
    if (includesBonus) {
      for (const item of items) {
        if (item.category === 'interest_income') {
          item.sourceMetadata['includes_cash_bonus'] = true;
          item.explanation += ' Includes Chase bank account cash bonus(es) reported as interest.';
        }
      }
    }

    const suffix = accountLast4 ? ` (${accountLast4})` : '';
    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'form_1099_int',
      docOwner: owner,
      taxYear,
      institution: 'Chase Bank',
      accountLast4,
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems: items,
      metadata: {
        includes_cash_bonus: includesBonus,
        notes: includesBonus ? 'INCLUDES CASH BONUS(ES)' : '',
      },
      warnings,
      arithmeticChecks: checks,
      suggestedFolderCategory: '1099s',
      suggestedFilename: `Form 1099-INT - Chase Bank${suffix}.pdf`,
    });
  }
}

/** Deterministic Tier 1 parser for Fidelity Consolidated Form 1099 Tax Reporting Statement. */
export class FidelityConsolidated1099Parser implements BaseParser {
  readonly name = 'fidelity_consolidated_1099';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const norm = normalizedPages(pages);
    const lower = norm
      .map(([, txt]) => txt)
      .join('\n')
      .toLowerCase();
    if (
      lower.includes('fidelity brokerage services llc') &&
      lower.includes('tax reporting statement')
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
    const norm = normalizedPages(pages);
    const fullText = norm.map(([, txt]) => txt).join('\n');
    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';
    const taxYear = extractTaxYear(fullText);
    const mAcct = /Account\s+No\.?\s*[A-Za-z0-9-]*?(\d{4})\b/i.exec(fullText);
    const accountLast4 = mAcct?.[1] ?? extractLast4(fullText);
    const deMinimis = fullText.toLowerCase().includes('de minimis');

    const sections = splitSections(fullText, [
      ['div', 'form\\s+1099-div'],
      ['int', 'form\\s+1099-int'],
      ['misc', 'form\\s+1099-misc'],
      ['b', '(?:summary\\s+of\\s+1099-b|form\\s+1099-b)'],
    ]);

    const p1 = norm[0]?.[0] ?? 1;
    const items = extractDivAndMiscBoxes(sections['div'] ?? '', sections['misc'] ?? '', {
      institution: 'Fidelity',
      pageNumber: p1,
      owner,
      labelMappings: opts?.labelMappings,
    });

    const intBoxes = extract1099intBoxes(sections['int'] ?? '');
    items.push(
      ...emitIntItems({
        institution: 'Fidelity',
        pageNumber: p1,
        boxes: intBoxes,
        owner,
        labelMappings: opts?.labelMappings,
      }),
    );

    const foundBPage = norm.find(([, txt]) => {
      const low = txt.toLowerCase();
      return low.includes('1099-b') || low.includes('transactionsforwhichbasis');
    });
    const bPage = foundBPage ? foundBPage[0] : p1;
    items.push(
      ...this.extract1099bTotals(sections['b'] || fullText, {
        pageNumber: bPage,
        owner,
        labelMappings: opts?.labelMappings,
      }),
    );

    const suffix = accountLast4 ? ` (${accountLast4})` : '';
    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'form_1099_consolidated',
      docOwner: owner,
      taxYear,
      institution: 'Fidelity',
      accountLast4,
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems: items,
      metadata: { de_minimis_note_present: deMinimis },
      suggestedFolderCategory: '1099s',
      suggestedFilename: `Form 1099 - Fidelity${suffix}.pdf`,
    });
  }

  private extract1099bTotals(
    text: string,
    opts: {
      pageNumber: number;
      owner: OwnerRole;
      labelMappings?: LabelMappingRecord[] | null;
    },
  ): ParsedLineItem[] {
    const buckets: Record<
      'short' | 'long',
      { proceeds: number; basis: number; wash: number; gain: number; count: number }
    > = {
      short: { proceeds: 0, basis: 0, wash: 0, gain: 0, count: 0 },
      long: { proceeds: 0, basis: 0, wash: 0, gain: 0, count: 0 },
    };
    const lineRe = new RegExp(
      `((?:Short|Long)[-\\s]*term\\s*(?:transactions\\s*for\\s*which\\s*basis\\s*is\\s*(?:not\\s*)?reported\\s*to\\s*the\\s*IRS|totals?|gain/?\\(loss\\)))[^\\n$]*?${MONEY_RE}\\s+${MONEY_RE}\\s+${MONEY_RE}(?:\\s+${MONEY_RE})?`,
      'i',
    );
    for (const line of text.split(/\r?\n/)) {
      const m = lineRe.exec(line);
      if (!m || !m[1] || !m[2] || !m[3] || !m[4]) continue;
      const term: 'short' | 'long' = m[1].toLowerCase().startsWith('short') ? 'short' : 'long';
      const proc = parseDollarsToCents(m[2]);
      const basis = parseDollarsToCents(m[3]);
      const third = parseDollarsToCents(m[4]);
      const fourth = m[5] ? parseDollarsToCents(m[5]) : null;
      const [wash, gain] = fourth !== null ? [third, fourth] : [0, third];
      const b = buckets[term];
      b.proceeds += proc;
      b.basis += basis;
      b.wash += wash;
      b.gain += gain;
      b.count += 1;
    }

    const items: ParsedLineItem[] = [];
    const specs: Array<['short' | 'long', string, string]> = [
      ['short', 'cap_gain_short_term', 'Fidelity 1099-B Short-Term Gain/(Loss)'],
      ['long', 'cap_gain_long_term', 'Fidelity 1099-B Long-Term Gain/(Loss)'],
    ];
    for (const [term, cat, lbl] of specs) {
      const b = buckets[term];
      if (b.count === 0) continue;
      const termTitle = term === 'short' ? 'Short' : 'Long';
      items.push(
        makeItem({
          institution: 'Fidelity',
          pageNumber: opts.pageNumber,
          category: cat,
          label: lbl,
          rawLine: `${termTitle}-Term Proceeds $${formatCents(b.proceeds)} Basis $${formatCents(b.basis)} Gain $${formatCents(b.gain)}`,
          amountCents: b.gain,
          owner: opts.owner,
          taxableFed: true,
          taxableCa: true,
          explanation: `Fidelity 1099-B ${term}-term realized capital gain/(loss).`,
          sourceMetadata: {
            proceeds_cents: b.proceeds,
            basis_cents: b.basis,
            wash_sale_cents: b.wash,
          },
          labelMappings: opts.labelMappings,
        }),
      );
    }
    return items;
  }
}

/** Deterministic Tier 1 parser for Wealthfront Brokerage LLC Tax Information Statement. */
export class WealthfrontConsolidated1099Parser implements BaseParser {
  readonly name = 'wealthfront_consolidated_1099';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const norm = normalizedPages(pages);
    const lower = norm
      .map(([, txt]) => txt)
      .join('\n')
      .toLowerCase();
    if (
      lower.includes('wealthfront brokerage llc') &&
      lower.includes('tax information statement')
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
    const norm = normalizedPages(pages);
    const fullText = norm.map(([, txt]) => txt).join('\n');
    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';
    const taxYear = extractTaxYear(fullText);
    const accountLast4 = extractLast4(fullText);

    const p1Text = norm[0]?.[1] ?? '';
    const p2Text = norm[1]?.[1] ?? '';
    const p3Text = norm[2]?.[1] ?? '';

    const p1Sections = splitSections(p1Text, [
      ['div', '(?:summary\\s+of\\s+)?1099-div'],
      ['misc', '(?:summary\\s+of\\s+)?1099-misc'],
      ['b', '(?:summary\\s+of\\s+)?1099-b'],
    ]);
    const items = extractDivAndMiscBoxes(p1Sections['div'] ?? p1Text, p1Sections['misc'] ?? '', {
      institution: 'Wealthfront',
      pageNumber: norm[0]?.[0] ?? 1,
      owner,
      labelMappings: opts?.labelMappings,
    });

    const bText = p1Sections['b'] ?? p1Text;
    const bSpecs: Array<[string, string, string]> = [
      ['Short-Term', 'cap_gain_short_term', 'Wealthfront 1099-B Short-Term Gain/(Loss)'],
      ['Long-Term', 'cap_gain_long_term', 'Wealthfront 1099-B Long-Term Gain/(Loss)'],
    ];
    for (const [term, cat, lbl] of bSpecs) {
      const m = new RegExp(
        `Total\\s+${term}\\s+Gain/\\(Loss\\)[^\\n$]*?${MONEY_RE}\\s+${MONEY_RE}\\s+${MONEY_RE}(?:\\s+${MONEY_RE})?`,
        'i',
      ).exec(bText);
      if (m && m[1] && m[2] && m[3]) {
        const proc = parseDollarsToCents(m[1]);
        const basis = parseDollarsToCents(m[2]);
        const third = parseDollarsToCents(m[3]);
        const fourth = m[4] ? parseDollarsToCents(m[4]) : null;
        const [wash, gain] = fourth !== null ? [third, fourth] : [0, third];
        items.push(
          makeItem({
            institution: 'Wealthfront',
            pageNumber: norm[0]?.[0] ?? 1,
            category: cat,
            label: lbl,
            rawLine: m[0].trim(),
            amountCents: gain,
            owner,
            taxableFed: true,
            taxableCa: true,
            explanation: `Wealthfront 1099-B ${term.toLowerCase()} capital gain/(loss).`,
            sourceMetadata: {
              proceeds_cents: proc,
              basis_cents: basis,
              wash_sale_cents: wash,
            },
            labelMappings: opts?.labelMappings,
          }),
        );
      }
    }

    const intText = p2Text || fullText;
    const intPage = norm[1]?.[0] ?? norm[0]?.[0] ?? 1;
    const intBoxes = extract1099intBoxes(intText);
    items.push(
      ...emitIntItems({
        institution: 'Wealthfront',
        pageNumber: intPage,
        boxes: intBoxes,
        owner,
        labelMappings: opts?.labelMappings,
      }),
    );

    const checks: ArithmeticCheck[] = [];
    const warnings: DomainWarning[] = [];
    const mTot = new RegExp(`Total\\s+Interest[^\\d\\n$-]*${MONEY_RE}`, 'i').exec(p3Text);
    if (mTot?.[1] && (intBoxes['1'] !== undefined || intBoxes['3'] !== undefined)) {
      const p3Total = parseDollarsToCents(mTot[1]);
      const b1 = intBoxes['1']?.[0] ?? 0;
      const b3 = intBoxes['3']?.[0] ?? 0;
      const expectedSum = b1 + b3;
      const ok = p3Total === expectedSum || (b3 > 0 && p3Total === b1);
      checks.push({
        check: 'wealthfront_page3_total_interest_crosscheck',
        name: 'wealthfront_page3_total_interest_crosscheck',
        passed: ok,
        expected: expectedSum,
        actual: p3Total,
      });
      if (!ok) {
        warnings.push({
          code: 'wealthfront_interest_mismatch',
          severity: 'warning',
          title: 'Wealthfront 1099-INT Total Interest mismatch',
          message: `Page 3 Total Interest (${p3Total}) != Page 2 Box 1 + Box 3 (${expectedSum}).`,
        });
      }
    }

    const suffix = accountLast4 ? ` (${accountLast4})` : '';
    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'form_1099_consolidated',
      docOwner: owner,
      taxYear,
      institution: 'Wealthfront',
      accountLast4,
      taxWrapper: 'taxable',
      confidence: 0.98,
      parseStatus: 'parsed',
      lineItems: items,
      warnings,
      arithmeticChecks: checks,
      suggestedFolderCategory: '1099s',
      suggestedFilename: `Form 1099 - Wealthfront${suffix}.pdf`,
    });
  }
}
