import type {
  DocumentPageRecord,
  GrantOwnerRole,
  HouseholdSettings,
  RsuVestingCadenceHint,
  RsuVestingPdfPreviewGrant,
  RsuVestingPdfPreviewResponse,
  RsuVestingPdfPreviewVest,
} from '@w2fu/shared';
import { inferOwnerFromText } from '../account-registry.js';
import { Decimal, ZERO, roundCents } from '../decimal.js';
import { normalizeCidText, parseDollarsToCents, parseUsDate } from './base.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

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

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DD_MON_YYYY_RE = /^(\d{1,2})-([A-Za-z]{3,9})-(\d{4})$/;
const MON_DD_YYYY_RE = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/;

const ANY_DATE_TOKEN_RE =
  /\b(\d{4}-\d{2}-\d{2}|\d{1,2}-[A-Za-z]{3,9}-\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4})\b/g;

const SUMMARY_PERIOD_RE =
  /Summary\s+Period:\s*(\d{1,2}-[A-Za-z]{3,9}-\d{4})\s+to\s+(\d{1,2}-[A-Za-z]{3,9}-\d{4})/i;

const SUMMARY_GRANT_ROW_RE =
  /^(.+?)\s+(\d{1,2}-[A-Za-z]{3,9}-\d{4})\s+([A-Za-z0-9][A-Za-z0-9_-]{2,})\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)(?:\s+([\d,]+(?:\.\d+)?))?(?:\s+\$?([\d,]+\.\d{2})(?:\s*USD)?)?/;

const TICKER_BLACKLIST = new Set([
  'USD',
  'CAD',
  'EUR',
  'GBP',
  'RSU',
  'RSUS',
  'PSU',
  'PSUS',
  'ESPP',
  'ISO',
  'NSO',
  'PDF',
  'USA',
  'INC',
  'LLC',
  'LTD',
  'CORP',
  'DATE',
  'PLAN',
  'NONE',
  'TOTAL',
  'SHARE',
  'GRANT',
  'VEST',
  'SHARES',
  'STOCK',
  'UNIT',
  'UNITS',
  'AWARD',
]);

const SKIP_VEST_ROW_RE =
  /\b(total|subtotal|starting\s+balance|ending\s+balance|opening\s+balance|closing\s+balance|grant\s+reason|summary\s+period|vest\s+date|vesting\s+date|release\s+date\s+shares|quantity\s+released|market\s+price\s+at\s+time)\b/i;

const VESTED_ONLY_STATUS_RE = /\b(vested|released|cancelled|canceled|forfeited|expired)\b/i;
const UNVESTED_STATUS_RE = /\b(unvested|scheduled|pending|future|upcoming|open)\b/i;

export interface ParseShareworksVestingOptions {
  asOfDate: string;
  householdSettings?: HouseholdSettings | null;
}

function buildValidIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseFlexibleDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const isoM = ISO_DATE_RE.exec(trimmed);
  if (isoM) {
    return buildValidIsoDate(Number(isoM[1]), Number(isoM[2]), Number(isoM[3]));
  }

  const ddMonM = DD_MON_YYYY_RE.exec(trimmed);
  if (ddMonM) {
    const mon = MONTH_MAP[ddMonM[2]!.toLowerCase()];
    if (mon !== undefined) {
      return buildValidIsoDate(Number(ddMonM[3]), mon, Number(ddMonM[1]));
    }
  }

  const monDdM = MON_DD_YYYY_RE.exec(trimmed);
  if (monDdM) {
    const mon = MONTH_MAP[monDdM[1]!.toLowerCase()];
    if (mon !== undefined) {
      return buildValidIsoDate(Number(monDdM[3]), mon, Number(monDdM[2]));
    }
  }

  return parseUsDate(trimmed);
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

function diffDaysIso(laterIso: string, earlierIso: string): number {
  const a = Date.parse(`${laterIso}T00:00:00Z`);
  const b = Date.parse(`${earlierIso}T00:00:00Z`);
  return Math.round((a - b) / MS_PER_DAY);
}

function addMonthsClamped(isoDate: string, months: number, targetDay?: number): string {
  const [y = 2026, m = 1, d = 1] = isoDate.split('-').map(Number);
  const totalMonths = y * 12 + (m - 1) + months;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  const lastDay = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
  const desiredDay = targetDay !== undefined ? targetDay : d;
  const clampedDay = Math.max(1, Math.min(desiredDay, lastDay));
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function addYearsIso(isoDate: string, years: number): string {
  return addMonthsClamped(isoDate, years * 12);
}

function medianNumber(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function medianDecimal(values: InstanceType<typeof Decimal>[]): InstanceType<typeof Decimal> {
  if (values.length === 0) return ZERO;
  const sorted = [...values].sort((a, b) => a.cmp(b));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return sorted[mid - 1]!.plus(sorted[mid]!).div(2);
}

function inferCadenceFromDates(sortedIsoDates: string[]): RsuVestingCadenceHint {
  const uniqueDates = Array.from(new Set(sortedIsoDates)).sort();
  if (uniqueDates.length < 2) return 'unknown';
  const gaps: number[] = [];
  for (let i = 1; i < uniqueDates.length; i += 1) {
    const gap = diffDaysIso(uniqueDates[i]!, uniqueDates[i - 1]!);
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return 'unknown';
  const med = medianNumber(gaps);
  if (med >= 25 && med <= 35) return 'monthly';
  if (med >= 80 && med <= 100) return 'quarterly';
  if (med >= 350 && med <= 380) return 'annual';
  return 'unknown';
}

function cadenceToMonths(cadence: RsuVestingCadenceHint): number {
  if (cadence === 'monthly') return 1;
  if (cadence === 'annual') return 12;
  return 3;
}

function inferOwnerRole(
  fullText: string,
  householdSettings?: HouseholdSettings | null,
): GrantOwnerRole {
  const inferred = inferOwnerFromText(fullText, householdSettings);
  return inferred === 'spouse' ? 'spouse' : 'user';
}

function extractTickerFromText(text: string): string {
  const patterns: RegExp[] = [
    /\bTicker(?:\s+Symbol)?\s*[:#-]\s*([A-Z][A-Z0-9.-]{0,9})\b/,
    /\bStock\s+Symbol\s*[:#-]\s*([A-Z][A-Z0-9.-]{0,9})\b/,
    /\bSymbol\s*[:#-]\s*([A-Z][A-Z0-9.-]{0,9})\b/,
    /\b(?:Company|Issuer|Security)\s*[:#-][^\n]{1,60}\(([A-Z]{1,5}(?:\.[A-Z])?)\)/,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) {
      const candidate = m[1].trim().toUpperCase();
      if (!TICKER_BLACKLIST.has(candidate)) {
        return candidate;
      }
    }
  }
  return '';
}

function extractPriceCentsFromText(text: string): number | null {
  const patterns: RegExp[] = [
    /(?:Current|Market|Closing|Share|Stock|Fair\s+Market)\s+Price[^$\n]{0,24}\$([\d,]+\.\d{2,4})/i,
    /Price\s+as\s+of[^$\n]{0,30}\$([\d,]+\.\d{2,4})/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) {
      try {
        const cents = parseDollarsToCents(m[1]);
        if (cents > 0) return cents;
      } catch {
        // ignore invalid match
      }
    }
  }
  return null;
}

function normalizeShareString(dec: InstanceType<typeof Decimal>): string {
  return dec
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .toFixed()
    .replace(/(\.\d*?[1-9])0+$/, '$1')
    .replace(/\.0+$/, '');
}

function collectNormalizedLines(pages: DocumentPageRecord[]): {
  fullText: string;
  pageTexts: string[];
  allLines: string[];
} {
  const pageTexts = pages.map((p) => normalizeCidText(String(p.raw_text ?? '')));
  const fullText = pageTexts.join('\n');
  const allLines: string[] = [];
  for (const txt of pageTexts) {
    for (const ln of txt.split(/\r?\n/)) {
      const trimmed = ln.trim();
      if (trimmed) allLines.push(trimmed);
    }
  }
  // Include table rows as synthetic pipe-separated lines if raw_text was sparse
  for (const page of pages) {
    for (const table of page.tables_json ?? []) {
      for (const row of table) {
        const joined = row
          .map((cell) => normalizeCidText(String(cell ?? '')).trim())
          .filter(Boolean)
          .join('  ');
        if (joined && !allLines.includes(joined)) {
          allLines.push(joined);
        }
      }
    }
  }
  return { fullText, pageTexts, allLines };
}

function looksLikeGrantIdToken(tok: string): boolean {
  const cleaned = tok.replace(/^[:#([]+|[:#)\],;]+$/g, '');
  if (cleaned.length < 3 || cleaned.length > 36) return false;
  if (/^\$?[\d,]+(?:\.\d+)?$/.test(cleaned)) return false;
  if (
    /^(?:RSU|RSUS|PSU|ESPP|USD|UNVESTED|VESTED|SCHEDULED|PENDING|FUTURE|ACTIVE|OPEN|RELEASED|SHARES|UNITS)$/i.test(
      cleaned,
    )
  ) {
    return false;
  }
  // Typical Shareworks grant IDs have at least one digit and one letter or hyphen (e.g. G20001, RSU-2025-01, 2025-NH-01, A1234)
  return (
    /[A-Za-z]/.test(cleaned) && /\d/.test(cleaned) && /^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(cleaned)
  );
}

interface ParsedScheduleGrantAcc {
  grantLabel: string;
  grantDate: string | null;
  ticker: string;
  impliedPriceCents: number | null;
  vestsByDate: Map<string, InstanceType<typeof Decimal>>;
}

function tryParseVestingSchedule(
  allLines: string[],
  fullText: string,
  asOfDate: string,
  defaultOwner: GrantOwnerRole,
): RsuVestingPdfPreviewGrant[] {
  const lowered = fullText.toLowerCase();
  const isAccountSummaryWithoutExplicitSchedule =
    lowered.includes('account summary') &&
    lowered.includes('summary period:') &&
    !lowered.includes('vesting schedule') &&
    !lowered.includes('vesting detail') &&
    !lowered.includes('future vest') &&
    !lowered.includes('scheduled vest');
  if (isAccountSummaryWithoutExplicitSchedule) {
    return [];
  }

  const hasScheduleSignal =
    lowered.includes('vesting schedule') ||
    lowered.includes('vesting detail') ||
    lowered.includes('grant detail') ||
    lowered.includes('award detail') ||
    lowered.includes('future vest') ||
    lowered.includes('scheduled vest') ||
    ((lowered.includes('vest date') ||
      lowered.includes('vesting date') ||
      lowered.includes('release date')) &&
      (lowered.includes('unvested') ||
        lowered.includes('scheduled') ||
        lowered.includes('shares') ||
        lowered.includes('quantity') ||
        lowered.includes('units')));

  if (!hasScheduleSignal) {
    return [];
  }

  const docTicker = extractTickerFromText(fullText);
  const docPriceCents = extractPriceCentsFromText(fullText);

  const grantsMap = new Map<string, ParsedScheduleGrantAcc>();
  const ensureGrant = (
    label: string,
    grantDate: string | null,
    ticker: string,
    priceCents: number | null,
  ): ParsedScheduleGrantAcc => {
    const key = label.trim().toLowerCase();
    let acc = grantsMap.get(key);
    if (!acc) {
      acc = {
        grantLabel: label.trim(),
        grantDate,
        ticker: ticker || docTicker,
        impliedPriceCents: priceCents ?? docPriceCents,
        vestsByDate: new Map(),
      };
      grantsMap.set(key, acc);
    } else {
      if (!acc.grantDate && grantDate) acc.grantDate = grantDate;
      if (!acc.ticker && ticker) acc.ticker = ticker;
      if (acc.impliedPriceCents === null && priceCents !== null) acc.impliedPriceCents = priceCents;
    }
    return acc;
  };

  let currentGrantLabel = '';
  let currentGrantDate: string | null = null;
  let currentTicker = docTicker;
  let currentPriceCents = docPriceCents;
  let headerHasVestedAndUnvestedCols = false;

  const grantHeaderRe =
    /(?:Grant|Award)\s+(?:No\.?|Number|ID|Name)\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9_./ -]{1,40})/i;
  const grantDateRe =
    /Grant\s+Date\s*[:#-]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}-[A-Za-z]{3,9}-\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4})/i;

  for (const line of allLines) {
    // Detect column headers like "Vest Date  Vested  Unvested"
    if (
      /\b(?:vest|vesting|release)\s+date\b/i.test(line) &&
      /\bvested\b/i.test(line) &&
      /\bunvested\b/i.test(line)
    ) {
      headerHasVestedAndUnvestedCols = true;
      continue;
    }

    // Check for Grant header metadata lines (e.g., "Grant No.: G20001  Grant Date: 03-Mar-2025  Ticker: ACME")
    const ghMatch = grantHeaderRe.exec(line);
    if (ghMatch?.[1]) {
      // Stop capture before sibling labels like "Grant Date", "Settlement Date", "Ticker", "Status", "Shares"
      const rawVal = ghMatch[1]
        .split(
          /\b(?:Grant\s+Date|Settlement\s+Date|Ticker|Stock\s+Symbol|Status|Vesting|Shares|Granted|Unvested|Price)\b/i,
        )[0]
        ?.trim();
      if (rawVal && rawVal.length >= 2 && !/^(?:No\.?|Number|ID|Name)$/i.test(rawVal)) {
        currentGrantLabel = rawVal;
      }
      const gdInHeader = grantDateRe.exec(line);
      if (gdInHeader?.[1]) {
        currentGrantDate = parseFlexibleDate(gdInHeader[1]);
      }
      const tickInHeader = extractTickerFromText(line);
      if (tickInHeader) currentTicker = tickInHeader;
      const pxInHeader = extractPriceCentsFromText(line);
      if (pxInHeader !== null) currentPriceCents = pxInHeader;
      // Do not treat pure header lines as vest rows
      continue;
    }

    const gdMatch = grantDateRe.exec(line);
    if (gdMatch?.[1]) {
      currentGrantDate = parseFlexibleDate(gdMatch[1]);
      const tickInLine = extractTickerFromText(line);
      if (tickInLine) currentTicker = tickInLine;
      const pxInLine = extractPriceCentsFromText(line);
      if (pxInLine !== null) currentPriceCents = pxInLine;
      continue;
    }

    const lineTicker = extractTickerFromText(line);
    if (lineTicker) currentTicker = lineTicker;
    const linePrice = extractPriceCentsFromText(line);
    if (linePrice !== null) currentPriceCents = linePrice;

    if (SKIP_VEST_ROW_RE.test(line)) {
      continue;
    }

    // Skip Account Summary Page 1 summary rows (Grant Reason | Grant Date | Grant No. | Granted | Released | Vested | Unvested)
    if (SUMMARY_GRANT_ROW_RE.test(line)) {
      continue;
    }

    // Check status keywords: skip rows explicitly marked Vested/Released/Cancelled without Unvested/Scheduled
    const hasVestedWord = VESTED_ONLY_STATUS_RE.test(line);
    const hasUnvestedWord = UNVESTED_STATUS_RE.test(line);
    if (hasVestedWord && !hasUnvestedWord) {
      continue;
    }

    // Find date token(s) on this line
    const dateMatches = Array.from(line.matchAll(new RegExp(ANY_DATE_TOKEN_RE.source, 'g')));
    if (dateMatches.length === 0) continue;

    // Pick the first valid date on the row as vest_date (if two dates and first looks like grant date before a grant ID, pick the future one)
    const parsedDates = dateMatches
      .map((m) => ({
        raw: m[1]!,
        iso: parseFlexibleDate(m[1]!),
        index: m.index ?? 0,
      }))
      .filter((d): d is { raw: string; iso: string; index: number } => d.iso !== null);

    if (parsedDates.length === 0) continue;

    const futureDates = parsedDates.filter((d) => d.iso > asOfDate);
    if (futureDates.length === 0) {
      // Strictly filter to future vests (vest_date > asOfDate)
      continue;
    }
    const vestDateObj = futureDates[0]!;
    const vestDate = vestDateObj.iso;

    // Remove all date substrings and dollar amounts to isolate grant ID and share numbers
    let remainder = line;
    for (const d of parsedDates) {
      remainder = remainder.replace(d.raw, ' ');
    }

    // Extract optional dollar values on the row (could be unit price or tranche value)
    const dollarValues: number[] = [];
    remainder = remainder.replace(/\$[\d,]+\.\d{2,4}(?:\s*USD)?/gi, (match) => {
      const numStr = match.replace(/[^\d.,]/g, '');
      try {
        const c = parseDollarsToCents(numStr);
        if (c > 0) dollarValues.push(c);
      } catch {
        // ignore
      }
      return ' ';
    });

    // Tokenize remaining text
    const tokens = remainder
      .split(/[\s|]+/)
      .map((t) => t.trim())
      .filter(Boolean);

    // Detect inline grant ID if present on the row
    let rowGrantLabel = currentGrantLabel;
    for (const tok of tokens) {
      if (looksLikeGrantIdToken(tok)) {
        rowGrantLabel = tok.replace(/^[:#([]+|[:#)\],;]+$/g, '');
        break;
      }
    }
    if (!rowGrantLabel) {
      rowGrantLabel = 'RSU-Grant-1';
    }

    // Collect plain numeric tokens (share candidates)
    const numericCandidates: InstanceType<typeof Decimal>[] = [];
    for (const tok of tokens) {
      if (!/^[\d,]+(?:\.\d{1,6})?$/.test(tok)) continue;
      const pair = toDecimalPair(tok);
      if (!pair) continue;
      numericCandidates.push(pair[0]);
    }
    if (numericCandidates.length === 0) continue;

    // Choose share count: if header had Vested + Unvested columns and there are >= 2 numbers, take the second (Unvested)
    let sharesDec: InstanceType<typeof Decimal>;
    if (headerHasVestedAndUnvestedCols && numericCandidates.length >= 2) {
      sharesDec = numericCandidates[1]!;
    } else {
      sharesDec = numericCandidates[0]!;
    }
    if (sharesDec.lte(ZERO)) continue;

    // Infer implied price if not already known and dollar value looks like price or total value
    let rowImpliedPrice = currentPriceCents;
    if (rowImpliedPrice === null && dollarValues.length === 1) {
      const dv = dollarValues[0]!;
      // If dollar value is much larger than shares, could be total value; if 2 dollar values, smaller is price
      rowImpliedPrice = roundCents(new Decimal(dv).div(sharesDec));
    } else if (rowImpliedPrice === null && dollarValues.length >= 2) {
      // Typically [price, totalValue] or [totalValue, price]
      const sortedDollars = [...dollarValues].sort((a, b) => a - b);
      const smaller = sortedDollars[0]!;
      const larger = sortedDollars[sortedDollars.length - 1]!;
      const expectedTotal = roundCents(sharesDec.mul(smaller));
      if (Math.abs(expectedTotal - larger) <= Math.max(100, Math.round(larger * 0.02))) {
        rowImpliedPrice = smaller;
      }
    }

    const rowGrantDate =
      parsedDates.length >= 2 && parsedDates[0]!.iso <= asOfDate
        ? parsedDates[0]!.iso
        : currentGrantDate;

    const acc = ensureGrant(rowGrantLabel, rowGrantDate, currentTicker, rowImpliedPrice);
    // Keep exact tranche shares per (grant, vest_date) without double-counting duplicate lines from table+raw_text
    if (!acc.vestsByDate.has(vestDate)) {
      acc.vestsByDate.set(vestDate, sharesDec);
    }
  }

  const grants: RsuVestingPdfPreviewGrant[] = [];
  for (const acc of grantsMap.values()) {
    const sortedDates = Array.from(acc.vestsByDate.keys()).sort();
    if (sortedDates.length === 0) continue;
    let totalShares = ZERO;
    const vests: RsuVestingPdfPreviewVest[] = [];
    for (const dt of sortedDates) {
      const s = acc.vestsByDate.get(dt)!;
      totalShares = totalShares.plus(s);
      vests.push({
        vest_date: dt,
        shares: normalizeShareString(s),
      });
    }
    grants.push({
      grant_label: acc.grantLabel,
      grant_date: acc.grantDate,
      owner: defaultOwner,
      ticker: acc.ticker,
      existing_grant_id: null,
      unvested_shares: normalizeShareString(totalShares),
      implied_price_cents: acc.impliedPriceCents,
      live_price_cents: null,
      source: 'exact_pdf',
      cadence_hint: inferCadenceFromDates(sortedDates),
      vests,
    });
  }

  grants.sort((a, b) => a.grant_label.localeCompare(b.grant_label));
  return grants;
}

interface AccountSummaryGrantRow {
  grantNo: string;
  grantDate: string;
  granted: number;
  released: number;
  unvestedDec: InstanceType<typeof Decimal>;
  unvestedValueCents: number | null;
}

interface AccountSummaryHistoricalRelease {
  grantLabel: string;
  grantDate: string;
  vestDate: string;
  grossDec: InstanceType<typeof Decimal>;
  releasePriceCents: number | null;
}

function parseAccountSummaryReleases(
  fullText: string,
  grantsByDate: Map<string, AccountSummaryGrantRow[]>,
): AccountSummaryHistoricalRelease[] {
  interface RawRel {
    grantLabel: string;
    grantDate: string;
    vestDate: string;
    grossDec: InstanceType<typeof Decimal>;
    releasePriceCents: number | null;
  }

  const rawReleases: RawRel[] = [];
  const headerMatches = Array.from(fullText.matchAll(/Share\s+Units\s*-\s*Release\s*\([^)]*\)/gi));

  for (let i = 0; i < headerMatches.length; i += 1) {
    const start = headerMatches[i]!.index ?? 0;
    const nextStart =
      i + 1 < headerMatches.length
        ? (headerMatches[i + 1]!.index ?? fullText.length)
        : fullText.length;
    let block = fullText.slice(start, nextStart);
    const stopIdx = block.search(
      /\bSummary\s+of\s+(?:Share\s+Holdings|Employee\s+Share\s+Purchase\s+Plan)\b/i,
    );
    if (stopIdx > 0) {
      block = block.slice(0, stopIdx);
    }

    const gn = /Grant\s+Name:\s*(.+?)(?:\s+Settlement\s+Date:|\r?\n|$)/i.exec(block);
    const gd = /Grant\s+Date:\s*(\d{1,2}-[A-Za-z]{3,9}-\d{4})/i.exec(block);
    const qr = /Quantity\s+Released:\s*([\d,]+(?:\.\d+)?)/i.exec(block);
    const rd = /Release\s+Date:\s*(\d{1,2}-[A-Za-z]{3,9}-\d{4})/i.exec(block);
    const rp = /Release\s+Price:\s*\$([\d,]+\.\d{2,4})\s+USD/i.exec(block);

    if (!gd || !qr || !rd) continue;
    const grantDate = parseFlexibleDate(gd[1]!);
    const vestDate = parseFlexibleDate(rd[1]!);
    const grossPair = toDecimalPair(qr[1]!);
    if (!grantDate || !vestDate || !grossPair || grossPair[0].lte(ZERO)) continue;

    let releasePriceCents: number | null = null;
    if (rp?.[1]) {
      try {
        releasePriceCents = parseDollarsToCents(rp[1]);
      } catch {
        releasePriceCents = null;
      }
    }

    rawReleases.push({
      grantLabel: gn?.[1]?.trim() || grantDate,
      grantDate,
      vestDate,
      grossDec: grossPair[0],
      releasePriceCents,
    });
  }

  // Disambiguate same-date grants using Page 1 grant sizes + multi-vest share distributions
  const byGrantDateAndVest = new Map<string, Map<string, RawRel[]>>();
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
    const unresolvedDates: RawRel[][] = [];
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

  return rawReleases;
}

function inferTypicalDayOfMonth(dates: string[], fallbackDate: string | null): number {
  if (dates.length > 0) {
    const counts = new Map<number, number>();
    for (const iso of dates) {
      const day = Number(iso.slice(8, 10));
      counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    let bestDay = Number(dates[dates.length - 1]!.slice(8, 10));
    let bestCount = -1;
    for (const [day, count] of counts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestDay = day;
      }
    }
    return bestDay;
  }
  if (fallbackDate) {
    return Number(fallbackDate.slice(8, 10));
  }
  return 15;
}

function generateInferredVestsForGrant(opts: {
  unvestedDec: InstanceType<typeof Decimal>;
  grantDate: string | null;
  asOfDate: string;
  periodEnd: string | null;
  histReleases: AccountSummaryHistoricalRelease[];
}): { cadenceHint: RsuVestingCadenceHint; vests: RsuVestingPdfPreviewVest[] } {
  const sortedHist = [...opts.histReleases].sort((a, b) => a.vestDate.localeCompare(b.vestDate));
  const histDates = sortedHist.map((r) => r.vestDate);
  const lastReleaseDate = histDates.length > 0 ? histDates[histDates.length - 1]! : null;

  // Determine cutoff = max(asOfDate, periodEnd, lastReleaseDate)
  let cutoffDate = opts.asOfDate;
  if (opts.periodEnd && opts.periodEnd > cutoffDate) cutoffDate = opts.periodEnd;
  if (lastReleaseDate && lastReleaseDate > cutoffDate) cutoffDate = lastReleaseDate;

  const hasEnoughHistory = sortedHist.length >= 2;
  const detectedCadence = hasEnoughHistory ? inferCadenceFromDates(histDates) : 'quarterly';
  const effectiveCadence: RsuVestingCadenceHint =
    detectedCadence === 'unknown' ? 'quarterly' : detectedCadence;
  const stepMonths = cadenceToMonths(effectiveCadence);
  const vestDay = inferTypicalDayOfMonth(histDates, opts.grantDate);

  // Compute first future vest date strictly after cutoffDate while preserving historical vest cycle
  let nextDate: string;
  if (lastReleaseDate) {
    nextDate = addMonthsClamped(lastReleaseDate, stepMonths, vestDay);
    let safety = 0;
    while (nextDate <= cutoffDate && safety < 240) {
      nextDate = addMonthsClamped(nextDate, stepMonths, vestDay);
      safety += 1;
    }
  } else if (opts.grantDate) {
    nextDate = addMonthsClamped(opts.grantDate, stepMonths, vestDay);
    let safety = 0;
    while (nextDate <= cutoffDate && safety < 240) {
      nextDate = addMonthsClamped(nextDate, stepMonths, vestDay);
      safety += 1;
    }
  } else {
    nextDate = addMonthsClamped(cutoffDate, stepMonths, vestDay);
    if (nextDate <= cutoffDate) {
      nextDate = addMonthsClamped(nextDate, stepMonths, vestDay);
    }
  }

  const vests: RsuVestingPdfPreviewVest[] = [];

  if (hasEnoughHistory) {
    const medianTranche = medianDecimal(sortedHist.map((r) => r.grossDec));
    const maxTranches = 60;
    if (medianTranche.gt(ZERO) && opts.unvestedDec.div(medianTranche).lte(maxTranches)) {
      let remaining = opts.unvestedDec;
      let cursorDate = nextDate;
      while (remaining.gt(ZERO) && vests.length < maxTranches) {
        const isLastAllowed = vests.length === maxTranches - 1;
        const tranche = isLastAllowed || remaining.lte(medianTranche) ? remaining : medianTranche;
        vests.push({
          vest_date: cursorDate,
          shares: normalizeShareString(tranche),
        });
        remaining = remaining.minus(tranche);
        cursorDate = addMonthsClamped(cursorDate, stepMonths, vestDay);
      }
      return { cadenceHint: effectiveCadence, vests };
    }
  }

  // Fallback (< 2 historical releases or extreme tranche count): quarterly over remaining 4-year window
  const fallbackStepMonths = hasEnoughHistory ? stepMonths : 3;
  const fallbackCadence: RsuVestingCadenceHint = hasEnoughHistory ? effectiveCadence : 'quarterly';
  const fourYearEnd = opts.grantDate ? addYearsIso(opts.grantDate, 4) : addYearsIso(cutoffDate, 4);

  const dates: string[] = [];
  let cursorDate = nextDate;
  if (fourYearEnd > cutoffDate) {
    while (cursorDate <= fourYearEnd && dates.length < 16) {
      dates.push(cursorDate);
      cursorDate = addMonthsClamped(cursorDate, fallbackStepMonths, vestDay);
    }
  }
  if (dates.length === 0) {
    // Grant is past its 4-year mark or has < 1 period left; allocate 4 quarterly tranches (1 year)
    for (let i = 0; i < 4; i += 1) {
      dates.push(cursorDate);
      cursorDate = addMonthsClamped(cursorDate, fallbackStepMonths, vestDay);
    }
  }

  const count = dates.length;
  const useIntegerTranches = opts.unvestedDec.isInteger() && opts.unvestedDec.gte(count);
  const baseTranche = useIntegerTranches
    ? opts.unvestedDec.div(count).floor()
    : opts.unvestedDec.div(count).toDecimalPlaces(4, Decimal.ROUND_DOWN);

  if (baseTranche.lte(ZERO)) {
    vests.push({
      vest_date: dates[0]!,
      shares: normalizeShareString(opts.unvestedDec),
    });
    return { cadenceHint: fallbackCadence, vests };
  }

  let allocated = ZERO;
  for (let i = 0; i < count; i += 1) {
    const isLast = i === count - 1;
    const tranche = isLast ? opts.unvestedDec.minus(allocated) : baseTranche;
    allocated = allocated.plus(tranche);
    vests.push({
      vest_date: dates[i]!,
      shares: normalizeShareString(tranche),
    });
  }

  return { cadenceHint: fallbackCadence, vests };
}

function tryParseAccountSummary(
  pageTexts: string[],
  fullText: string,
  asOfDate: string,
  defaultOwner: GrantOwnerRole,
): { grants: RsuVestingPdfPreviewGrant[]; warnings: string[] } | null {
  const lowered = fullText.toLowerCase();
  const hasSummarySignal =
    (lowered.includes('account summary') && lowered.includes('summary period:')) ||
    lowered.includes('grant reason') ||
    lowered.includes('unvested value');

  if (!hasSummarySignal) return null;

  let periodEnd: string | null = null;
  const pm = SUMMARY_PERIOD_RE.exec(fullText);
  if (pm?.[2]) {
    periodEnd = parseFlexibleDate(pm[2]);
  }

  const grantsByDate = new Map<string, AccountSummaryGrantRow[]>();
  const allRows: AccountSummaryGrantRow[] = [];
  const seenGrantNos = new Set<string>();

  // Scan pages until RSU - Activity / Share Units - Release section begins
  for (const txt of pageTexts) {
    for (const rawLine of txt.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const gm = SUMMARY_GRANT_ROW_RE.exec(line);
      if (!gm || !gm[2] || !gm[3] || !gm[4] || !gm[5] || !gm[7]) continue;
      const grantDateIso = parseFlexibleDate(gm[2]);
      if (!grantDateIso) continue;
      const grantNo = gm[3].trim();
      if (seenGrantNos.has(grantNo.toLowerCase())) continue;
      seenGrantNos.add(grantNo.toLowerCase());

      const unvestedPair = toDecimalPair(gm[7]);
      const unvestedDec = unvestedPair ? unvestedPair[0] : ZERO;
      let unvestedValueCents: number | null = null;
      if (gm[9]) {
        try {
          unvestedValueCents = Math.abs(parseDollarsToCents(gm[9]));
        } catch {
          unvestedValueCents = null;
        }
      }

      const row: AccountSummaryGrantRow = {
        grantNo,
        grantDate: grantDateIso,
        granted: Number(gm[4].replaceAll(',', '')),
        released: Number(gm[5].replaceAll(',', '')),
        unvestedDec,
        unvestedValueCents,
      };
      allRows.push(row);
      const list = grantsByDate.get(grantDateIso);
      if (list) list.push(row);
      else grantsByDate.set(grantDateIso, [row]);
    }
  }

  if (allRows.length === 0) return null;

  for (const list of grantsByDate.values()) {
    list.sort(
      (a, b) =>
        a.granted - b.granted || a.released - b.released || a.grantNo.localeCompare(b.grantNo),
    );
  }

  const unvestedRows = allRows.filter((r) => r.unvestedDec.gt(ZERO));
  if (unvestedRows.length === 0) {
    return {
      grants: [],
      warnings: [
        'Shareworks Account Summary detected, but all listed RSU grants show 0 unvested shares.',
      ],
    };
  }

  const histReleases = parseAccountSummaryReleases(fullText, grantsByDate);
  const releasesByGrant = new Map<string, AccountSummaryHistoricalRelease[]>();
  for (const rel of histReleases) {
    const key = rel.grantLabel.trim().toLowerCase();
    const list = releasesByGrant.get(key);
    if (list) list.push(rel);
    else releasesByGrant.set(key, [rel]);
  }

  const docTicker = extractTickerFromText(fullText);
  const docPriceCents = extractPriceCentsFromText(fullText);
  const latestReleasePriceCents =
    histReleases.length > 0
      ? ([...histReleases]
          .sort((a, b) => b.vestDate.localeCompare(a.vestDate))
          .find((r) => r.releasePriceCents !== null)?.releasePriceCents ?? null)
      : null;

  const grants: RsuVestingPdfPreviewGrant[] = [];
  for (const row of unvestedRows) {
    const grantHist = releasesByGrant.get(row.grantNo.toLowerCase()) ?? [];
    const impliedPriceCents =
      row.unvestedValueCents !== null && row.unvestedValueCents > 0 && row.unvestedDec.gt(ZERO)
        ? roundCents(new Decimal(row.unvestedValueCents).div(row.unvestedDec))
        : (docPriceCents ?? latestReleasePriceCents);

    const { cadenceHint, vests } = generateInferredVestsForGrant({
      unvestedDec: row.unvestedDec,
      grantDate: row.grantDate,
      asOfDate,
      periodEnd,
      histReleases: grantHist,
    });

    grants.push({
      grant_label: row.grantNo,
      grant_date: row.grantDate,
      owner: defaultOwner,
      ticker: docTicker,
      existing_grant_id: null,
      unvested_shares: normalizeShareString(row.unvestedDec),
      implied_price_cents: impliedPriceCents,
      live_price_cents: null,
      source: 'inferred_cadence',
      cadence_hint: cadenceHint,
      vests,
    });
  }

  grants.sort((a, b) => a.grant_label.localeCompare(b.grant_label));

  return {
    grants,
    warnings: [
      'Shareworks Account Summary PDF detected (does not include exact future vest dates). Future vest dates and share tranches were inferred from historical release cadence and can be edited before saving.',
    ],
  };
}

/**
 * Parse Solium Shareworks / Morgan Stanley at Work PDFs into an editable preview of
 * future unvested RSU tranches. Supports:
 *   1. Vesting Schedule / Grant Detail PDFs (exact future vest dates -> source: 'exact_pdf')
 *   2. Account Summary PDFs (Page 1 unvested totals + inferred release cadence -> source: 'inferred_cadence')
 */
export function parseShareworksVestingPages(
  pages: DocumentPageRecord[],
  filename: string,
  opts: ParseShareworksVestingOptions,
): RsuVestingPdfPreviewResponse {
  const { asOfDate } = opts;
  const { fullText, pageTexts, allLines } = collectNormalizedLines(pages);
  const defaultOwner = inferOwnerRole(fullText, opts.householdSettings);

  // Format 1: Exact Vesting Schedule / Grant Detail PDF
  const exactGrants = tryParseVestingSchedule(allLines, fullText, asOfDate, defaultOwner);
  if (exactGrants.length > 0) {
    return {
      filename,
      format_detected: 'vesting_schedule',
      as_of_date: asOfDate,
      grants: exactGrants,
      warnings: [],
    };
  }

  // Format 2: Shareworks Account Summary PDF (Page 1 unvested grants + inferred cadence)
  const summaryResult = tryParseAccountSummary(pageTexts, fullText, asOfDate, defaultOwner);
  if (summaryResult !== null) {
    return {
      filename,
      format_detected: 'account_summary',
      as_of_date: asOfDate,
      grants: summaryResult.grants,
      warnings: summaryResult.warnings,
    };
  }

  return {
    filename,
    format_detected: 'none',
    as_of_date: asOfDate,
    grants: [],
    warnings: [
      'No unvested future RSU schedule was found in this PDF. Upload a Shareworks Vesting Schedule / Grant Detail PDF or a Shareworks Account Summary PDF containing unvested grants.',
    ],
  };
}
