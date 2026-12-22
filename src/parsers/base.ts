import type {
  BaseParser,
  ParsedDocumentResult,
  ParsedLineItem,
  ParsedRsuRelease,
} from '../../shared/contracts.js';
import type { LabelMappingRecord } from '../../shared/types.js';
import { Decimal, roundCents } from '../decimal.js';

export type { BaseParser, ParsedDocumentResult, ParsedLineItem, ParsedRsuRelease };

const MONEY_CLEAN_RE = /^\(?([+-]?)\$?([+-]?)([\d,]+(?:\.\d*)?|\.\d+)(-?)\)?$/;
const US_DATE_RE = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\s*$/;
const WS_RE = /\s+/g;

/** Collapse arbitrary whitespace runs into single spaces and strip ends. */
export function normalizeWs(text: string): string {
  return (text || '').replace(WS_RE, ' ').trim();
}

/** Replace common PDF CID font artifacts (e.g., (cid:151) em-dash, (cid:147)/(cid:148) quotes). */
export function normalizeCidText(text: string): string {
  if (!text) return '';
  return text
    .replaceAll('(cid:151)', '—')
    .replaceAll('(cid:150)', '-')
    .replaceAll('(cid:147)', '"')
    .replaceAll('(cid:148)', '"');
}

/** Parse dollar strings including commas, parens, leading or trailing minus into integer cents. */
export function parseDollarsToCents(raw: string): number {
  if (typeof raw !== 'string') {
    throw new Error(`Expected string currency amount, got ${typeof raw}`);
  }
  const cleaned = raw.trim().replaceAll(' ', '');
  if (!cleaned) {
    throw new Error('Empty currency string');
  }

  const hasOpenParen = cleaned.startsWith('(');
  const hasCloseParen = cleaned.endsWith(')');
  if (hasOpenParen !== hasCloseParen) {
    throw new Error(`Unrecognized currency format: ${JSON.stringify(raw)}`);
  }
  const isParenNegative = hasOpenParen && hasCloseParen;
  const match = MONEY_CLEAN_RE.exec(cleaned);
  if (!match) {
    throw new Error(`Unrecognized currency format: ${JSON.stringify(raw)}`);
  }

  const leadingSignBefore = match[1] ?? '';
  const leadingSignAfter = match[2] ?? '';
  if (leadingSignBefore && leadingSignAfter) {
    throw new Error(`Unrecognized currency format: ${JSON.stringify(raw)}`);
  }
  const leadingSign = leadingSignBefore || leadingSignAfter;
  let numberPart = match[3] ?? '';
  const trailingSign = match[4] ?? '';

  if (numberPart.startsWith('.')) {
    numberPart = `0${numberPart}`;
  }
  if (numberPart.endsWith('.')) {
    numberPart = numberPart.slice(0, -1);
  }
  numberPart = numberPart.replaceAll(',', '');
  if (!numberPart || !/\d/.test(numberPart)) {
    throw new Error(`Invalid numeric currency value: ${JSON.stringify(raw)}`);
  }

  let dec: InstanceType<typeof Decimal>;
  try {
    dec = new Decimal(numberPart);
  } catch {
    throw new Error(`Invalid numeric currency value: ${JSON.stringify(raw)}`);
  }
  if (!dec.isFinite()) {
    throw new Error(`Invalid numeric currency value: ${JSON.stringify(raw)}`);
  }

  const cents = roundCents(dec.mul(100));
  const negative = isParenNegative || leadingSign === '-' || trailingSign === '-';
  return negative && cents !== 0 ? -cents : cents;
}

/** Non-throwing wrapper around parseDollarsToCents, returning null for unparseable input. */
export function tryParseDollarsToCents(raw: string): number | null {
  try {
    return parseDollarsToCents(raw);
  } catch {
    return null;
  }
}

/** Parse MM/DD/YYYY or MM/DD/YY strings into an ISO YYYY-MM-DD date string, or null if invalid. */
export function parseUsDate(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const match = US_DATE_RE.exec(raw);
  if (!match) return null;

  const month = Number(match[1]);
  const day = Number(match[2]);
  let year = Number(match[3]);
  if (year < 100) {
    year += year <= 79 ? 2000 : 1900;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Construct a ParsedLineItem with standard defaults matching Python dataclass fields. */
export function createParsedLineItem(
  fields: Pick<
    ParsedLineItem,
    'pageNumber' | 'category' | 'label' | 'rawLine' | 'amountCents' | 'owner'
  > &
    Partial<ParsedLineItem>,
): ParsedLineItem {
  return {
    pageNumber: fields.pageNumber,
    category: fields.category,
    label: fields.label,
    rawLine: fields.rawLine,
    amountCents: fields.amountCents,
    owner: fields.owner,
    jurisdiction: fields.jurisdiction ?? 'all',
    stateCode: fields.stateCode ?? null,
    taxableFed: fields.taxableFed ?? true,
    taxableCa: fields.taxableCa ?? true,
    taxableNy: fields.taxableNy ?? false,
    taxableFica: fields.taxableFica ?? false,
    amountScope: fields.amountScope ?? 'period',
    statementDate: fields.statementDate ?? null,
    payPeriodStart: fields.payPeriodStart ?? null,
    payPeriodEnd: fields.payPeriodEnd ?? null,
    parserTier: fields.parserTier ?? 'tier1',
    confidenceStatus: fields.confidenceStatus ?? 'confirmed',
    explanation: fields.explanation ?? '',
    sourceMetadata: fields.sourceMetadata ? { ...fields.sourceMetadata } : {},
  };
}

/** Construct a ParsedDocumentResult with standard defaults matching Python dataclass fields. */
export function createParsedDocumentResult(
  fields: Pick<
    ParsedDocumentResult,
    'parserName' | 'parserVersion' | 'docCategory' | 'docOwner' | 'taxYear' | 'institution'
  > &
    Partial<ParsedDocumentResult>,
): ParsedDocumentResult {
  return {
    parserName: fields.parserName,
    parserVersion: fields.parserVersion,
    docCategory: fields.docCategory,
    docOwner: fields.docOwner,
    taxYear: fields.taxYear,
    institution: fields.institution,
    accountLast4: fields.accountLast4 ?? '',
    planNumber: fields.planNumber ?? '',
    taxWrapper: fields.taxWrapper ?? 'taxable',
    confidence: fields.confidence ?? 0.0,
    parseStatus: fields.parseStatus ?? 'parsed',
    lineItems: fields.lineItems ?? [],
    rsuReleases: fields.rsuReleases ?? [],
    detectedStates: fields.detectedStates ?? [],
    metadata: fields.metadata ? { ...fields.metadata } : {},
    warnings: fields.warnings ?? [],
    arithmeticChecks: fields.arithmeticChecks ?? [],
    suggestedFolderCategory: fields.suggestedFolderCategory ?? 'Needs Review',
    suggestedFilename: fields.suggestedFilename ?? null,
  };
}

/** Apply user-saved institution+label classification overrides if configured. */
export function applyLabelMapping(
  institution: string,
  rawLabel: string,
  item: ParsedLineItem,
  mappings?: LabelMappingRecord[] | null,
): ParsedLineItem {
  if (!mappings || mappings.length === 0) {
    return item;
  }
  const instNorm = institution.trim().toLowerCase();
  const lblNorm = rawLabel.trim().toLowerCase();
  for (const mapping of mappings) {
    if (
      String(mapping.institution ?? '')
        .trim()
        .toLowerCase() === instNorm &&
      String(mapping.raw_label ?? '')
        .trim()
        .toLowerCase() === lblNorm
    ) {
      item.category = String(mapping.mapped_category);
      item.taxableFed = Boolean(mapping.taxable_fed);
      item.taxableCa = Boolean(mapping.taxable_ca);
      item.taxableNy = Boolean(mapping.taxable_ny);
      item.taxableFica = Boolean(mapping.taxable_fica ?? false);
      const customExpl = String(mapping.explanation ?? '').trim();
      if (customExpl) {
        item.explanation = customExpl;
      }
      item.sourceMetadata['custom_label_mapping_id'] = mapping.id;
      break;
    }
  }
  return item;
}
