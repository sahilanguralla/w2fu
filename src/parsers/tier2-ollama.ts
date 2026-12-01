import type {
  ArithmeticCheck,
  DomainWarning,
  DocumentPageRecord,
  LabelMappingRecord,
  OwnerRole,
} from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import { Decimal, roundCents } from '../decimal.js';
import { stripPiiForLlm } from '../security.js';
import {
  type ParsedDocumentResult,
  type ParsedLineItem,
  applyLabelMapping,
  createParsedDocumentResult,
  createParsedLineItem,
  normalizeWs,
  parseDollarsToCents,
} from './base.js';

export const ALLOWED_TIER2_CATEGORIES: ReadonlySet<string> = new Set([
  'wage_regular',
  'rsu_income',
  'interest_taxable',
  'interest_us_treasury',
  'interest_tax_exempt',
  'dividend_ordinary',
  'dividend_qualified',
  'cap_gain_short_term',
  'cap_gain_long_term',
  'pretax_401k',
  'pretax_hsa',
  'pretax_sec125',
  'withholding_fed',
  'withholding_ca',
  'withholding_ny',
  'other_informational',
]);

const ALLOWED_OWNERS = new Set<OwnerRole>(['user', 'spouse', 'joint']);
const MAX_PAGES = 8;
const MAX_CHARS_PER_PAGE = 4000;
const ARITHMETIC_TOLERANCE_CENTS = 100;
const URL_RE = /https?:\/\/\S+/gi;

const SYSTEM_PROMPT =
  'You are a strict financial and tax document parser. ' +
  'Return ONLY valid JSON matching this exact schema:\n' +
  '{\n' +
  '  "tax_year": int | null,\n' +
  '  "doc_category": str,\n' +
  '  "doc_owner": "user" | "spouse" | "joint" | null,\n' +
  '  "institution": str,\n' +
  '  "summary_total_dollars": float | null,\n' +
  '  "line_items": [\n' +
  '    {\n' +
  '      "page_number": int,\n' +
  '      "category": str,\n' +
  '      "label": str,\n' +
  '      "raw_line": str,\n' +
  '      "amount_dollars": float,\n' +
  '      "taxable_fed": bool,\n' +
  '      "taxable_ca": bool,\n' +
  '      "taxable_ny": bool,\n' +
  '      "taxable_fica": bool,\n' +
  '      "explanation": str\n' +
  '    }\n' +
  '  ]\n' +
  '}\n' +
  'Allowed category values: ' +
  Array.from(ALLOWED_TIER2_CATEGORIES).sort().join(', ') +
  '.\n' +
  'CRITICAL: Every raw_line MUST be copied verbatim from the provided page text. ' +
  'Never alter any digit or amount, and never invent lines.';

function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? '');
  const collapsed = normalizeWs(raw);
  const withoutUrls = collapsed.replace(URL_RE, '[REDACTED_URL]');
  const withoutPii = stripPiiForLlm(withoutUrls);
  if (!withoutPii) {
    return 'Tier 2 Ollama request failed.';
  }
  return withoutPii.slice(0, 240);
}

function parseDollarsValueToCents(value: unknown): number {
  if (typeof value === 'boolean' || value === null || value === undefined) {
    throw new Error('Invalid dollar amount');
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Non-finite dollar amount');
    }
    const dec = new Decimal(String(value));
    return roundCents(dec.mul(100));
  }
  if (typeof value === 'string') {
    return parseDollarsToCents(value);
  }
  throw new Error(`Unsupported dollar amount type: ${typeof value}`);
}

function isVerbatimQuote(rawLine: unknown, pageText: string): boolean {
  if (typeof rawLine !== 'string') return false;
  const quote = rawLine.trim();
  if (!quote) return false;
  if (pageText.includes(quote)) return true;
  if (quote.includes('\n') || quote.includes('\r')) return false;
  const normQuote = normalizeWs(quote);
  if (!normQuote) return false;
  return pageText.split(/\r?\n/).some((line) => normalizeWs(line).includes(normQuote));
}

function extractMaskedPages(pages: DocumentPageRecord[]): Map<number, string> {
  const maskedByPage = new Map<number, string>();
  const slice = (pages ?? []).slice(0, MAX_PAGES);
  for (let idx = 0; idx < slice.length; idx += 1) {
    const page = slice[idx];
    if (!page || typeof page !== 'object') continue;
    const rawPageNum = page.page_number;
    const pageNum =
      typeof rawPageNum === 'number' && Number.isInteger(rawPageNum) && rawPageNum > 0
        ? rawPageNum
        : idx + 1;
    const rawText = String(page.raw_text ?? '');
    const maskedText = stripPiiForLlm(rawText).slice(0, MAX_CHARS_PER_PAGE);
    maskedByPage.set(pageNum, maskedText);
  }
  return maskedByPage;
}

function buildUserPrompt(filename: string, maskedByPage: Map<number, string>): string {
  const baseName =
    (filename || 'document.pdf').replace(/\\/g, '/').split('/').pop() || 'document.pdf';
  const safeFilename = stripPiiForLlm(baseName).slice(0, 120);
  const sections: string[] = [`Filename: ${safeFilename}`];
  for (const [pageNum, text] of maskedByPage.entries()) {
    sections.push(`--- PAGE ${pageNum} ---\n${text}`);
  }
  return sections.join('\n\n');
}

function errorResult(message: string, code = 'tier2_error'): ParsedDocumentResult {
  return createParsedDocumentResult({
    parserName: 'tier2_ollama',
    parserVersion: '1.0',
    docCategory: 'unclassified',
    docOwner: null,
    taxYear: null,
    institution: 'Unknown',
    confidence: 0.0,
    parseStatus: 'error',
    warnings: [
      {
        code,
        severity: 'error',
        message: sanitizeErrorMessage(message),
      },
    ],
  });
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/** Tier 2 local Ollama fallback parser with strict PII redaction and quote verification. */
export class OllamaTier2Parser {
  readonly name = 'tier2_ollama';
  readonly version = '1.0';
  readonly config: AppConfig;
  readonly timeoutSeconds: number;

  constructor(config: AppConfig, opts?: { timeoutSeconds?: number }) {
    const timeoutSeconds = opts?.timeoutSeconds ?? 90;
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new Error('timeoutSeconds must be positive');
    }
    this.config = config;
    this.timeoutSeconds = Math.trunc(timeoutSeconds);
  }

  async parse(
    pages: DocumentPageRecord[],
    filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): Promise<ParsedDocumentResult> {
    if (!this.config.llmFallbackEnabled) {
      return createParsedDocumentResult({
        parserName: this.name,
        parserVersion: this.version,
        docCategory: 'unclassified',
        docOwner: null,
        taxYear: null,
        institution: 'Unknown',
        confidence: 0.0,
        parseStatus: 'unmatched',
        warnings: [
          {
            code: 'llm_disabled',
            severity: 'info',
            message: 'Tier 2 local LLM fallback is disabled.',
          },
        ],
      });
    }

    const maskedByPage = extractMaskedPages(pages);
    if (
      maskedByPage.size === 0 ||
      !Array.from(maskedByPage.values()).some((text) => text.trim().length > 0)
    ) {
      return createParsedDocumentResult({
        parserName: this.name,
        parserVersion: this.version,
        docCategory: 'unclassified',
        docOwner: null,
        taxYear: null,
        institution: 'Unknown',
        confidence: 0.0,
        parseStatus: 'unmatched',
        warnings: [
          {
            code: 'empty_document_text',
            severity: 'info',
            message: 'No extractable text available for Tier 2 LLM parsing.',
          },
        ],
      });
    }

    const requestPayload = {
      model: this.config.llmFallbackModel,
      stream: false,
      format: 'json',
      keep_alive: this.config.ollamaKeepAlive,
      options: { temperature: 0 },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt(filename, maskedByPage) },
      ],
    };

    const endpoint = `${this.config.ollamaBaseUrl.replace(/\/+$/, '')}/api/chat`;
    let envelope: unknown;

    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(this.timeoutSeconds * 1000),
      });
      if (resp.status >= 400) {
        const bodyPreview = await resp.text();
        return errorResult(
          `Ollama returned HTTP ${resp.status}: ${bodyPreview}`,
          'tier2_http_error',
        );
      }
      envelope = await resp.json();
    } catch (err) {
      return errorResult(
        `Ollama request error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const parsedPayload = this.extractJsonPayload(envelope);
    if (parsedPayload === null) {
      return errorResult(
        'Ollama returned malformed or non-JSON response content.',
        'tier2_invalid_json',
      );
    }

    return this.validateAndBuildResult(parsedPayload, {
      maskedByPage,
      labelMappings: opts?.labelMappings,
    });
  }

  private extractJsonPayload(envelope: unknown): Record<string, unknown> | null {
    if (!isPlainRecord(envelope)) return null;
    const message = envelope['message'];
    if (!isPlainRecord(message)) return null;
    const content = message['content'];
    if (isPlainRecord(content)) return content;
    if (typeof content !== 'string') return null;
    try {
      const decoded: unknown = JSON.parse(content);
      return isPlainRecord(decoded) ? decoded : null;
    } catch {
      return null;
    }
  }

  private validateAndBuildResult(
    payload: Record<string, unknown>,
    opts: {
      maskedByPage: Map<number, string>;
      labelMappings?: LabelMappingRecord[] | null;
    },
  ): ParsedDocumentResult {
    const rawLineItems =
      payload['line_items'] === undefined || payload['line_items'] === null
        ? []
        : payload['line_items'];
    if (!Array.isArray(rawLineItems)) {
      return errorResult("Ollama JSON 'line_items' field must be a list.", 'tier2_invalid_schema');
    }

    const rawTaxYear = payload['tax_year'];
    const taxYear =
      typeof rawTaxYear === 'number' &&
      Number.isInteger(rawTaxYear) &&
      rawTaxYear >= 1990 &&
      rawTaxYear <= 2100
        ? rawTaxYear
        : null;

    const rawDocCategory = payload['doc_category'];
    const docCategory =
      typeof rawDocCategory === 'string' && rawDocCategory.trim()
        ? rawDocCategory.trim()
        : 'unclassified';

    const rawDocOwner = payload['doc_owner'];
    const docOwner: OwnerRole | null =
      typeof rawDocOwner === 'string' && ALLOWED_OWNERS.has(rawDocOwner as OwnerRole)
        ? (rawDocOwner as OwnerRole)
        : null;
    const itemOwner: OwnerRole = docOwner ?? 'joint';

    const rawInstitution = payload['institution'];
    const institution =
      typeof rawInstitution === 'string' && rawInstitution.trim()
        ? rawInstitution.trim()
        : 'Unknown';

    const warnings: DomainWarning[] = [];
    let summaryTotalCents: number | null = null;
    const rawSummary = payload['summary_total_dollars'];
    if (rawSummary !== undefined && rawSummary !== null) {
      try {
        summaryTotalCents = parseDollarsValueToCents(rawSummary);
      } catch {
        warnings.push({
          code: 'invalid_summary_total',
          severity: 'warning',
          message: 'Ignored invalid summary_total_dollars from Tier 2 output.',
        });
      }
    }

    const acceptedItems: ParsedLineItem[] = [];
    for (let idx = 0; idx < rawLineItems.length; idx += 1) {
      const item = this.validateSingleItem(idx, rawLineItems[idx], {
        maskedByPage: opts.maskedByPage,
        institution,
        itemOwner,
        labelMappings: opts.labelMappings,
        warnings,
      });
      if (item !== null) {
        acceptedItems.push(item);
      }
    }

    const arithmeticChecks: ArithmeticCheck[] = [];
    if (summaryTotalCents !== null) {
      const itemsSumCents = acceptedItems.reduce((acc, item) => acc + item.amountCents, 0);
      const diffCents = Math.abs(itemsSumCents - summaryTotalCents);
      const passed = diffCents <= ARITHMETIC_TOLERANCE_CENTS;
      arithmeticChecks.push({
        check: 'tier2_summary_total',
        expected_cents: summaryTotalCents,
        actual_cents: itemsSumCents,
        diff_cents: diffCents,
        passed,
      });
      if (!passed) {
        warnings.push({
          code: 'tier2_arithmetic_mismatch',
          severity: 'warning',
          message: `Tier 2 extracted items sum to ${itemsSumCents} cents, differing from summary_total (${summaryTotalCents} cents) by ${diffCents} cents.`,
        });
      }
    }

    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory,
      docOwner,
      taxYear,
      institution,
      confidence: acceptedItems.length > 0 ? 0.6 : 0.0,
      parseStatus: 'needs_confirmation',
      lineItems: acceptedItems,
      warnings,
      arithmeticChecks,
      metadata: { model: this.config.llmFallbackModel },
    });
  }

  private validateSingleItem(
    idx: number,
    rawItem: unknown,
    opts: {
      maskedByPage: Map<number, string>;
      institution: string;
      itemOwner: OwnerRole;
      labelMappings?: LabelMappingRecord[] | null;
      warnings: DomainWarning[];
    },
  ): ParsedLineItem | null {
    if (!isPlainRecord(rawItem)) {
      opts.warnings.push({
        code: 'invalid_line_item_dropped',
        severity: 'warning',
        message: `Dropped non-object Tier 2 line item at index ${idx}.`,
      });
      return null;
    }

    const pageNum = rawItem['page_number'];
    if (
      typeof pageNum !== 'number' ||
      !Number.isInteger(pageNum) ||
      !opts.maskedByPage.has(pageNum)
    ) {
      opts.warnings.push({
        code: 'hallucinated_quote_rejected',
        severity: 'warning',
        message: `Rejected Tier 2 item at index ${idx}: invalid page_number ${JSON.stringify(pageNum)}.`,
      });
      return null;
    }

    const rawLine = rawItem['raw_line'];
    const pageText = opts.maskedByPage.get(pageNum)!;
    if (!isVerbatimQuote(rawLine, pageText)) {
      opts.warnings.push({
        code: 'hallucinated_quote_rejected',
        severity: 'warning',
        message: `Rejected Tier 2 item on page ${pageNum}: raw_line was not found verbatim in masked page text.`,
      });
      return null;
    }

    let amountCents: number;
    try {
      amountCents = parseDollarsValueToCents(rawItem['amount_dollars']);
    } catch {
      opts.warnings.push({
        code: 'invalid_amount_rejected',
        severity: 'warning',
        message: `Rejected Tier 2 item on page ${pageNum}: invalid amount_dollars.`,
      });
      return null;
    }

    const rawCategory = rawItem['category'];
    let category: string;
    if (typeof rawCategory === 'string' && ALLOWED_TIER2_CATEGORIES.has(rawCategory.trim())) {
      category = rawCategory.trim();
    } else {
      category = 'other_informational';
      opts.warnings.push({
        code: 'unknown_category_coerced',
        severity: 'warning',
        message: `Unknown Tier 2 category ${JSON.stringify(rawCategory)} coerced to 'other_informational'.`,
      });
    }

    const rawLabel = rawItem['label'];
    const label =
      typeof rawLabel === 'string' && rawLabel.trim()
        ? rawLabel.trim()
        : String(rawLine).trim().slice(0, 80);
    const rawExplanation = rawItem['explanation'];
    const explanation = typeof rawExplanation === 'string' ? rawExplanation.trim() : '';

    const item = createParsedLineItem({
      pageNumber: pageNum,
      category,
      label,
      rawLine: String(rawLine).trim(),
      amountCents,
      owner: opts.itemOwner,
      taxableFed: typeof rawItem['taxable_fed'] === 'boolean' ? rawItem['taxable_fed'] : false,
      taxableCa: typeof rawItem['taxable_ca'] === 'boolean' ? rawItem['taxable_ca'] : false,
      taxableNy: typeof rawItem['taxable_ny'] === 'boolean' ? rawItem['taxable_ny'] : false,
      taxableFica: typeof rawItem['taxable_fica'] === 'boolean' ? rawItem['taxable_fica'] : false,
      parserTier: 'tier2',
      confidenceStatus: 'needs_confirmation',
      explanation,
      sourceMetadata: { model: this.config.llmFallbackModel },
    });
    applyLabelMapping(opts.institution, label, item, opts.labelMappings);
    item.parserTier = 'tier2';
    item.confidenceStatus = 'needs_confirmation';
    return item;
  }
}
