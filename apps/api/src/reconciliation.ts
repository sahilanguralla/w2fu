import type {
  ReconciliationReport,
  AccountRecord,
  DocumentRecord,
  DomainWarning,
  IgnoredMissingPeriodRecord,
  LineItemRecord,
  OwnerRole,
  ReconciliationStatus,
} from '@w2fu/shared';
import { buildDocumentSeriesKey } from './document-groups.js';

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
    const dt = new Date(Date.UTC(y!, m! - 1, d));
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
  const lbl = String(meta.pay_period_label ?? end ?? doc.id ?? '');
  return `${lbl}\0${lbl}`;
}

function compareLex(a: string, b: string): number {
  return a > b ? 1 : a < b ? -1 : 0;
}

function normalizeLabel(label: unknown): string {
  return String(label ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

type PayoutKind = 'regular' | 'bonus' | 'supplemental' | 'rsu' | 'off_cycle';

const BONUS_KIND_RE = /\b(bonus|award|spot|sign-?on|commission|lump[\s-]+sum)\b/i;
const SUPPLEMENTAL_KIND_RE =
  /\b(supplemental|retro(?:active)?|overtime|reimbursement|stipend|severance|relocation|differential|vacation)\b/i;
const RSU_KIND_RE = /\b(rsu|restricted\s+stock)\b/i;
const OFF_CYCLE_KIND_RE = /\b(off[- ]?cycle|ad[- ]?hoc)\b/i;
const REGULAR_KIND_RE = /\b(salary|regular|flex\s+cash|coben\s+cash)\b/i;

function inferPayoutKind(doc: DocumentRecord, items: LineItemRecord[]): PayoutKind {
  const meta = doc.parse_metadata_json ?? {};
  const metaKindRaw = String(meta.payout_kind ?? meta.pay_type ?? meta.check_type ?? '').trim();
  if (metaKindRaw) {
    if (RSU_KIND_RE.test(metaKindRaw)) return 'rsu';
    if (BONUS_KIND_RE.test(metaKindRaw)) return 'bonus';
    if (OFF_CYCLE_KIND_RE.test(metaKindRaw)) return 'off_cycle';
    if (SUPPLEMENTAL_KIND_RE.test(metaKindRaw)) return 'supplemental';
    if (REGULAR_KIND_RE.test(metaKindRaw)) return 'regular';
  }

  let hasRegular = false;
  let hasRsu = false;
  let hasBonus = false;
  let hasOffCycle = false;
  let hasSupplemental = false;

  for (const item of items) {
    const scope = String(item.amount_scope || 'period');
    if (scope !== 'period') continue;
    const cat = String(item.category || '');
    const lbl = String(item.label || '');
    if (cat === 'rsu_income' || (cat === 'wage_regular' && RSU_KIND_RE.test(lbl))) {
      hasRsu = true;
      continue;
    }
    if (cat !== 'wage_regular' && cat !== 'wage_imputed') continue;
    if (BONUS_KIND_RE.test(lbl)) {
      hasBonus = true;
    } else if (OFF_CYCLE_KIND_RE.test(lbl)) {
      hasOffCycle = true;
    } else if (SUPPLEMENTAL_KIND_RE.test(lbl)) {
      hasSupplemental = true;
    } else if (cat === 'wage_regular' && REGULAR_KIND_RE.test(lbl)) {
      hasRegular = true;
    }
  }

  if (hasRegular) return 'regular';
  if (hasRsu) return 'rsu';
  if (hasBonus) return 'bonus';
  if (hasOffCycle) return 'off_cycle';
  if (hasSupplemental) return 'supplemental';
  return 'regular';
}

function buildLineItemSignature(items: LineItemRecord[]): string {
  const parts = items.map(
    (it) =>
      `${String(it.amount_scope || 'period')}\0${String(it.category || '')}\0${normalizeLabel(it.label)}\0${Number(it.amount_cents || 0)}`,
  );
  parts.sort(compareLex);
  return parts.join('\n');
}

function docPeriodKey(items: LineItemRecord[], doc: DocumentRecord): string {
  for (const item of items) {
    const start = toDateIso(item.pay_period_start);
    const end = toDateIso(item.pay_period_end);
    if (start && end) {
      return `${start}\0${end}`;
    }
  }
  const meta = doc.parse_metadata_json ?? {};
  if (meta.pay_period_label) {
    const lbl = String(meta.pay_period_label);
    return `${lbl}\0${lbl}`;
  }
  const firstItem = items[0];
  return firstItem ? periodKey(firstItem, doc) : `${doc.id}\0${doc.id}`;
}

function docStatementDate(items: LineItemRecord[], doc: DocumentRecord): string {
  let maxDate: string | null = null;
  for (const item of items) {
    const d = toDateIso(item.statement_date) ?? toDateIso(item.pay_period_end);
    if (d !== null && (maxDate === null || d > maxDate)) {
      maxDate = d;
    }
  }
  if (maxDate !== null) return maxDate;
  const meta = doc.parse_metadata_json ?? {};
  return toDateIso(meta.statement_date) ?? toDateIso(meta.statement_period_end) ?? '';
}

function isConsolidatedBrokerageStatement(
  doc: DocumentRecord,
  docItems: LineItemRecord[],
  accountsById: Map<number, AccountRecord> | Record<number, AccountRecord>,
): boolean {
  const meta = doc.parse_metadata_json ?? {};
  if (Boolean(meta.is_consolidated) || Boolean(meta.consolidated_multi_account)) {
    return true;
  }
  if (Array.isArray(meta.accounts) && meta.accounts.length > 1) {
    return true;
  }
  if (doc.account_id === null || doc.account_id === undefined) {
    return true;
  }
  const acct = getAccount(accountsById, doc.account_id);
  if (acct !== undefined && !String(acct.account_last4 ?? '').trim()) {
    return true;
  }
  const distinctLast4 = new Set<string>();
  const distinctAcctIds = new Set<number>();
  for (const it of docItems) {
    if (it.account_id !== null && it.account_id !== undefined) {
      distinctAcctIds.add(Number(it.account_id));
    }
    const last4 = String(it.source_metadata_json?.account_last4 ?? '').trim();
    if (last4) distinctLast4.add(last4);
  }
  return distinctLast4.size > 1 || distinctAcctIds.size > 1;
}

/**
 * Apply Phase 2 precedence/dedup rules across a tax year's active documents and line items.
 */
export function reconcileTaxYear(
  documents: DocumentRecord[],
  lineItems: LineItemRecord[],
  accountsById: Map<number, AccountRecord> | Record<number, AccountRecord>,
  opts?: { ignoredMissingPeriods?: IgnoredMissingPeriodRecord[] },
): ReconciliationReport {
  const statusUpdates = new Map<number, [ReconciliationStatus, string]>();
  const warnings: DomainWarning[] = [];
  const metrics: Record<string, unknown> = {};
  const ignoredPeriodKeys = new Set<string>();
  for (const ig of opts?.ignoredMissingPeriods ?? []) {
    ignoredPeriodKeys.add(`${ig.series_key}\0${ig.tax_year}\0${ig.period_key}`);
  }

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
    const itemMetaWrapper = String(item.source_metadata_json?.tax_wrapper ?? '').trim();
    const wrapper = itemMetaWrapper || String(acct?.tax_wrapper ?? '');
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
  const ownerInstWith1099 = new Set<string>();
  const ownerInstLast4With1099 = new Set<string>();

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
    if (YEAR_END_1099_CATEGORIES.has(cat)) {
      if (doc.account_id !== null && doc.account_id !== undefined) {
        accountsWith1099.add(Number(doc.account_id));
      }
      for (const it of itemsByDoc.get(String(doc.id)) ?? []) {
        if (it.account_id !== null && it.account_id !== undefined) {
          accountsWith1099.add(Number(it.account_id));
        }
      }
      const ownerLower = String(doc.doc_owner || 'user')
        .trim()
        .toLowerCase();
      const instLower = String(doc.institution || '')
        .trim()
        .toLowerCase();
      if (instLower) {
        ownerInstWith1099.add(`${ownerLower}\0${instLower}`);
        const acct = getAccount(accountsById, doc.account_id);
        const last4 = String(
          doc.parse_metadata_json?.account_last4 ?? acct?.account_last4 ?? '',
        ).trim();
        if (last4) {
          ownerInstLast4With1099.add(`${ownerLower}\0${instLower}\0${last4}`);
        }
      }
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

  // 3a. YTD Payslips (Workday): W-2 > latest YTD snapshot > older YTD / period rows
  for (const { owner, docs: groupDocs } of ytdPayslipGroups.values()) {
    interface YtdSnapshot {
      key: string;
      docId: string;
      payPeriodEnd: string;
      statementDate: string;
      periodDate: string;
      hasYtdItems: boolean;
      ytdTaxableWages: number;
      ytdTaxesWithheld: number;
      items: LineItemRecord[];
    }

    // Group non-excluded items by (docId, payPeriodEnd, statementDate), splitting by page_number
    // ONLY if multiple distinct pages in the same (docId, payPeriodEnd, statementDate) each emit
    // cumulative YTD wage/tax summary lines (i.e., two distinct checks in one PDF with identical dates).
    const rawBuckets = new Map<
      string,
      { docId: string; payPeriodEnd: string; statementDate: string; items: LineItemRecord[] }
    >();

    for (const doc of groupDocs) {
      const docId = String(doc.id);
      for (const item of itemsByDoc.get(docId) ?? []) {
        const itemId = Number(item.id);
        if (statusUpdates.get(itemId)?.[0].startsWith('excluded')) continue;
        const pEnd = toDateIso(item.pay_period_end) ?? '';
        const sDate = toDateIso(item.statement_date) ?? '';
        const rKey = `${docId}\0${pEnd}\0${sDate}`;
        const existing = rawBuckets.get(rKey);
        if (existing) {
          existing.items.push(item);
        } else {
          rawBuckets.set(rKey, { docId, payPeriodEnd: pEnd, statementDate: sDate, items: [item] });
        }
      }
    }

    const snapshots: YtdSnapshot[] = [];
    const itemToSnapKey = new Map<number, string>();

    const addSnapshot = (
      key: string,
      docId: string,
      payPeriodEnd: string,
      statementDate: string,
      snapItems: LineItemRecord[],
    ) => {
      let hasYtdItems = false;
      let fedWagesYtd = 0;
      let medWagesYtd = 0;
      let oasdiWagesYtd = 0;
      let earningsYtd = 0;
      let taxesWithheldYtd = 0;

      for (const it of snapItems) {
        itemToSnapKey.set(Number(it.id), key);
        if (String(it.amount_scope || 'period') !== 'ytd') continue;
        hasYtdItems = true;
        const cat = String(it.category || '');
        const amt = Number(it.amount_cents || 0);
        if (cat === 'taxable_wages_fed') {
          fedWagesYtd += amt;
        } else if (cat === 'taxable_wages_medicare') {
          medWagesYtd += amt;
        } else if (cat === 'taxable_wages_oasdi') {
          oasdiWagesYtd += amt;
        } else if (cat === 'wage_regular' || cat === 'rsu_income' || cat === 'wage_imputed') {
          earningsYtd += amt;
        }
        if (cat.startsWith('withholding_')) {
          taxesWithheldYtd += amt;
        }
      }

      const ytdTaxableWages =
        fedWagesYtd > 0
          ? fedWagesYtd
          : medWagesYtd > 0
            ? medWagesYtd
            : oasdiWagesYtd > 0
              ? oasdiWagesYtd
              : earningsYtd;

      snapshots.push({
        key,
        docId,
        payPeriodEnd,
        statementDate,
        periodDate: payPeriodEnd || statementDate,
        hasYtdItems,
        ytdTaxableWages,
        ytdTaxesWithheld: taxesWithheldYtd,
        items: snapItems,
      });
    };

    for (const [rKey, bucket] of rawBuckets.entries()) {
      const ytdFedPages = new Set<number>();
      const ytdMedPages = new Set<number>();
      const ytdFedWhPages = new Set<number>();
      for (const it of bucket.items) {
        if (String(it.amount_scope || 'period') !== 'ytd') continue;
        const pNum = Number(it.page_number || 1);
        const cat = String(it.category || '');
        if (cat === 'taxable_wages_fed') ytdFedPages.add(pNum);
        else if (cat === 'taxable_wages_medicare') ytdMedPages.add(pNum);
        else if (cat === 'withholding_fed') ytdFedWhPages.add(pNum);
      }

      const shouldSplitByPage =
        ytdFedPages.size > 1 || ytdMedPages.size > 1 || ytdFedWhPages.size > 1;
      if (shouldSplitByPage) {
        const byPage = new Map<number, LineItemRecord[]>();
        for (const it of bucket.items) {
          const pNum = Number(it.page_number || 1);
          const list = byPage.get(pNum);
          if (list) list.push(it);
          else byPage.set(pNum, [it]);
        }
        for (const [pNum, pageItems] of byPage.entries()) {
          addSnapshot(
            `${rKey}\0${pNum}`,
            bucket.docId,
            bucket.payPeriodEnd,
            bucket.statementDate,
            pageItems,
          );
        }
      } else {
        addSnapshot(rKey, bucket.docId, bucket.payPeriodEnd, bucket.statementDate, bucket.items);
      }
    }

    const eligibleSnapshots = snapshots.filter((s) => s.hasYtdItems);
    const rankedSnapshots = eligibleSnapshots.length > 0 ? eligibleSnapshots : snapshots;

    const compareSnapshots = (a: YtdSnapshot, b: YtdSnapshot): number =>
      compareLex(a.periodDate, b.periodDate) ||
      compareLex(a.statementDate, b.statementDate) ||
      a.ytdTaxableWages - b.ytdTaxableWages ||
      a.ytdTaxesWithheld - b.ytdTaxesWithheld ||
      compareLex(a.docId, b.docId) ||
      compareLex(a.key, b.key);

    let winningSnapshot: YtdSnapshot | null = null;
    for (const snap of rankedSnapshots) {
      if (winningSnapshot === null || compareSnapshots(snap, winningSnapshot) > 0) {
        winningSnapshot = snap;
      }
    }

    const winningEffectiveDate: string | null = winningSnapshot
      ? winningSnapshot.payPeriodEnd && winningSnapshot.statementDate
        ? winningSnapshot.payPeriodEnd >= winningSnapshot.statementDate
          ? winningSnapshot.payPeriodEnd
          : winningSnapshot.statementDate
        : winningSnapshot.payPeriodEnd || winningSnapshot.statementDate || null
      : null;

    if (winningEffectiveDate && owner === 'user') {
      if (latestPrimaryYtdEndDate === null || winningEffectiveDate > latestPrimaryYtdEndDate) {
        latestPrimaryYtdEndDate = winningEffectiveDate;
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
        const snapKey = itemToSnapKey.get(itemId);
        if (
          scope === 'ytd' &&
          winningSnapshot !== null &&
          snapKey !== undefined &&
          snapKey === winningSnapshot.key
        ) {
          statusUpdates.set(itemId, [
            'active',
            winningEffectiveDate
              ? `Latest YTD snapshot as of ${winningEffectiveDate}`
              : 'Latest YTD snapshot',
          ]);
        } else {
          statusUpdates.set(itemId, [
            'superseded_by_newer_ytd',
            winningEffectiveDate
              ? `Superseded by latest YTD payslip (${winningEffectiveDate})`
              : 'Superseded by latest YTD snapshot',
          ]);
        }
      }
    }
  }

  // 3b. Monthly / Period-Summed Payslips without YTD taxes (Cal Employee Connect)
  for (const { owner, inst, docs: groupDocs } of monthlyPayslipGroups.values()) {
    interface MonthlyDocSig {
      doc: DocumentRecord;
      docId: string;
      periodKey: string;
      statementDate: string;
      payoutKind: PayoutKind;
      lineItemSignature: string;
      nonExcludedItems: LineItemRecord[];
    }

    const docSigs: MonthlyDocSig[] = groupDocs.map((doc) => {
      const docId = String(doc.id);
      const nonExcludedItems = (itemsByDoc.get(docId) ?? []).filter(
        (it) => !statusUpdates.get(Number(it.id))?.[0].startsWith('excluded'),
      );
      return {
        doc,
        docId,
        periodKey: docPeriodKey(nonExcludedItems, doc),
        statementDate: docStatementDate(nonExcludedItems, doc),
        payoutKind: inferPayoutKind(doc, nonExcludedItems),
        lineItemSignature: buildLineItemSignature(nonExcludedItems),
        nonExcludedItems,
      };
    });

    // Deterministic winner order: prefer docs with a statementDate, then lexicographically smallest docId
    const sortedSigs = [...docSigs].sort((a, b) => {
      const aHasDate = a.statementDate ? 0 : 1;
      const bHasDate = b.statementDate ? 0 : 1;
      return aHasDate - bHasDate || compareLex(a.docId, b.docId);
    });

    const winningSigs: MonthlyDocSig[] = [];
    const winningDocIds = new Set<string>();

    for (const cand of sortedSigs) {
      const isDuplicate = winningSigs.some((existing) => {
        if (existing.periodKey !== cand.periodKey) return false;
        if (existing.payoutKind !== cand.payoutKind) return false;
        if (!cand.lineItemSignature || existing.lineItemSignature !== cand.lineItemSignature) {
          return false;
        }
        return (
          existing.statementDate === '' ||
          cand.statementDate === '' ||
          existing.statementDate === cand.statementDate
        );
      });
      if (!isDuplicate) {
        winningSigs.push(cand);
        winningDocIds.add(cand.docId);
      }
    }

    const observedMonths = new Set<string>(); // "YYYY-MM"
    const observedPairs: [number, number][] = [];
    let observedGrossSumCents = 0;
    let maxYtdGrossCents = 0;
    let maxYtdPeriod: [number, number] | null = null;
    let docTaxYear: number | null = null;

    for (const sig of docSigs) {
      const { doc, docId, nonExcludedItems } = sig;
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
        let parsedPeriod: [number, number] | null = null;
        if (slashIdx !== -1) {
          const p0 = lbl.slice(0, slashIdx).trim();
          const p1 = lbl.slice(slashIdx + 1).trim();
          if (/^\d+$/.test(p0) && /^\d+$/.test(p1)) {
            const pm = Number.parseInt(p0, 10);
            const rawYr = Number.parseInt(p1, 10);
            const py = p1.length === 2 ? 2000 + rawYr : rawYr;
            parsedPeriod = [py, pm];
            const key = `${py}-${String(pm).padStart(2, '0')}`;
            if (!observedMonths.has(key)) {
              observedMonths.add(key);
              observedPairs.push([py, pm]);
            }
          }
        }
        const ytdG = Number(meta.ytd_gross_cents || 0);
        if (ytdG >= maxYtdGrossCents && ytdG > 0) {
          maxYtdGrossCents = ytdG;
          if (parsedPeriod) {
            maxYtdPeriod = parsedPeriod;
          }
        }

        const metaGross = Number(meta.gross_cents || 0);
        const fallbackGross = nonExcludedItems
          .filter(
            (it) =>
              String(it.amount_scope || 'period') === 'period' && it.category === 'wage_regular',
          )
          .reduce((acc, it) => acc + Number(it.amount_cents || 0), 0);
        observedGrossSumCents += metaGross > 0 ? metaGross : fallbackGross;
      }
    }

    // Missing month & YTD gross gap detection (only if W-2 isn't already present)
    if (!w2Owners.has(owner) && observedPairs.length > 0) {
      const maxObsYear = Math.max(...observedPairs.map(([y]) => y));
      const targetYear = docTaxYear ?? maxObsYear;
      const targetMonths = observedPairs.filter(([y]) => y === targetYear).map(([, m]) => m);
      const maxM = targetMonths.length > 0 ? Math.max(...targetMonths) : 1;
      const missing: string[] = [];

      let janTotalGross = 0;
      let janMaxYtd = 0;
      for (const sig of winningSigs) {
        const meta = sig.doc.parse_metadata_json ?? {};
        if (String(meta.pay_period_label ?? '').startsWith('01/')) {
          const metaGross = Number(meta.gross_cents || 0);
          const fallbackGross = sig.nonExcludedItems
            .filter(
              (it) =>
                String(it.amount_scope || 'period') === 'period' && it.category === 'wage_regular',
            )
            .reduce((acc, it) => acc + Number(it.amount_cents || 0), 0);
          janTotalGross += metaGross > 0 ? metaGross : fallbackGross;
          const janYtd = Number(meta.ytd_gross_cents || 0);
          if (janYtd > janMaxYtd) janMaxYtd = janYtd;
        }
      }
      const ownerRole: OwnerRole | null =
        owner === 'user' || owner === 'spouse' || owner === 'joint' ? owner : null;
      const seriesKey = buildDocumentSeriesKey('payslip', ownerRole, inst);
      const isPeriodIgnored = (targetPeriodKey: string): boolean =>
        ignoredPeriodKeys.has(`${seriesKey}\0${targetYear}\0${targetPeriodKey}`) ||
        ignoredPeriodKeys.has(
          `${seriesKey}\0${Number(targetPeriodKey.slice(0, 4))}\0${targetPeriodKey}`,
        );

      const priorDecKey = `${targetYear - 1}-12`;
      if (
        janMaxYtd > janTotalGross &&
        !observedMonths.has(priorDecKey) &&
        !isPeriodIgnored(priorDecKey)
      ) {
        missing.push(`12/${String(targetYear - 1).slice(-2)}`);
      }
      for (let m = 1; m <= maxM; m += 1) {
        const key = `${targetYear}-${String(m).padStart(2, '0')}`;
        if (!observedMonths.has(key) && !isPeriodIgnored(key)) {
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

  // 3c. Monthly Brokerage Statements with YTD snapshots: keep ONLY latest statement's YTD items active
  const ytdBrokerageGroups = new Map<
    string,
    { doc: DocumentRecord; docId: string; effectiveDate: string; items: LineItemRecord[] }[]
  >();

  for (const doc of activeDocs) {
    if (doc.doc_category !== 'brokerage_statement') continue;
    const docId = String(doc.id);
    const docItems = itemsByDoc.get(docId) ?? [];
    const nonExcludedItems = docItems.filter(
      (it) => !statusUpdates.get(Number(it.id))?.[0].startsWith('excluded'),
    );
    const hasYtd = nonExcludedItems.some((it) => String(it.amount_scope || 'period') === 'ytd');
    if (!hasYtd) continue;

    const ownerLower = String(doc.doc_owner || 'user')
      .trim()
      .toLowerCase();
    const instLower = String(doc.institution || 'brokerage')
      .trim()
      .toLowerCase();
    const acctPart =
      doc.account_id !== null && doc.account_id !== undefined
        ? `acct:${Number(doc.account_id)}`
        : 'portfolio';
    const groupKey = `${ownerLower}\0${instLower}\0${acctPart}`;
    const effectiveDate = docStatementDate(nonExcludedItems, doc);

    const entry = { doc, docId, effectiveDate, items: nonExcludedItems };
    const list = ytdBrokerageGroups.get(groupKey);
    if (list) list.push(entry);
    else ytdBrokerageGroups.set(groupKey, [entry]);
  }

  for (const group of ytdBrokerageGroups.values()) {
    let winner = group[0]!;
    for (const cand of group.slice(1)) {
      const cmp =
        compareLex(cand.effectiveDate, winner.effectiveDate) ||
        compareLex(cand.docId, winner.docId);
      if (cmp > 0) {
        winner = cand;
      }
    }

    for (const entry of group) {
      const isWinner = entry.docId === winner.docId;
      for (const item of entry.items) {
        const itemId = Number(item.id);
        if (statusUpdates.get(itemId)?.[0].startsWith('excluded')) continue;
        const scope = String(item.amount_scope || 'period');
        if (isWinner && scope === 'ytd') {
          statusUpdates.set(itemId, [
            'active',
            winner.effectiveDate
              ? `Latest brokerage YTD snapshot as of ${winner.effectiveDate}`
              : 'Latest brokerage YTD snapshot',
          ]);
        } else if (isWinner && scope === 'informational') {
          statusUpdates.set(itemId, [
            'active',
            winner.effectiveDate
              ? `Informational item on latest brokerage statement (${winner.effectiveDate})`
              : 'Informational item on latest brokerage statement',
          ]);
        } else {
          statusUpdates.set(itemId, [
            'superseded_by_newer_ytd',
            winner.effectiveDate
              ? `Superseded by latest brokerage YTD statement (${winner.effectiveDate})`
              : 'Superseded by latest brokerage YTD statement',
          ]);
        }
      }
    }
  }

  // 4. 1099 > Monthly Statement superseding per account and per consolidated (owner, institution)
  for (const doc of activeDocs) {
    if (MONTHLY_STATEMENT_CATEGORIES.has(String(doc.doc_category ?? ''))) {
      const docItems = itemsByDoc.get(String(doc.id)) ?? [];
      const docAcctId = doc.account_id;
      const ownerLower = String(doc.doc_owner || 'user')
        .trim()
        .toLowerCase();
      const instLower = String(doc.institution || '')
        .trim()
        .toLowerCase();
      const ownerInstKey = `${ownerLower}\0${instLower}`;
      const isConsolidated =
        doc.doc_category === 'brokerage_statement' &&
        isConsolidatedBrokerageStatement(doc, docItems, accountsById);
      const docSuperseded =
        (docAcctId !== null &&
          docAcctId !== undefined &&
          accountsWith1099.has(Number(docAcctId))) ||
        (isConsolidated && instLower !== '' && ownerInstWith1099.has(ownerInstKey));

      for (const item of docItems) {
        const itemId = Number(item.id);
        if (statusUpdates.get(itemId)?.[0].startsWith('excluded')) continue;
        const itemAcctSuperseded =
          item.account_id !== null &&
          item.account_id !== undefined &&
          accountsWith1099.has(Number(item.account_id));
        const itemLast4 = String(item.source_metadata_json?.account_last4 ?? '').trim();
        const itemLast4Superseded =
          instLower !== '' &&
          itemLast4 !== '' &&
          ownerInstLast4With1099.has(`${ownerInstKey}\0${itemLast4}`);
        if (docSuperseded || itemAcctSuperseded || itemLast4Superseded) {
          statusUpdates.set(itemId, [
            'superseded_by_1099',
            'Superseded by year-end Form 1099 for this account',
          ]);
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
    if (meta.blocked_wash_sale_adjusted) {
      warnings.push({
        code: 'shareworks_wash_sale_adjusted_blocked',
        severity: 'error',
        title: `Blocked wash-sale-adjusted statement: ${doc.original_filename}`,
        message: String(
          meta.blocked_reason ||
            'Wash-sale-adjusted Shareworks statements are blocked from tax calculations. Upload the original Shareworks statement instead.',
        ),
        details: {
          document_id: String(doc.id),
          doc_category: doc.doc_category ?? null,
        },
      });
    }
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
