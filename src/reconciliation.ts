import type { ReconciliationReport } from '../shared/contracts.js';
import type {
  AccountRecord,
  DocumentRecord,
  DomainWarning,
  LineItemRecord,
  ReconciliationStatus,
} from '../shared/types.js';

export type { ReconciliationReport };

export const EXCLUDED_WRAPPERS: ReadonlySet<string> = new Set([
  'tax_deferred_401k_ira',
  'roth',
  '529',
  'credit_card',
]);

export const EXCLUDED_DOC_CATEGORIES: ReadonlySet<string> = new Set([
  'retirement_401k',
  'retirement_ira',
  'roth',
  'plan_529',
  'credit_card',
]);

export const MONTHLY_STATEMENT_CATEGORIES: ReadonlySet<string> = new Set([
  'bank_statement',
  'brokerage_statement',
]);

export const YEAR_END_1099_CATEGORIES: ReadonlySet<string> = new Set([
  'form_1099_int',
  'form_1099_div',
  'form_1099_b',
  'form_1099_consolidated',
]);

const PAYSLIP_WAGE_OR_TAX_CATEGORIES: ReadonlySet<string> = new Set([
  'wage_regular',
  'wage_imputed',
  'rsu_income',
  'taxable_wages_fed',
  'taxable_wages_ca',
  'taxable_wages_ny',
  'taxable_wages_oasdi',
  'taxable_wages_medicare',
  'pretax_401k',
  'pretax_hsa',
  'pretax_sec125',
  'pretax_commuter',
  'withholding_fed',
  'withholding_fed_extra',
  'withholding_ca',
  'withholding_ny',
  'withholding_oasdi',
  'withholding_medicare',
  'withholding_casdi',
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

function toDateIso(val: unknown): string | null {
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  }
  if (typeof val === 'string' && val.length >= 10) {
    const head = val.slice(0, 10);
    if (!ISO_DATE_RE.test(head)) return null;
    const [y, m, d] = head.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m! - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return head;
  }
  return null;
}

function formatDollars(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function getAccount(
  accountsById: Map<number, AccountRecord> | Record<number, AccountRecord>,
  id: number | null | undefined,
): AccountRecord | undefined {
  if (id === null || id === undefined) return undefined;
  return accountsById instanceof Map ? accountsById.get(id) : accountsById[id];
}

function isYtdPayslip(doc: DocumentRecord, docItems: LineItemRecord[]): boolean {
  const meta = doc.parse_metadata_json ?? {};
  if ('ytd_taxes_available' in meta) {
    return Boolean(meta.ytd_taxes_available);
  }
  return docItems.some((item) => item.amount_scope === 'ytd');
}

function periodKey(item: LineItemRecord, doc: DocumentRecord): string {
  const start = toDateIso(item.pay_period_start);
  const end = toDateIso(item.pay_period_end);
  if (start && end) {
    return `${start}\0${end}`;
  }
  const meta = doc.parse_metadata_json ?? {};
  const lbl = String(meta.pay_period_label ?? doc.id ?? '');
  return `${lbl}\0${lbl}`;
}

/**
 * Apply Phase 2 precedence/dedup rules across a tax year's active documents and line items.
 */
export function reconcileTaxYear(
  documents: DocumentRecord[],
  lineItems: LineItemRecord[],
  accountsById: Map<number, AccountRecord> | Record<number, AccountRecord>,
): ReconciliationReport {
  const statusUpdates = new Map<number, [ReconciliationStatus, string]>();
  const warnings: DomainWarning[] = [];
  const metrics: Record<string, unknown> = {};

  const activeDocs = documents.filter((d) => (d.status ?? 'active') === 'active');
  const docsById = new Map<string, DocumentRecord>();
  for (const d of activeDocs) {
    docsById.set(String(d.id), d);
  }

  const itemsByDoc = new Map<string, LineItemRecord[]>();
  for (const item of lineItems) {
    const docId = String(item.document_id ?? '');
    if (docsById.has(docId)) {
      const list = itemsByDoc.get(docId);
      if (list) {
        list.push(item);
      } else {
        itemsByDoc.set(docId, [item]);
      }
    }
  }

  // Initialize non-user-excluded items to active
  for (const item of lineItems) {
    if (item.id === null || item.id === undefined) continue;
    const itemId = Number(item.id);
    if (item.confidence_status === 'excluded' || item.reconciliation_status === 'excluded_user') {
      statusUpdates.set(itemId, [
        'excluded_user',
        String(item.reconciliation_note || 'Excluded manually by user'),
      ]);
    } else {
      statusUpdates.set(itemId, ['active', 'Included in calculations']);
    }
  }

  // 1. Wrapper / non-taxable account exclusion
  for (const item of lineItems) {
    if (item.id === null || item.id === undefined) continue;
    const itemId = Number(item.id);
    if (statusUpdates.get(itemId)?.[0] === 'excluded_user') continue;
    const doc = docsById.get(String(item.document_id ?? ''));
    const acct = getAccount(accountsById, item.account_id ?? doc?.account_id ?? -1);
    const wrapper = String(acct?.tax_wrapper ?? '');
    const docCat = String(doc?.doc_category ?? '');
    if (EXCLUDED_WRAPPERS.has(wrapper) || EXCLUDED_DOC_CATEGORIES.has(docCat)) {
      statusUpdates.set(itemId, [
        'excluded_wrapper',
        `Excluded automatically (${wrapper || docCat} is non-taxable)`,
      ]);
    }
  }

  // 2. Identify W-2s and Year-End 1099s
  const w2Owners = new Set<string>();
  const w2CategoriesByOwner = new Map<string, Set<string>>();
  const accountsWith1099 = new Set<number>();

  for (const doc of activeDocs) {
    const cat = String(doc.doc_category ?? '');
    if (cat === 'w2' && doc.doc_owner) {
      const docOwner = String(doc.doc_owner);
      w2Owners.add(docOwner);
      let ownerCats = w2CategoriesByOwner.get(docOwner);
      if (!ownerCats) {
        ownerCats = new Set<string>();
        w2CategoriesByOwner.set(docOwner, ownerCats);
      }
      for (const wi of itemsByDoc.get(String(doc.id)) ?? []) {
        ownerCats.add(String(wi.category ?? ''));
      }
    }
    if (
      YEAR_END_1099_CATEGORIES.has(cat) &&
      doc.account_id !== null &&
      doc.account_id !== undefined
    ) {
      accountsWith1099.add(Number(doc.account_id));
    }
  }

  const isSupersededByW2 = (own: string, itemCat: string): boolean => {
    if (!w2Owners.has(own) || !PAYSLIP_WAGE_OR_TAX_CATEGORIES.has(itemCat)) {
      return false;
    }
    if (itemCat === 'pretax_commuter' || itemCat === 'withholding_casdi') {
      return w2CategoriesByOwner.get(own)?.has(itemCat) ?? false;
    }
    return true;
  };

  // 3. Group payslips by (owner, institution)
  const ytdPayslipGroups = new Map<
    string,
    { owner: string; inst: string; docs: DocumentRecord[] }
  >();
  const monthlyPayslipGroups = new Map<
    string,
    { owner: string; inst: string; docs: DocumentRecord[] }
  >();
  let latestPrimaryYtdEndDate: string | null = null;

  for (const doc of activeDocs) {
    if (doc.doc_category !== 'payslip') continue;
    const docId = String(doc.id);
    const docItems = itemsByDoc.get(docId) ?? [];
    const owner = String(doc.doc_owner || 'user');
    const inst = String(doc.institution || 'Employer');
    const groupKey = `${owner}\0${inst}`;
    const targetMap = isYtdPayslip(doc, docItems) ? ytdPayslipGroups : monthlyPayslipGroups;
    const existing = targetMap.get(groupKey);
    if (existing) {
      existing.docs.push(doc);
    } else {
      targetMap.set(groupKey, { owner, inst, docs: [doc] });
    }
  }

  // 3a. YTD Payslips (Workday): W-2 > latest YTD > older YTD / period rows
  for (const { owner, docs: groupDocs } of ytdPayslipGroups.values()) {
    let latestDocId: string | null = null;
    let latestEnd: string | null = null;
    for (const doc of groupDocs) {
      for (const item of itemsByDoc.get(String(doc.id)) ?? []) {
        const end = toDateIso(item.pay_period_end) ?? toDateIso(item.statement_date);
        if (end && (latestEnd === null || end > latestEnd)) {
          latestEnd = end;
          latestDocId = String(doc.id);
        }
      }
    }
    if (latestEnd && owner === 'user') {
      if (latestPrimaryYtdEndDate === null || latestEnd > latestPrimaryYtdEndDate) {
        latestPrimaryYtdEndDate = latestEnd;
      }
    }

    for (const doc of groupDocs) {
      const docId = String(doc.id);
      for (const item of itemsByDoc.get(docId) ?? []) {
        const itemId = Number(item.id);
        if (statusUpdates.get(itemId)?.[0].startsWith('excluded')) continue;
        const itemCat = String(item.category ?? '');
        if (isSupersededByW2(owner, itemCat)) {
          statusUpdates.set(itemId, [
            'superseded_by_w2',
            'Superseded by year-end W-2 for the same person/tax year',
          ]);
          continue;
        }
        const scope = String(item.amount_scope || 'period');
        const itemEnd = toDateIso(item.pay_period_end) ?? toDateIso(item.statement_date);
        if (
          scope === 'ytd' &&
          docId === latestDocId &&
          (latestEnd === null || itemEnd === latestEnd)
        ) {
          statusUpdates.set(itemId, [
            'active',
            latestEnd ? `Latest YTD snapshot as of ${latestEnd}` : 'Latest YTD snapshot',
          ]);
        } else {
          statusUpdates.set(itemId, [
            'superseded_by_newer_ytd',
            latestEnd
              ? `Superseded by latest YTD payslip (${latestEnd})`
              : 'Superseded by latest YTD snapshot',
          ]);
        }
      }
    }
  }

  // 3b. Monthly Payslips without YTD taxes (Cal Employee Connect)
  for (const { owner, inst, docs: groupDocs } of monthlyPayslipGroups.values()) {
    const docsByPeriod = new Map<string, DocumentRecord>();
    for (const doc of groupDocs) {
      const docItems = itemsByDoc.get(String(doc.id)) ?? [];
      const firstItem = docItems[0];
      const pkey = firstItem ? periodKey(firstItem, doc) : `${doc.id}\0${doc.id}`;
      docsByPeriod.set(pkey, doc);
    }
    const winningDocIds = new Set(Array.from(docsByPeriod.values(), (d) => String(d.id)));

    const observedMonths = new Set<string>(); // "YYYY-MM"
    const observedPairs: Array<[number, number]> = [];
    let observedGrossSumCents = 0;
    let maxYtdGrossCents = 0;
    let maxYtdPeriod: [number, number] | null = null;
    let docTaxYear: number | null = null;

    for (const doc of groupDocs) {
      const docId = String(doc.id);
      docTaxYear = doc.tax_year ?? docTaxYear;
      const meta = doc.parse_metadata_json ?? {};
      const isWinner = winningDocIds.has(docId);

      for (const item of itemsByDoc.get(docId) ?? []) {
        const itemId = Number(item.id);
        if (statusUpdates.get(itemId)?.[0].startsWith('excluded')) continue;
        const itemCat = String(item.category ?? '');
        if (isSupersededByW2(owner, itemCat)) {
          statusUpdates.set(itemId, [
            'superseded_by_w2',
            'Superseded by year-end W-2 for the same person/tax year',
          ]);
        } else if (!isWinner) {
          statusUpdates.set(itemId, [
            'superseded_by_newer_ytd',
            'Duplicate statement for same monthly pay period',
          ]);
        } else {
          statusUpdates.set(itemId, [
            'active',
            'Summed period-by-period (statement omits YTD tax withheld)',
          ]);
        }
      }

      if (isWinner) {
        const lbl = String(meta.pay_period_label ?? '');
        const slashIdx = lbl.indexOf('/');
        if (slashIdx !== -1) {
          const p0 = lbl.slice(0, slashIdx).trim();
          const p1 = lbl.slice(slashIdx + 1).trim();
          if (/^\d+$/.test(p0) && /^\d+$/.test(p1)) {
            const pm = Number.parseInt(p0, 10);
            const rawYr = Number.parseInt(p1, 10);
            const py = p1.length === 2 ? 2000 + rawYr : rawYr;
            const key = `${py}-${String(pm).padStart(2, '0')}`;
            if (!observedMonths.has(key)) {
              observedMonths.add(key);
              observedPairs.push([py, pm]);
            }
            const ytdG = Number(meta.ytd_gross_cents || 0);
            if (ytdG >= maxYtdGrossCents) {
              maxYtdGrossCents = ytdG;
              maxYtdPeriod = [py, pm];
            }
          }
        }
        observedGrossSumCents += Number(meta.gross_cents || 0);
      }
    }

    // Missing month & YTD gross gap detection (only if W-2 isn't already present)
    if (!w2Owners.has(owner) && observedPairs.length > 0) {
      const maxObsYear = Math.max(...observedPairs.map(([y]) => y));
      const targetYear = docTaxYear ?? maxObsYear;
      const targetMonths = observedPairs.filter(([y]) => y === targetYear).map(([, m]) => m);
      const maxM = targetMonths.length > 0 ? Math.max(...targetMonths) : 1;
      const missing: string[] = [];

      for (const doc of docsByPeriod.values()) {
        const meta = doc.parse_metadata_json ?? {};
        if (String(meta.pay_period_label ?? '').startsWith('01/')) {
          const janGross = Number(meta.gross_cents || 0);
          const janYtd = Number(meta.ytd_gross_cents || 0);
          if (janYtd > janGross && !observedMonths.has(`${targetYear - 1}-12`)) {
            missing.push(`12/${String(targetYear - 1).slice(-2)}`);
          }
        }
      }
      for (let m = 1; m <= maxM; m++) {
        const key = `${targetYear}-${String(m).padStart(2, '0')}`;
        if (!observedMonths.has(key)) {
          missing.push(`${String(m).padStart(2, '0')}/${String(targetYear).slice(-2)}`);
        }
      }
      if (missing.length > 0) {
        warnings.push({
          code: 'missing_monthly_payslips',
          severity: 'warning',
          title: `Missing ${inst} monthly payslips (${missing.join(', ')})`,
          message:
            `${inst} payslips do not print YTD Federal/CA tax withheld, so taxes are summed ` +
            `month-by-month. Missing periods (${missing.join(', ')}) will understate YTD income ` +
            'and tax withheld until uploaded.',
          details: { owner, institution: inst, missing_periods: missing },
        });
      }
      const gapCents = maxYtdGrossCents - observedGrossSumCents;
      if (maxYtdGrossCents > 0 && gapCents > 100) {
        const periodSuffix = maxYtdPeriod
          ? ` (as of ${String(maxYtdPeriod[1]).padStart(2, '0')}/${maxYtdPeriod[0]})`
          : '';
        warnings.push({
          code: 'monthly_ytd_gross_gap',
          severity: 'warning',
          title: `${inst} YTD Gross exceeds observed payslips by $${formatDollars(gapCents)}`,
          message:
            `Latest observed YTD Gross is $${formatDollars(maxYtdGrossCents)}${periodSuffix}, ` +
            `while summed observed payslips total $${formatDollars(observedGrossSumCents)}. ` +
            'Upload the missing monthly PDFs to capture the remaining withholding.',
          details: {
            owner,
            institution: inst,
            ytd_gross_cents: maxYtdGrossCents,
            observed_gross_cents: observedGrossSumCents,
            gap_cents: gapCents,
          },
        });
      }
    }
  }

  // 4. 1099 > Monthly Statement superseding per account
  for (const doc of activeDocs) {
    if (MONTHLY_STATEMENT_CATEGORIES.has(String(doc.doc_category ?? ''))) {
      const acctId = doc.account_id;
      if (acctId !== null && acctId !== undefined && accountsWith1099.has(Number(acctId))) {
        for (const item of itemsByDoc.get(String(doc.id)) ?? []) {
          const itemId = Number(item.id);
          if (!statusUpdates.get(itemId)?.[0].startsWith('excluded')) {
            statusUpdates.set(itemId, [
              'superseded_by_1099',
              'Superseded by year-end Form 1099 for this account',
            ]);
          }
        }
      }
    }
  }

  // 5. Shareworks vs employer payslip RSU deduplication (date-aware)
  for (const doc of activeDocs) {
    if (doc.doc_category !== 'rsu_statement') continue;
    for (const item of itemsByDoc.get(String(doc.id)) ?? []) {
      const itemId = Number(item.id);
      if (statusUpdates.get(itemId)?.[0].startsWith('excluded')) continue;
      if (item.category !== 'rsu_income' && item.category !== 'rsu_withholding_total') continue;
      if (w2Owners.has('user')) {
        statusUpdates.set(itemId, ['matched_rsu_dedup', 'Included in year-end employer W-2']);
        continue;
      }
      const stmtDate = toDateIso(item.statement_date);
      if (
        latestPrimaryYtdEndDate !== null &&
        stmtDate !== null &&
        stmtDate <= latestPrimaryYtdEndDate
      ) {
        statusUpdates.set(itemId, [
          'matched_rsu_dedup',
          `Already reflected in employer YTD payslip through ${latestPrimaryYtdEndDate}`,
        ]);
      } else if (
        latestPrimaryYtdEndDate !== null &&
        stmtDate !== null &&
        stmtDate > latestPrimaryYtdEndDate
      ) {
        statusUpdates.set(itemId, [
          'active',
          `Post-latest-payslip RSU vest (${stmtDate} > ${latestPrimaryYtdEndDate}); ` +
            'included until newer payslip syncs',
        ]);
      }
    }
  }

  // 6. Collect document-level educational & confirmation warnings
  for (const doc of activeDocs) {
    const pstatus = doc.parse_status;
    if (pstatus === 'unreadable_scan') {
      warnings.push({
        code: 'unreadable_scan',
        severity: 'error',
        title: `Unreadable scan: ${doc.original_filename}`,
        message: 'PDF contains zero extractable text characters; manual entry or OCR is needed.',
        details: { document_id: String(doc.id) },
      });
    } else if (pstatus === 'needs_confirmation') {
      warnings.push({
        code: 'needs_confirmation',
        severity: 'info',
        title: `Needs confirmation: ${doc.original_filename}`,
        message: 'Extracted via local LLM or prior-year return parser; review and confirm lines.',
        details: { document_id: String(doc.id) },
      });
    } else if (pstatus === 'unmatched') {
      warnings.push({
        code: 'unmatched_document',
        severity: 'warning',
        title: `Unclassified statement: ${doc.original_filename}`,
        message:
          'Did not match a Tier 1 parser; routed to Needs Review or eligible for Local LLM parse.',
        details: { document_id: String(doc.id) },
      });
    }

    const meta = doc.parse_metadata_json ?? {};
    if (meta.noncovered_basis_trap) {
      warnings.push({
        code: 'noncovered_1099b_trap',
        severity: 'warning',
        title: `Noncovered 1099-B Basis Trap (${doc.original_filename})`,
        message: String(
          meta.noncovered_basis_message ||
            'IRS-reported basis is $0.00; using informational cost basis + wash sales to avoid double taxation.',
        ),
        details: {
          document_id: String(doc.id),
          proceeds_cents: meta.proceeds_cents,
          informational_basis_cents: meta.informational_basis_cents,
          adjusted_gain_cents: meta.adjusted_gain_cents,
        },
      });
    }
  }

  metrics.latest_primary_payslip_end = latestPrimaryYtdEndDate;

  return {
    statusUpdates,
    warnings,
    metrics,
  };
}
