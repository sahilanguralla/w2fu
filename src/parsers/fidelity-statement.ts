import type {
  ArithmeticCheck,
  DocumentPageRecord,
  DomainWarning,
  LabelMappingRecord,
  OwnerRole,
  TaxWrapper,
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
  tryParseDollarsToCents,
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

const PERIOD_RANGE_RE =
  /\b(January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sept|Sep|October|Oct|November|Nov|December|Dec)\.?\s+(\d{1,2}),?\s+(20\d{2})\s*(?:[-–—]|to)\s*(January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sept|Sep|October|Oct|November|Nov|December|Dec)\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i;

const FILENAME_DATE_RE = /Statement(\d{2})(\d{2})(20\d{2})\.pdf$/i;

const ACCOUNT_NUM_RE_G = /Account\s*#\s*([A-Z0-9]{1,5}-[A-Z0-9]{4,12})\b/gi;
const ACCOUNT_NUM_RE = /Account\s*#\s*([A-Z0-9]{1,5}-[A-Z0-9]{4,12})\b/i;

const DISCLOSURE_HEADER_RE =
  /^(?:important\s+information|additional\s+information(?:\s+and\s+endnotes)?|information\s+about\s+your\s+fidelity\s+statement|legal\s+disclosures?|terms\s+and\s+conditions|glossary|endnotes)\b/i;

const SECTION_STOP_RE =
  /^(?:Realized\s+Gains|Holdings\b|Total\s+Holdings|Total\s+Mutual\s+Funds|Total\s+Stocks|Total\s+(?:Stock|Bond|Short-?term|Core|Equity|Other|Exchange|Common)\b|Estimated\s+Cash\s+Flow|Estimated\s+Annual\s+Income|Rolling\s+12|Account\s+Summary|Activity\b|Core\s+Account|Exchange\s+Traded|Mutual\s+Funds\b|Stocks\b|Bonds\b|Important\s+Information|Additional\s+Information|Information\s+About\s+Your\s+Fidelity\s+Statement|Legal\s+Disclosures?)/i;

const TWO_COL_TOKEN_RE =
  /(?:\(?[+-]?\$?[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?-?\)?|--|[—–-])/g;

function toIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function extractPeriod(
  fullText: string,
  filename: string,
): { start: string | null; end: string | null; taxYear: number | null } {
  const m = PERIOD_RANGE_RE.exec(fullText);
  if (m && m[1] && m[2] && m[3] && m[4] && m[5] && m[6]) {
    const sm = MONTH_MAP[m[1].toLowerCase()];
    const em = MONTH_MAP[m[4].toLowerCase()];
    if (sm && em) {
      const start = toIsoDate(Number(m[3]), sm, Number(m[2]));
      const end = toIsoDate(Number(m[6]), em, Number(m[5]));
      if (end) {
        return { start, end, taxYear: Number(m[6]) };
      }
    }
  }

  const mf = FILENAME_DATE_RE.exec(filename.trim());
  if (mf?.[1] && mf[2] && mf[3]) {
    const end = toIsoDate(Number(mf[3]), Number(mf[1]), Number(mf[2]));
    if (end) {
      return { start: null, end, taxYear: Number(mf[3]) };
    }
  }

  const mYr = /\b(20\d{2})\b/.exec(fullText);
  return { start: null, end: null, taxYear: mYr?.[1] ? Number(mYr[1]) : null };
}

function classifyWrapper(headerText: string): TaxWrapper {
  const lower = headerText.toLowerCase();
  if (/\broth\s+ira\b|\broth\b/i.test(lower)) {
    return 'roth';
  }
  if (/\b(?:traditional|rollover|sep|simple|inherited|contributory)\s+ira\b|\bira\b/i.test(lower)) {
    return 'tax_deferred_401k_ira';
  }
  if (/\b(?:health\s+savings|hsa)\b/i.test(lower)) {
    return 'hsa';
  }
  if (/\b(?:529\s+plan|529\s+college|college\s+savings)\b/i.test(lower)) {
    return '529';
  }
  return 'taxable';
}

function accountLast4FromNumber(acctNum: string): string {
  const alnum = acctNum.replace(/[^A-Za-z0-9]/g, '');
  return alnum.slice(-4);
}

function parseColumnToken(tok: string): number | null {
  const trimmed = tok.trim();
  if (!trimmed) return null;
  if (trimmed === '-' || trimmed === '--' || trimmed === '—' || trimmed === '–') {
    return 0;
  }
  return tryParseDollarsToCents(trimmed);
}

/**
 * Parse a 2-column ("This Period" and "Year-to-Date") row tail into [periodCents, ytdCents].
 */
function parseTwoColumnValues(tail: string): [number, number] | null {
  const tokens = tail.trim().match(TWO_COL_TOKEN_RE);
  if (!tokens || tokens.length < 2) return null;
  const periodCents = parseColumnToken(tokens[0]!);
  const ytdCents = parseColumnToken(tokens[1]!);
  if (periodCents === null || ytdCents === null) return null;
  return [periodCents, ytdCents];
}

interface IncomeSummaryRow {
  category: string;
  label: string;
  subsection: 'taxable' | 'tax_exempt' | 'non_taxable';
  periodCents: number;
  ytdCents: number;
  rawLine: string;
  pageNumber: number;
}

interface ParsedIncomeSummary {
  rows: IncomeSummaryRow[];
  printedTotalYtdCents: number | null;
}

interface ParsedRealizedGains {
  stNet: { periodCents: number; ytdCents: number; rawLine: string; pageNumber: number } | null;
  ltNet: { periodCents: number; ytdCents: number; rawLine: string; pageNumber: number } | null;
  stWash: { periodCents: number; ytdCents: number; rawLine: string; pageNumber: number } | null;
  ltWash: { periodCents: number; ytdCents: number; rawLine: string; pageNumber: number } | null;
}

interface AccountSection {
  accountNumber: string;
  accountLast4: string;
  accountName: string;
  taxWrapper: TaxWrapper;
  pages: Array<{ pageNumber: number; text: string }>;
}

function parseIncomeSummaryFromPages(
  sectionPages: ReadonlyArray<{ pageNumber: number; text: string }>,
): ParsedIncomeSummary {
  const rows: IncomeSummaryRow[] = [];
  let printedTotalYtdCents: number | null = null;

  for (const page of sectionPages) {
    const lines = page.text.split(/\r?\n/);
    let inIncome = false;
    let subsection: 'taxable' | 'tax_exempt' | 'non_taxable' = 'taxable';

    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;

      if (/^Income\s+Summary(?:\s*$|\s+Asset\s+Allocation|\s+This\s+Period)/i.test(line)) {
        inIncome = true;
        subsection = 'taxable';
        continue;
      }
      if (!inIncome) continue;

      if (SECTION_STOP_RE.test(line)) {
        inIncome = false;
        continue;
      }

      if (/^This\s+Period\b/i.test(line)) continue;
      if (/^Tax-?exempt\b/i.test(line)) {
        subsection = 'tax_exempt';
        continue;
      }
      if (/^Taxable\b/i.test(line)) {
        subsection = 'taxable';
        continue;
      }
      if (/^Tax-?(?:free|deferred)\b/i.test(line)) {
        subsection = 'non_taxable';
        continue;
      }

      const mTotal = /^Total(?:\s+Income)?\b(.*)$/i.exec(line);
      if (mTotal?.[1]) {
        const vals = parseTwoColumnValues(mTotal[1]);
        if (vals) {
          printedTotalYtdCents = vals[1];
        }
        inIncome = false;
        continue;
      }

      const rowDefs: Array<[RegExp, () => [string, string]]> = [
        [
          /^Dividends\b(.*)$/i,
          () =>
            subsection === 'tax_exempt'
              ? ['exempt_interest_dividend', 'Tax-Exempt Dividends']
              : ['dividend_ordinary', 'Dividends'],
        ],
        [
          /^Interest\b(.*)$/i,
          () =>
            subsection === 'tax_exempt'
              ? ['interest_tax_exempt', 'Tax-Exempt Interest']
              : ['interest_income', 'Interest'],
        ],
        [
          /^Short-?term\s+Cap(?:ital)?\s+Gains?\b(.*)$/i,
          () => ['cap_gain_short_term', 'Short-Term Capital Gains'],
        ],
        [
          /^Long-?term\s+Cap(?:ital)?\s+Gains?\b(.*)$/i,
          () => ['cap_gain_distrib', 'Long-Term Capital Gain Distributions'],
        ],
      ];

      for (const [re, metaFn] of rowDefs) {
        const m = re.exec(line);
        if (!m?.[1]) continue;
        const vals = parseTwoColumnValues(m[1]);
        if (!vals) continue;
        const [category, label] = metaFn();
        rows.push({
          category,
          label,
          subsection,
          periodCents: vals[0],
          ytdCents: vals[1],
          rawLine: line,
          pageNumber: page.pageNumber,
        });
        break;
      }
    }
  }

  return { rows, printedTotalYtdCents };
}

function parseRealizedGainsFromPages(
  sectionPages: ReadonlyArray<{ pageNumber: number; text: string }>,
): ParsedRealizedGains {
  const out: ParsedRealizedGains = {
    stNet: null,
    ltNet: null,
    stWash: null,
    ltWash: null,
  };

  for (const page of sectionPages) {
    const lines = page.text.split(/\r?\n/);
    let inRealized = false;

    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;

      if (/^Realized\s+Gains\s+and\s+Losses(?:\s+from\s+Sales)?\b/i.test(line)) {
        inRealized = true;
        continue;
      }
      if (!inRealized) continue;

      if (/^Income\s+Summary\b/i.test(line) || SECTION_STOP_RE.test(line)) {
        inRealized = false;
        continue;
      }

      if (/^This\s+Period\b/i.test(line)) continue;

      const mStNet = /^Net\s+Short-?term(?:\s+Gain\s*\/?\s*\(?Loss\)?)?\b(.*)$/i.exec(line);
      if (mStNet?.[1]) {
        const vals = parseTwoColumnValues(mStNet[1]);
        if (vals) {
          out.stNet = {
            periodCents: vals[0],
            ytdCents: vals[1],
            rawLine: line,
            pageNumber: page.pageNumber,
          };
        }
        continue;
      }

      const mLtNet = /^Net\s+Long-?term(?:\s+Gain\s*\/?\s*\(?Loss\)?)?\b(.*)$/i.exec(line);
      if (mLtNet?.[1]) {
        const vals = parseTwoColumnValues(mLtNet[1]);
        if (vals) {
          out.ltNet = {
            periodCents: vals[0],
            ytdCents: vals[1],
            rawLine: line,
            pageNumber: page.pageNumber,
          };
        }
        continue;
      }

      const mStWash = /^Short-?term\s+Disallowed\s+Loss\b(.*)$/i.exec(line);
      if (mStWash?.[1]) {
        const vals = parseTwoColumnValues(mStWash[1]);
        if (vals) {
          out.stWash = {
            periodCents: vals[0],
            ytdCents: vals[1],
            rawLine: line,
            pageNumber: page.pageNumber,
          };
        }
        continue;
      }

      const mLtWash = /^Long-?term\s+Disallowed\s+Loss\b(.*)$/i.exec(line);
      if (mLtWash?.[1]) {
        const vals = parseTwoColumnValues(mLtWash[1]);
        if (vals) {
          out.ltWash = {
            periodCents: vals[0],
            ytdCents: vals[1],
            rawLine: line,
            pageNumber: page.pageNumber,
          };
        }
      }
    }
  }

  return out;
}

/** Deterministic Tier 1 parser for consolidated monthly Fidelity Investment Report PDFs. */
export class FidelityInvestmentReportParser implements BaseParser {
  readonly name = 'fidelity_investment_report';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const normTexts = pages.map((p) => normalizeCidText(String(p.raw_text ?? '')).toLowerCase());
    const fullLower = normTexts.join('\n');
    const leadLower = normTexts.slice(0, 2).join('\n');

    // Check only lead pages for Form 1099 / 401(k) so back-page tax disclosures mentioning
    // Form 1099 or 1099-B on monthly Investment Reports never cause a false rejection.
    if (
      leadLower.includes('form 1099') ||
      leadLower.includes('tax reporting statement') ||
      leadLower.includes('1099-div') ||
      leadLower.includes('1099-int') ||
      leadLower.includes('1099-b') ||
      leadLower.includes('1099-r') ||
      leadLower.includes('1099-misc') ||
      (leadLower.includes('fidelity netbenefits') && leadLower.includes('401(k) plan'))
    ) {
      return 0.0;
    }

    const hasReport = leadLower.includes('investment report');
    const hasFidelity =
      fullLower.includes('fidelity brokerage services') ||
      fullLower.includes('national financial services') ||
      fullLower.includes('fidelity.com/statements') ||
      fullLower.includes('information about your fidelity statement');

    if (hasReport && hasFidelity) {
      return 0.97;
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const labelMappings = opts?.labelMappings;
    const normPages = pages.map((p, idx) => ({
      pageNumber: Number(p.page_number || idx + 1),
      text: normalizeCidText(String(p.raw_text ?? '')),
    }));
    const fullText = normPages.map((p) => p.text).join('\n');
    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';
    const { start: periodStart, end: periodEnd, taxYear } = extractPeriod(fullText, filename);

    // Segment pages into Portfolio Summary vs per-account sections, skipping legal disclosures
    const portfolioSummaryPages: Array<{ pageNumber: number; text: string }> = [];
    const accountMap = new Map<string, AccountSection>();
    const accountOrder: string[] = [];
    let currentAccountKey: string | null = null;
    let fallbackSingleAccount: {
      accountNumber: string;
      accountLast4: string;
      accountName: string;
      taxWrapper: TaxWrapper;
    } | null = null;

    for (const page of normPages) {
      const nonEmptyLines = page.text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const topLines = nonEmptyLines.slice(0, 6);
      const hasDisclosureHeader = topLines.some((l) => DISCLOSURE_HEADER_RE.test(l));
      const uniqueAcctNums = Array.from(
        new Set(
          Array.from(page.text.matchAll(ACCOUNT_NUM_RE_G))
            .map((m) => (m[1] ?? '').toUpperCase())
            .filter(Boolean),
        ),
      );

      if (hasDisclosureHeader) {
        currentAccountKey = null;
        continue;
      }

      const hasPortfolioSummary = /\bPortfolio\s+Summary\b/i.test(page.text);
      if (
        hasPortfolioSummary &&
        (uniqueAcctNums.length !== 1 || /\bAccount\s+Summary\b/i.test(page.text))
      ) {
        portfolioSummaryPages.push(page);
        currentAccountKey = null;
        continue;
      }

      // Single-account page that also bears "Portfolio Summary" (e.g., 1-page single-account report)
      if (hasPortfolioSummary && uniqueAcctNums.length === 1) {
        const acctNum = uniqueAcctNums[0]!;
        const acctIdx = nonEmptyLines.findIndex((l) => ACCOUNT_NUM_RE.test(l));
        const acctName =
          acctIdx > 0 && !/INVESTMENT\s+REPORT|Fidelity|20\d{2}/i.test(nonEmptyLines[acctIdx - 1]!)
            ? nonEmptyLines[acctIdx - 1]!
            : 'Brokerage Account';
        const headerCtx = nonEmptyLines.slice(0, Math.min(nonEmptyLines.length, 10)).join('\n');
        fallbackSingleAccount = {
          accountNumber: acctNum,
          accountLast4: accountLast4FromNumber(acctNum),
          accountName: acctName,
          taxWrapper: classifyWrapper(`${acctName}\n${headerCtx}`),
        };
        portfolioSummaryPages.push(page);
        currentAccountKey = null;
        continue;
      }

      // Per-account page: check top header lines for Account #
      const headerSlice = nonEmptyLines.slice(0, 12);
      const acctLineIdx = headerSlice.findIndex((l) => ACCOUNT_NUM_RE.test(l));
      if (acctLineIdx !== -1 && uniqueAcctNums.length === 1) {
        const acctNum = uniqueAcctNums[0]!;
        let section = accountMap.get(acctNum);
        if (!section) {
          const prevLine = acctLineIdx > 0 ? headerSlice[acctLineIdx - 1]! : '';
          const nextLine =
            acctLineIdx + 1 < headerSlice.length ? headerSlice[acctLineIdx + 1]! : '';
          const isHeaderBoilerplate = (s: string) =>
            !s || /INVESTMENT\s+REPORT|Fidelity\.com|20\d{2}/i.test(s);
          const cleanedNext = nextLine
            .replace(/^(?:Account\s+Summary|Holdings|Activity)\s+/i, '')
            .trim();
          const acctName = !isHeaderBoilerplate(prevLine)
            ? prevLine
            : !isHeaderBoilerplate(cleanedNext)
              ? cleanedNext
              : 'Brokerage Account';
          const wrapperHeader = headerSlice
            .slice(Math.max(0, acctLineIdx - 2), Math.min(headerSlice.length, acctLineIdx + 4))
            .join('\n');
          section = {
            accountNumber: acctNum,
            accountLast4: accountLast4FromNumber(acctNum),
            accountName: acctName,
            taxWrapper: classifyWrapper(wrapperHeader),
            pages: [],
          };
          accountMap.set(acctNum, section);
          accountOrder.push(acctNum);
        }
        section.pages.push(page);
        currentAccountKey = acctNum;
      } else if (currentAccountKey !== null) {
        const sec = accountMap.get(currentAccountKey);
        if (sec) sec.pages.push(page);
      }
    }

    const portfolioIncome = parseIncomeSummaryFromPages(portfolioSummaryPages);
    const items: ParsedLineItem[] = [];
    const perAccountIncomeTotals: Array<{ wrapper: TaxWrapper; ytdCents: number }> = [];
    let hasPerAccountIncomeRows = false;

    const emitIncomeRowsForSection = (
      rows: IncomeSummaryRow[],
      meta: {
        accountLast4: string;
        accountName: string;
        taxWrapper: TaxWrapper;
      },
    ) => {
      const isNonTaxableWrapper =
        meta.taxWrapper === 'roth' ||
        meta.taxWrapper === 'tax_deferred_401k_ira' ||
        meta.taxWrapper === '529';
      const isHsa = meta.taxWrapper === 'hsa';

      for (const row of rows) {
        const emitOne = (scope: 'period' | 'ytd' | 'informational', cents: number) => {
          if (cents === 0) return;
          const isExempt = row.subsection === 'tax_exempt';
          const taxableFed = isNonTaxableWrapper || isHsa || isExempt ? false : true;
          const taxableCa = isNonTaxableWrapper ? false : true;
          const jurisdiction = isNonTaxableWrapper ? 'all' : isHsa || isExempt ? 'ca' : 'all';

          const scopeTag = scope === 'ytd' ? 'YTD' : scope === 'period' ? 'Period' : 'Info';
          const acctTag = meta.accountLast4 ? ` (****${meta.accountLast4})` : '';
          const label = `Fidelity ${row.label}${acctTag} [${scopeTag}]`;
          const explanation = isNonTaxableWrapper
            ? `Informational income inside non-taxable ${meta.taxWrapper} account (${meta.accountName}).`
            : isHsa
              ? `HSA ${row.label.toLowerCase()} (${meta.accountName}): excluded Federal, taxable in California (non-conformity).`
              : `Fidelity monthly statement ${row.label.toLowerCase()} (${scopeTag.toLowerCase()}) for ${meta.accountName}.`;

          const item = createParsedLineItem({
            pageNumber: row.pageNumber,
            category: row.category,
            label,
            rawLine: row.rawLine,
            amountCents: cents,
            owner,
            jurisdiction,
            taxableFed,
            taxableCa,
            taxableNy: false,
            taxableFica: false,
            amountScope: scope,
            statementDate: periodEnd,
            payPeriodStart: periodStart,
            payPeriodEnd: periodEnd,
            explanation,
            sourceMetadata: {
              section: 'income_summary',
              subsection: row.subsection,
              account_last4: meta.accountLast4,
              account_name: meta.accountName,
              tax_wrapper: meta.taxWrapper,
            },
          });
          items.push(applyLabelMapping('Fidelity', label, item, labelMappings));
        };

        if (isNonTaxableWrapper) {
          // Record YTD (or period if YTD is 0) as informational non-taxable line item
          const infoCents = row.ytdCents !== 0 ? row.ytdCents : row.periodCents;
          emitOne('informational', infoCents);
        } else {
          emitOne('period', row.periodCents);
          emitOne('ytd', row.ytdCents);
        }
      }
    };

    const emitRealizedGainsForSection = (
      rg: ParsedRealizedGains,
      meta: {
        accountLast4: string;
        accountName: string;
        taxWrapper: TaxWrapper;
      },
    ) => {
      const isNonTaxableWrapper =
        meta.taxWrapper === 'roth' ||
        meta.taxWrapper === 'tax_deferred_401k_ira' ||
        meta.taxWrapper === '529';
      const isHsa = meta.taxWrapper === 'hsa';
      const acctTag = meta.accountLast4 ? ` (****${meta.accountLast4})` : '';

      const emitNet = (
        term: 'short' | 'long',
        net: { periodCents: number; ytdCents: number; rawLine: string; pageNumber: number } | null,
        wash: { periodCents: number; ytdCents: number; rawLine: string; pageNumber: number } | null,
      ) => {
        if (!net) return;
        const cat = term === 'short' ? 'cap_gain_short_term' : 'cap_gain_long_term';
        const title = term === 'short' ? 'Net Short-Term Gain/Loss' : 'Net Long-Term Gain/Loss';

        const emitScope = (
          scope: 'period' | 'ytd' | 'informational',
          cents: number,
          washCents: number,
        ) => {
          if (cents === 0) return;
          const scopeTag = scope === 'ytd' ? 'YTD' : scope === 'period' ? 'Period' : 'Info';
          const label = `Fidelity ${title}${acctTag} [${scopeTag}]`;
          const item = createParsedLineItem({
            pageNumber: net.pageNumber,
            category: cat,
            label,
            rawLine: net.rawLine,
            amountCents: cents,
            owner,
            jurisdiction: isHsa ? 'ca' : 'all',
            taxableFed: !isNonTaxableWrapper && !isHsa,
            taxableCa: !isNonTaxableWrapper,
            taxableNy: false,
            taxableFica: false,
            amountScope: scope,
            statementDate: periodEnd,
            payPeriodStart: periodStart,
            payPeriodEnd: periodEnd,
            explanation: `Fidelity realized ${term}-term net gain/(loss) from sales (already reflects wash-sale adjustments).`,
            sourceMetadata: {
              section: 'realized_gains',
              account_last4: meta.accountLast4,
              account_name: meta.accountName,
              tax_wrapper: meta.taxWrapper,
              wash_sale_disallowed_cents: washCents,
            },
          });
          items.push(applyLabelMapping('Fidelity', label, item, labelMappings));
        };

        if (isNonTaxableWrapper) {
          const infoCents = net.ytdCents !== 0 ? net.ytdCents : net.periodCents;
          emitScope('informational', infoCents, wash?.ytdCents ?? 0);
        } else {
          emitScope('period', net.periodCents, wash?.periodCents ?? 0);
          emitScope('ytd', net.ytdCents, wash?.ytdCents ?? 0);
        }
      };

      emitNet('short', rg.stNet, rg.stWash);
      emitNet('long', rg.ltNet, rg.ltWash);

      const emitWashInfo = (
        term: 'Short-Term' | 'Long-Term',
        wash: { periodCents: number; ytdCents: number; rawLine: string; pageNumber: number } | null,
      ) => {
        if (!wash) return;
        const cents = wash.ytdCents !== 0 ? wash.ytdCents : wash.periodCents;
        if (cents === 0) return;
        const label = `Fidelity ${term} Wash Sale Disallowed Loss${acctTag}`;
        const item = createParsedLineItem({
          pageNumber: wash.pageNumber,
          category: 'wash_sale_disallowed',
          label,
          rawLine: wash.rawLine,
          amountCents: cents,
          owner,
          jurisdiction: 'all',
          taxableFed: false,
          taxableCa: false,
          taxableNy: false,
          taxableFica: false,
          amountScope: 'informational',
          statementDate: periodEnd,
          payPeriodStart: periodStart,
          payPeriodEnd: periodEnd,
          explanation: `Informational ${term.toLowerCase()} wash sale disallowed loss (already netted in Net Gain/Loss; not double-added).`,
          sourceMetadata: {
            section: 'realized_gains',
            account_last4: meta.accountLast4,
            account_name: meta.accountName,
            tax_wrapper: meta.taxWrapper,
            period_disallowed_loss_cents: wash.periodCents,
            ytd_disallowed_loss_cents: wash.ytdCents,
          },
        });
        items.push(applyLabelMapping('Fidelity', label, item, labelMappings));
      };

      emitWashInfo('Short-Term', rg.stWash);
      emitWashInfo('Long-Term', rg.ltWash);
    };

    for (const acctKey of accountOrder) {
      const sec = accountMap.get(acctKey)!;
      const inc = parseIncomeSummaryFromPages(sec.pages);
      if (inc.rows.length > 0) {
        hasPerAccountIncomeRows = true;
        const secYtdSum =
          inc.printedTotalYtdCents !== null
            ? inc.printedTotalYtdCents
            : inc.rows.reduce((acc, r) => acc + r.ytdCents, 0);
        perAccountIncomeTotals.push({ wrapper: sec.taxWrapper, ytdCents: secYtdSum });
        emitIncomeRowsForSection(inc.rows, sec);
      }

      const rg = parseRealizedGainsFromPages(sec.pages);
      emitRealizedGainsForSection(rg, sec);
    }

    // Fallback to Portfolio Summary Income Summary ONLY when no per-account Income Summary exists
    if (!hasPerAccountIncomeRows && portfolioIncome.rows.length > 0) {
      const meta = fallbackSingleAccount ?? {
        accountLast4: '',
        accountName: 'Portfolio Summary',
        taxWrapper: 'taxable' as TaxWrapper,
      };
      emitIncomeRowsForSection(portfolioIncome.rows, meta);
    }

    // Cross-check Portfolio Summary Income YTD vs sum of per-account Income Summary YTD
    const arithmeticChecks: ArithmeticCheck[] = [];
    const warnings: DomainWarning[] = [];
    const portfolioYtd =
      portfolioIncome.printedTotalYtdCents !== null
        ? portfolioIncome.printedTotalYtdCents
        : portfolioIncome.rows.length > 0
          ? portfolioIncome.rows.reduce((acc, r) => acc + r.ytdCents, 0)
          : null;

    if (hasPerAccountIncomeRows && portfolioYtd !== null) {
      const taxableSum = perAccountIncomeTotals
        .filter((e) => e.wrapper === 'taxable')
        .reduce((acc, e) => acc + e.ytdCents, 0);
      const taxableAndHsaSum = perAccountIncomeTotals
        .filter((e) => e.wrapper === 'taxable' || e.wrapper === 'hsa')
        .reduce((acc, e) => acc + e.ytdCents, 0);
      const allSum = perAccountIncomeTotals.reduce((acc, e) => acc + e.ytdCents, 0);

      let actualSum = taxableSum;
      if (actualSum !== portfolioYtd && taxableAndHsaSum === portfolioYtd) {
        actualSum = taxableAndHsaSum;
      } else if (actualSum !== portfolioYtd && allSum === portfolioYtd) {
        actualSum = allSum;
      }

      const diff = actualSum - portfolioYtd;
      const passed = diff === 0;
      arithmeticChecks.push({
        check: 'fidelity_portfolio_vs_accounts_income_ytd',
        expected_cents: portfolioYtd,
        actual_cents: actualSum,
        diff_cents: diff,
        passed,
      });
      if (!passed) {
        warnings.push({
          code: 'fidelity_income_summary_mismatch',
          severity: 'warning',
          title: 'Fidelity Portfolio vs Per-Account Income Summary mismatch',
          message: `Per-account Income Summary YTD sum (${actualSum} cents) does not match Portfolio Summary YTD (${portfolioYtd} cents).`,
          details: { expected_cents: portfolioYtd, actual_cents: actualSum, diff_cents: diff },
        });
      }
    }

    const accountSummaries = accountOrder.map((k) => {
      const s = accountMap.get(k)!;
      return {
        account_last4: s.accountLast4,
        account_name: s.accountName,
        tax_wrapper: s.taxWrapper,
      };
    });
    if (accountSummaries.length === 0 && fallbackSingleAccount) {
      accountSummaries.push({
        account_last4: fallbackSingleAccount.accountLast4,
        account_name: fallbackSingleAccount.accountName,
        tax_wrapper: fallbackSingleAccount.taxWrapper,
      });
    }

    const isConsolidated = accountSummaries.length > 1;
    const topAccountLast4 =
      accountSummaries.length === 1 ? (accountSummaries[0]?.account_last4 ?? '') : '';
    const topWrapper: TaxWrapper =
      accountSummaries.length === 1
        ? (accountSummaries[0]?.tax_wrapper ?? 'taxable')
        : accountSummaries.some((a) => a.tax_wrapper === 'taxable')
          ? 'taxable'
          : (accountSummaries[0]?.tax_wrapper ?? 'taxable');

    const suggestedFilename = periodEnd
      ? `Fidelity Statement - ${periodEnd.slice(0, 7)}.pdf`
      : 'Fidelity Statement.pdf';

    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'brokerage_statement',
      docOwner: owner,
      taxYear,
      institution: 'Fidelity',
      accountLast4: topAccountLast4,
      taxWrapper: topWrapper,
      confidence: 0.97,
      parseStatus: 'parsed',
      lineItems: items,
      metadata: {
        is_consolidated: isConsolidated,
        statement_period_start: periodStart,
        statement_period_end: periodEnd,
        statement_date: periodEnd,
        accounts: accountSummaries,
        account_last4s: accountSummaries.map((a) => a.account_last4).filter(Boolean),
      },
      warnings,
      arithmeticChecks,
      suggestedFolderCategory: 'Brokerage',
      suggestedFilename,
    });
  }
}
