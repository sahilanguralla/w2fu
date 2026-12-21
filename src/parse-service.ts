import type {
  AccountRegistryPort,
  ParseServicePort,
  ParsedDocumentResult,
  ParsedLineItem,
  ReconciliationReport,
} from '../shared/contracts.js';
import type {
  DocumentRecord,
  OwnerRole,
  ParseAllResponse,
  ParseDocumentResponse,
} from '../shared/types.js';
import type { DatabasePort, LineItemInsertInput, UpsertRsuGrantInput } from './types/db.js';
import { AccountRegistry, inferOwnerFromText } from './account-registry.js';
import { Decimal, roundCents } from './decimal.js';
import { ParserRegistry } from './parsers/registry.js';
import { OllamaTier2Parser } from './parsers/tier2-ollama.js';
import { reconcileTaxYear } from './reconciliation.js';
import { normalizeStateCode } from './state-registry.js';

const STATE_EVIDENCE_CATEGORIES = new Set([
  'withholding_ca',
  'withholding_ny',
  'withholding_casdi',
  'withholding_state',
  'taxable_wages_ca',
  'taxable_wages_ny',
  'taxable_wages_state',
  'w2_box16_ca_wages',
  'w2_box16_ny_wages',
  'w2_box16_state_wages',
  'prior_year_ca_agi',
  'prior_year_ca_total_tax',
  'prior_year_ny_fed_agi',
  'prior_year_ny_total_tax',
]);

function jsonSafe(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Decimal) {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => jsonSafe(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[String(k)] = jsonSafe(v);
    }
    return out;
  }
  return value;
}

function validTaxYear(val: unknown): number | null {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 2000 && val <= 2099) {
    return val;
  }
  return null;
}

function extractYearFromIsoDate(val: string | null | undefined): number | null {
  if (!val || typeof val !== 'string') return null;
  const m = /^(\d{4})-\d{2}-\d{2}/.exec(val);
  if (!m?.[1]) return null;
  return validTaxYear(Number(m[1]));
}

function resolveTaxYear(result: ParsedDocumentResult, doc: DocumentRecord): number | null {
  let yr = validTaxYear(result.taxYear);
  if (yr !== null) return yr;
  yr = validTaxYear(doc.tax_year);
  if (yr !== null) return yr;
  for (const item of result.lineItems) {
    for (const dt of [item.statementDate, item.payPeriodEnd, item.payPeriodStart]) {
      yr = extractYearFromIsoDate(dt);
      if (yr !== null) return yr;
    }
  }
  return null;
}

function lineItemToRecord(
  item: ParsedLineItem,
  opts: { accountId: number | null; taxYear: number },
): LineItemInsertInput {
  const stateCode =
    STATE_EVIDENCE_CATEGORIES.has(item.category) || Boolean(item.stateCode)
      ? (item.stateCode ?? normalizeStateCode(item.jurisdiction))
      : null;

  return {
    account_id: opts.accountId,
    tax_year: opts.taxYear,
    page_number: item.pageNumber,
    category: item.category,
    label: item.label,
    raw_line: item.rawLine,
    amount_cents: item.amountCents,
    owner: item.owner,
    jurisdiction: item.jurisdiction,
    state_code: stateCode,
    taxable_fed: item.taxableFed,
    taxable_ca: item.taxableCa,
    taxable_ny: item.taxableNy,
    taxable_fica: item.taxableFica,
    amount_scope: item.amountScope,
    pay_period_start: item.payPeriodStart,
    pay_period_end: item.payPeriodEnd,
    parser_tier: item.parserTier,
    confidence_status: item.confidenceStatus,
    explanation: item.explanation,
    statement_date: item.statementDate,
    source_metadata_json: jsonSafe(item.sourceMetadata ?? {}) as Record<string, unknown>,
  };
}

/** Orchestrates Tier 1/2 PDF parsing, account resolution, RSU/return seeding, and reconciliation. */
export class ParseService implements ParseServicePort {
  readonly db: DatabasePort;
  readonly parserRegistry: ParserRegistry;
  readonly ollamaParser: OllamaTier2Parser | null;
  readonly accountRegistry: AccountRegistryPort;

  constructor(
    db: DatabasePort,
    parserRegistry: ParserRegistry,
    ollamaParser?: OllamaTier2Parser | null,
    accountRegistry?: AccountRegistryPort | null,
  ) {
    this.db = db;
    this.parserRegistry = parserRegistry;
    this.ollamaParser = ollamaParser ?? null;
    this.accountRegistry = accountRegistry ?? new AccountRegistry(db);
  }

  async parseDocument(
    docId: string,
    opts?: { useLlm?: boolean; reconcileYear?: boolean },
  ): Promise<ParseDocumentResponse> {
    const useLlm = opts?.useLlm ?? false;
    const shouldReconcileYear = opts?.reconcileYear ?? true;

    const doc = await this.db.getDocument(docId);
    if (doc === null) {
      throw new Error(`Document not found: ${docId}`);
    }

    const pages = await this.db.getDocumentPages(docId);
    const mappings = await this.db.listLabelMappings();

    let result = this.parserRegistry.parseDocument(pages, doc.original_filename, {
      extractionStatus: doc.extraction_status,
      labelMappings: mappings,
    });

    if (
      result.parseStatus === 'unmatched' &&
      this.ollamaParser !== null &&
      (useLlm || this.ollamaParser.config.llmFallbackEnabled)
    ) {
      result = await this.ollamaParser.parse(pages, doc.original_filename, {
        labelMappings: mappings,
      });
    }

    const resolvedTaxYear = resolveTaxYear(result, doc);

    const householdSettings =
      typeof this.db.getHouseholdSettings === 'function'
        ? await this.db.getHouseholdSettings()
        : null;
    if (householdSettings && result.docCategory !== 'tax_return') {
      const combinedText = pages.map((p) => String(p.raw_text ?? '')).join('\n');
      const matchedOwner = inferOwnerFromText(combinedText, householdSettings);
      const isIndividualDoc = result.docCategory === 'payslip' || result.docCategory === 'w2';
      if (
        (matchedOwner === 'user' || matchedOwner === 'spouse' || matchedOwner === 'joint') &&
        !(isIndividualDoc && matchedOwner === 'joint')
      ) {
        result.docOwner = matchedOwner as OwnerRole;
        for (const item of result.lineItems) {
          item.owner = matchedOwner as OwnerRole;
        }
      }
    }

    const detectedStates: string[] = [];
    for (const code of result.detectedStates ?? []) {
      const normCode = normalizeStateCode(code);
      if (normCode && !detectedStates.includes(normCode)) {
        detectedStates.push(normCode);
      }
    }
    for (const item of result.lineItems) {
      const cand =
        normalizeStateCode(item.stateCode) ??
        (STATE_EVIDENCE_CATEGORIES.has(item.category)
          ? normalizeStateCode(item.jurisdiction)
          : null);
      if (cand && !detectedStates.includes(cand)) {
        detectedStates.push(cand);
      }
    }
    detectedStates.sort();

    let accountId: number | null = null;
    if (
      (result.parseStatus === 'parsed' || result.parseStatus === 'needs_confirmation') &&
      result.institution &&
      result.institution !== 'Unknown'
    ) {
      const acct = await this.accountRegistry.resolveOrCreate({
        institution: result.institution,
        accountLast4: result.accountLast4,
        planNumber: result.planNumber,
        owner: result.docOwner ?? 'joint',
        taxWrapper: result.taxWrapper,
      });
      accountId = Number(acct.id);
    }

    const warnings = [...result.warnings];
    const parseMetadata: Record<string, unknown> = {
      ...(jsonSafe(result.metadata ?? {}) as Record<string, unknown>),
      ...(jsonSafe({
        confidence: result.confidence,
        warnings,
        arithmetic_checks: result.arithmeticChecks,
        suggested_folder_category: result.suggestedFolderCategory,
        suggested_filename: result.suggestedFilename,
        account_last4: result.accountLast4,
        plan_number: result.planNumber,
        tax_wrapper: result.taxWrapper,
        detected_states: detectedStates,
      }) as Record<string, unknown>),
    };

    const savedDoc = await this.db.saveDocumentParse(docId, {
      docOwner: result.docOwner,
      docCategory: result.docCategory,
      institution: result.institution,
      parserName: result.parserName,
      parserVersion: result.parserVersion,
      parseStatus: result.parseStatus,
      parseMetadataJson: parseMetadata,
      accountId,
      taxYear: resolvedTaxYear,
    });

    let itemRecords: LineItemInsertInput[];
    if (resolvedTaxYear !== null) {
      itemRecords = result.lineItems.map((item) =>
        lineItemToRecord(item, { accountId, taxYear: resolvedTaxYear }),
      );
    } else {
      itemRecords = [];
      if (result.lineItems.length > 0) {
        warnings.push({
          code: 'missing_tax_year',
          severity: 'warning',
          message: 'Line items were extracted but tax_year could not be determined.',
        });
      }
    }

    const persistedItems = await this.db.replaceDocumentLineItems(docId, itemRecords, {
      preserveOverridden: true,
    });

    if (result.rsuReleases.length > 0) {
      await this.persistRsuReleases(docId, result);
    }

    if (result.docCategory === 'tax_return' && resolvedTaxYear !== null) {
      await this.seedPriorYearReturn(docId, resolvedTaxYear, result);
    }

    if (shouldReconcileYear && resolvedTaxYear !== null) {
      await this.reconcileYear(resolvedTaxYear);
    }

    return {
      document: savedDoc ?? doc,
      parse_result_summary: {
        parser_name: result.parserName,
        parser_version: result.parserVersion,
        doc_category: result.docCategory,
        doc_owner: result.docOwner,
        tax_year: resolvedTaxYear,
        institution: result.institution,
        account_id: accountId,
        confidence: result.confidence,
        parse_status: result.parseStatus,
        suggested_folder_category: result.suggestedFolderCategory,
        suggested_filename: result.suggestedFilename,
      },
      line_items_count: persistedItems.length,
      warnings,
    };
  }

  private async persistRsuReleases(docId: string, result: ParsedDocumentResult): Promise<void> {
    const existingList = await this.db.listRsuGrants();
    const existingGrants = new Map(existingList.map((g) => [g.grant_label, g]));
    const grantOwner =
      result.docOwner === 'user' || result.docOwner === 'spouse' ? result.docOwner : 'user';
    const meta = result.metadata ?? {};

    for (const rel of result.rsuReleases) {
      const existing = existingGrants.get(rel.grantLabel);
      const grantPayload: UpsertRsuGrantInput = {
        grant_label: rel.grantLabel,
        ticker: existing?.ticker || String(meta['ticker'] ?? ''),
        owner: existing?.owner ?? grantOwner,
        employer: existing?.employer || String(meta['employer'] ?? ''),
        ny_allocation_pct: existing ? existing.ny_allocation_pct : 0,
        ca_allocation_pct: existing ? existing.ca_allocation_pct : 100,
        state_allocations_json: existing?.state_allocations_json ?? {},
      };
      if (existing) {
        if (
          existing.assumed_share_price_cents !== null &&
          existing.assumed_share_price_cents !== undefined
        ) {
          grantPayload.assumed_share_price_cents = existing.assumed_share_price_cents;
        }
        if (existing.ny_workdays !== null && existing.ny_workdays !== undefined) {
          grantPayload.ny_workdays = existing.ny_workdays;
        }
        if (existing.total_workdays !== null && existing.total_workdays !== undefined) {
          grantPayload.total_workdays = existing.total_workdays;
        }
        if (existing.grant_date !== null && existing.grant_date !== undefined) {
          grantPayload.grant_date = existing.grant_date;
        }
        if (existing.notes !== null && existing.notes !== undefined) {
          grantPayload.notes = existing.notes;
        }
      }

      const grant = await this.db.upsertRsuGrant(grantPayload);
      existingGrants.set(rel.grantLabel, grant);

      const actualGrossCents =
        rel.vestFmvCents !== null
          ? roundCents(new Decimal(rel.grossShares).mul(rel.vestFmvCents))
          : rel.grossProceedsCents;

      await this.db.upsertRsuVest({
        grant_id: grant.id,
        vest_date: rel.vestDate,
        shares: rel.grossShares,
        status: 'vested',
        actual_fmv_cents: rel.vestFmvCents,
        actual_gross_cents: actualGrossCents,
        tax_shares_sold: rel.taxSharesSold,
        net_shares: rel.netShares,
        sale_price_cents: rel.salePriceCents,
        total_taxes_cents: rel.totalTaxesCents,
        reconciled_document_id: docId,
      });
    }
  }

  private async seedPriorYearReturn(
    docId: string,
    taxYear: number,
    result: ParsedDocumentResult,
  ): Promise<void> {
    const existing = await this.db.getPriorYearReturn(taxYear);
    if (existing !== null && existing.confirmed) {
      return;
    }

    const summary = ((result.metadata ?? {})['prior_year_summary'] ?? {}) as Record<
      string,
      unknown
    >;
    const payload = {
      filing_status: String(summary['filing_status'] ?? existing?.filing_status ?? 'mfj'),
      fed_agi_cents: Number(summary['fed_agi_cents'] ?? 0),
      fed_total_tax_cents: Number(summary['fed_total_tax_cents'] ?? 0),
      ca_agi_cents: Number(summary['ca_agi_cents'] ?? 0),
      ca_total_tax_cents: Number(summary['ca_total_tax_cents'] ?? 0),
      ny_agi_cents: Number(summary['ny_agi_cents'] ?? 0),
      ny_total_tax_cents: Number(summary['ny_total_tax_cents'] ?? 0),
      state_returns_json: (summary['state_returns_json'] ??
        existing?.state_returns_json ??
        {}) as Record<string, { agi_cents?: number; total_tax_cents?: number }>,
      fed_cap_loss_carryforward_cents: existing
        ? Number(existing.fed_cap_loss_carryforward_cents ?? 0)
        : 0,
      ca_cap_loss_carryforward_cents: existing
        ? Number(existing.ca_cap_loss_carryforward_cents ?? 0)
        : 0,
      source_document_id: docId,
      confirmed: false,
      notes: existing?.notes ?? null,
    };
    await this.db.upsertPriorYearReturn(taxYear, payload);
  }

  async parseAllDocuments(opts?: {
    taxYear?: number | null;
    force?: boolean;
    useLlm?: boolean;
  }): Promise<ParseAllResponse> {
    const taxYear = opts?.taxYear ?? null;
    const force = opts?.force ?? false;
    const useLlm = opts?.useLlm ?? false;

    const docs = await this.db.listDocuments({
      taxYear,
      includeArchived: false,
    });
    let parsed = 0;
    let skipped = 0;
    const errors: Array<{ document_id: string; error: string }> = [];
    const results: ParseDocumentResponse[] = [];
    const affectedYears = new Set<number>();

    for (const doc of docs) {
      const currentStatus = doc.parse_status ?? 'pending';
      const shouldParse =
        force || currentStatus === 'pending' || (useLlm && currentStatus === 'unmatched');
      if (!shouldParse) {
        skipped += 1;
        continue;
      }

      try {
        const res = await this.parseDocument(doc.id, {
          useLlm,
          reconcileYear: false,
        });
        parsed += 1;
        results.push(res);
        const resolvedYr = validTaxYear(res.parse_result_summary?.tax_year);
        if (resolvedYr !== null) {
          affectedYears.add(resolvedYr);
        }
      } catch (err) {
        const errName = err instanceof Error ? err.name : 'Error';
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(`Failed parsing document ${doc.id}: ${errName}`);
        errors.push({ document_id: doc.id, error: `${errName}: ${errMsg}` });
      }
    }

    if (taxYear !== null && parsed > 0) {
      affectedYears.add(taxYear);
    }

    const sortedYears = Array.from(affectedYears).sort((a, b) => a - b);
    for (const yr of sortedYears) {
      await this.reconcileYear(yr);
    }

    return {
      total: docs.length,
      parsed,
      skipped,
      errors,
      reconciled_years: sortedYears,
      results,
    };
  }

  async reconcileYear(taxYear: number): Promise<ReconciliationReport> {
    const docs = await this.db.listDocuments({
      taxYear,
      includeArchived: false,
    });
    const items = await this.db.listLineItems({
      taxYear,
      activeDocsOnly: true,
    });
    const accounts = await this.db.listAccounts({ activeOnly: false });
    const accountsById = new Map(accounts.map((a) => [Number(a.id), a]));

    const report = reconcileTaxYear(docs, items, accountsById);
    if (report.statusUpdates.size > 0) {
      await this.db.updateLineItemReconciliation(report.statusUpdates);
    }
    return report;
  }
}
