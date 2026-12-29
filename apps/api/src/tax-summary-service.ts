import type {
  ReconciliationReport,
  AccountRecord,
  DocumentRecord,
  DomainWarning,
  EstimatedPaymentRecord,
  HouseholdSettings,
  LineItemProvenanceResponse,
  LineItemRecord,
  PriorYearReturnRecord,
  RsuGrantRecord,
  RsuVestRecord,
  TaxConfig,
  TaxSummaryResponse,
  TaxWaterfallResponse,
  WaterfallLineItem,
  WaterfallStage,
  WithholdingPlanResponse,
} from '@w2fu/shared';
import type { DatabasePort } from './types/db.js';
import { Decimal, DecimalValue, HUNDRED, ONE, ZERO, parseDecimal, roundCents } from './decimal.js';
import { computeEarnerBreakdown, computeEarnerBreakdownWithAnnual } from './earner-summary.js';
import { reconcileTaxYear } from './reconciliation.js';
import { projectRsuYear } from './rsu-schedule.js';
import { maskPii } from './security.js';
import {
  DEFAULT_HOUSEHOLD_SETTINGS,
  normalizeStateCode,
  resolveActiveStates,
} from './state-registry.js';
import { type TaxInput, computeAnnualTaxes, computeQuarterlyPlan } from './tax-engine.js';
import { getDefaultTaxConfig } from './tax-tables.js';
import { extractEmpiricalBaselines, planNextYearWithholding } from './withholding-planner.js';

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

function pctInt(cents: number, pct: unknown): number {
  try {
    const decPct = parseDecimal(pct, 'pct');
    return roundCents(new Decimal(cents).times(decPct).div(HUNDRED));
  } catch {
    return 0;
  }
}

function formatDollars(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

interface YearContext {
  docs: DocumentRecord[];
  items: LineItemRecord[];
  accountsById: Map<number, AccountRecord>;
  recon: ReconciliationReport;
  taxCfg: TaxConfig;
  priorYear: PriorYearReturnRecord | null;
  directPayments: EstimatedPaymentRecord[];
  grants: RsuGrantRecord[];
  vests: RsuVestRecord[];
  householdSettings: HouseholdSettings;
}

const STATE_ITEM_CATEGORIES: ReadonlySet<string> = new Set([
  'withholding_ca',
  'taxable_wages_ca',
  'w2_box16_ca_wages',
  'withholding_casdi',
  'withholding_ny',
  'taxable_wages_ny',
  'w2_box16_ny_wages',
  'withholding_state',
  'taxable_wages_state',
  'w2_box16_state_wages',
]);

/**
 * Aggregates reconciled line items, RSU schedules, and tax tables into dashboard outputs.
 */
export class TaxSummaryService {
  private readonly db: DatabasePort;

  constructor(db: DatabasePort) {
    this.db = db;
  }

  private async loadYearContext(taxYear: number): Promise<YearContext> {
    const allDocs = await this.db.listDocuments({ taxYear, includeArchived: false });
    const allItems = await this.db.listLineItems({ taxYear, activeDocsOnly: true });
    const accounts = await this.db.listAccounts({ activeOnly: false });
    const accountsById = new Map<number, AccountRecord>();
    for (const a of accounts) {
      accountsById.set(Number(a.id), a);
    }
    const ignoredMissingPeriods =
      typeof this.db.listIgnoredMissingPeriods === 'function'
        ? await this.db.listIgnoredMissingPeriods({ taxYear })
        : [];

    const recon = reconcileTaxYear(allDocs, allItems, accountsById, { ignoredMissingPeriods });
    if (recon.statusUpdates.size > 0) {
      await this.db.updateLineItemReconciliation(recon.statusUpdates);
      for (const item of allItems) {
        const iid = Number(item.id);
        if (
          item.confidence_status === 'excluded' ||
          item.reconciliation_status === 'excluded_user'
        ) {
          continue;
        }
        const upd = recon.statusUpdates.get(iid);
        if (upd) {
          const [reconciliationStatus, reconciliationNote] = upd;
          item.reconciliation_status = reconciliationStatus;
          item.reconciliation_note = reconciliationNote;
        }
      }
    }

    const cfgRow = await this.db.getTaxConfig(taxYear);
    const taxCfg: TaxConfig =
      cfgRow && cfgRow.config_json && typeof cfgRow.config_json === 'object'
        ? structuredClone(cfgRow.config_json)
        : getDefaultTaxConfig(taxYear);

    const priorYear = await this.db.getPriorYearReturn(taxYear - 1);
    const directPayments = await this.db.listEstimatedPayments(taxYear);
    const grants = await this.db.listRsuGrants();
    const vests = await this.db.listRsuVests();
    const householdSettings: HouseholdSettings =
      typeof this.db.getHouseholdSettings === 'function'
        ? await this.db.getHouseholdSettings()
        : structuredClone(DEFAULT_HOUSEHOLD_SETTINGS);

    return {
      docs: allDocs,
      items: allItems,
      accountsById,
      recon,
      taxCfg,
      priorYear,
      directPayments,
      grants,
      vests,
      householdSettings,
    };
  }

  async getYearSummary(
    taxYear: number,
    opts?: {
      scenarioPriceCents?: number | null;
      scheduleAi?: boolean;
      rsuFedRate?: DecimalValue;
      rsuCaRate?: DecimalValue;
      rsuNyRate?: DecimalValue;
      includeProjectedRsus?: boolean;
      asOfDate?: string | Date | null;
    },
  ): Promise<TaxSummaryResponse> {
    const scenarioPriceCents = opts?.scenarioPriceCents ?? null;
    const scheduleAi = opts?.scheduleAi ?? false;
    const rsuFedRate = opts?.rsuFedRate ?? new Decimal('0.22');
    const rsuCaRate = opts?.rsuCaRate ?? new Decimal('0.1023');
    const rsuNyRate = opts?.rsuNyRate ?? new Decimal('0.1170');
    const includeProjectedRsus = opts?.includeProjectedRsus ?? true;
    const asOfDateOpt = opts?.asOfDate ?? null;

    const ctx = await this.loadYearContext(taxYear);
    const {
      docs,
      items,
      accountsById,
      recon,
      taxCfg,
      priorYear,
      directPayments,
      grants,
      vests,
      householdSettings,
    } = ctx;

    const rsuProj = projectRsuYear(grants, vests, taxYear, {
      scenarioPriceCents,
      fedSuppRate: rsuFedRate,
      caSuppRate: rsuCaRate,
      nySuppRate: rsuNyRate,
    });

    const activeItems = items.filter(
      (i) => i.reconciliation_status === 'active' && i.confidence_status !== 'excluded',
    );
    const docsById = new Map<string, DocumentRecord>();
    for (const d of docs) {
      docsById.set(String(d.id), d);
    }

    const w2Owners = new Set<string>();
    for (const d of docs) {
      if (d.doc_category === 'w2' && d.doc_owner) {
        w2Owners.add(String(d.doc_owner));
      }
    }

    let userFedWages = 0;
    let spouseFedWages = 0;
    let userCaWages = 0;
    let spouseCaWages = 0;
    let nySourcedWages = 0;
    let userOasdiWages = 0;
    let spouseOasdiWages = 0;
    let userMedicareWages = 0;
    let spouseMedicareWages = 0;
    let userCasdiWages = 0;
    let spouseCasdiWages = 0;

    let ordinaryInterest = 0;
    let usTreasuryInterest = 0;
    let taxExemptInterest = 0;
    let ordinaryDividends = 0;
    let qualifiedDividends = 0;
    let stCapGain = 0;
    let ltCapGain = 0;
    let otherMiscIncome = 0;
    let foreignTaxCredit = 0;

    let hsaContrib = 0;
    let hsaEarnings = 0;
    let caCommuterAddback = 0;

    let fedWithheld = 0;
    let caWithheld = 0;
    let nyWithheld = 0;
    let oasdiWithheld = 0;
    let medicareWithheld = 0;
    let casdiWithheld = 0;
    let postPayslipRsuWhTotal = 0;
    const stateWagesMap: Record<string, number> = {};
    const stateWithheldMap: Record<string, number> = {};
    const detectedStatesSet = new Set<string>();

    for (const d of docs) {
      const dmeta = d.parse_metadata_json;
      if (dmeta && typeof dmeta === 'object') {
        const det = dmeta.detected_states;
        if (Array.isArray(det)) {
          for (const stRaw of det) {
            const stNorm = normalizeStateCode(stRaw);
            if (stNorm) detectedStatesSet.add(stNorm);
          }
        }
      }
    }

    for (const grant of grants) {
      if (Number(grant.ny_workdays || 0) > 0 || Number(grant.ny_allocation_pct || 0) > 0) {
        detectedStatesSet.add('NY');
      }
      const stAllocs = grant.state_allocations_json;
      if (stAllocs && typeof stAllocs === 'object') {
        for (const [rawSt, pct] of Object.entries(stAllocs)) {
          if (Number(pct || 0) > 0) {
            const stNorm = normalizeStateCode(rawSt);
            if (stNorm) detectedStatesSet.add(stNorm);
          }
        }
      }
    }

    const datedEvents: Record<string, unknown>[] = [];
    const ownersWithPeriodicWages = new Set<string>();

    // Pre-index period-scoped payslip payouts, NY wages, and CASDI presence for Schedule AI.
    // Group period items into logical checks so multiple distinct payouts in the same pay period
    // (e.g. regular check + off-cycle bonus/RSU check) are preserved, while identical re-uploaded
    // checks still deduplicate cleanly.
    const casdiDocs = new Set<string>();
    const payslipPeriodItemsByDoc = new Map<
      string,
      { doc: DocumentRecord; items: LineItemRecord[] }
    >();

    for (const item of items) {
      const reconSt = String(item.reconciliation_status || 'active');
      if (reconSt.startsWith('excluded')) continue;
      if (
        reconSt === 'superseded_by_newer_ytd' &&
        String(item.reconciliation_note || '').includes('Duplicate statement')
      ) {
        continue;
      }
      const dId = String(item.document_id ?? '');
      const dObj = docsById.get(dId);
      if (!dObj || dObj.doc_category !== 'payslip') continue;
      const catI = String(item.category || '');
      const amtI = Number(item.amount_cents || 0);
      const scopeI = String(item.amount_scope || 'period');

      if (catI === 'withholding_casdi' && amtI > 0) {
        casdiDocs.add(dId);
      }
      if (scopeI !== 'period') continue;

      const entry = payslipPeriodItemsByDoc.get(dId);
      if (entry) {
        entry.items.push(item);
      } else {
        payslipPeriodItemsByDoc.set(dId, { doc: dObj, items: [item] });
      }
    }

    const payslipPeriodBuckets = new Map<
      string,
      {
        docId: string;
        doc: DocumentRecord;
        pEnd: string;
        stmtDt: string;
        items: LineItemRecord[];
      }
    >();

    for (const [dId, { doc: dObj, items: docPeriodItems }] of payslipPeriodItemsByDoc.entries()) {
      const stmtByPeriod = new Map<string, Set<string>>();
      const stmtByPeriodPage = new Map<string, string>();
      for (const it of docPeriodItems) {
        const pEnd = toDateIso(it.pay_period_end) ?? '';
        const sDate = toDateIso(it.statement_date);
        if (sDate !== null) {
          let set = stmtByPeriod.get(pEnd);
          if (!set) {
            set = new Set<string>();
            stmtByPeriod.set(pEnd, set);
          }
          set.add(sDate);
          const ppKey = `${pEnd}\0${Number(it.page_number || 1)}`;
          if (!stmtByPeriodPage.has(ppKey) || sDate > stmtByPeriodPage.get(ppKey)!) {
            stmtByPeriodPage.set(ppKey, sDate);
          }
        }
      }

      for (const it of docPeriodItems) {
        const pEnd = toDateIso(it.pay_period_end) ?? '';
        let stmtDt = toDateIso(it.statement_date) ?? '';
        if (!stmtDt) {
          const ppKey = `${pEnd}\0${Number(it.page_number || 1)}`;
          const pageStmt = stmtByPeriodPage.get(ppKey);
          if (pageStmt) {
            stmtDt = pageStmt;
          } else {
            const periodStmts = stmtByPeriod.get(pEnd);
            if (periodStmts && periodStmts.size === 1) {
              stmtDt = Array.from(periodStmts)[0]!;
            }
          }
        }
        const bKey = `${dId}\0${pEnd}\0${stmtDt}`;
        const existing = payslipPeriodBuckets.get(bKey);
        if (existing) {
          existing.items.push(it);
        } else {
          payslipPeriodBuckets.set(bKey, { docId: dId, doc: dObj, pEnd, stmtDt, items: [it] });
        }
      }
    }

    const periodicWageByKey = new Map<
      string,
      {
        event_date: string;
        category: string;
        amount_cents: number;
        owner: string;
        doc_id: string;
        ny_sourced_cents: number;
      }
    >();

    const registerPeriodicCheck = (
      docId: string,
      dObj: DocumentRecord,
      pEnd: string,
      stmtDt: string,
      checkItems: LineItemRecord[],
    ) => {
      let fedWagesCents = 0;
      let hasFedWages = false;
      let nyWagesCents = 0;
      let ownI = String(dObj.doc_owner || 'user');
      let bestStmtDt = stmtDt;
      let bestPEnd = pEnd;

      const sigParts: string[] = [];
      for (const it of checkItems) {
        const catI = String(it.category || '');
        const amtI = Number(it.amount_cents || 0);
        const normLbl = String(it.label ?? '')
          .trim()
          .toLowerCase()
          .replace(/\s+/g, ' ');
        sigParts.push(`${catI}\0${normLbl}\0${amtI}`);
        if (catI === 'taxable_wages_ny') {
          nyWagesCents += amtI;
        } else if (catI === 'taxable_wages_fed') {
          hasFedWages = true;
          fedWagesCents += amtI;
          ownI = String(it.owner || ownI);
          const itStmt = toDateIso(it.statement_date);
          const itEnd = toDateIso(it.pay_period_end);
          if (itStmt && (!bestStmtDt || itStmt > bestStmtDt)) bestStmtDt = itStmt;
          if (itEnd && (!bestPEnd || itEnd > bestPEnd)) bestPEnd = itEnd;
        }
      }

      if (!hasFedWages) return;
      const eventDate = bestStmtDt || bestPEnd;
      if (!eventDate) return;

      sigParts.sort((a, b) => (a > b ? 1 : a < b ? -1 : 0));
      const payoutSig = sigParts.join('\n');
      const instI = String(dObj.institution || '');
      const dedupKey = `${ownI}\0${instI}\0${bestPEnd}\0${bestStmtDt}\0${payoutSig}`;
      periodicWageByKey.set(dedupKey, {
        event_date: eventDate,
        category: 'wages',
        amount_cents: fedWagesCents,
        owner: ownI,
        doc_id: docId,
        ny_sourced_cents: nyWagesCents,
      });
    };

    for (const bucket of payslipPeriodBuckets.values()) {
      const fedWagePages = new Set<number>();
      for (const it of bucket.items) {
        if (it.category === 'taxable_wages_fed') {
          fedWagePages.add(Number(it.page_number || 1));
        }
      }
      if (fedWagePages.size > 1) {
        const byPage = new Map<number, LineItemRecord[]>();
        for (const it of bucket.items) {
          const pNum = Number(it.page_number || 1);
          const list = byPage.get(pNum);
          if (list) list.push(it);
          else byPage.set(pNum, [it]);
        }
        for (const pageItems of byPage.values()) {
          registerPeriodicCheck(bucket.docId, bucket.doc, bucket.pEnd, bucket.stmtDt, pageItems);
        }
      } else {
        registerPeriodicCheck(bucket.docId, bucket.doc, bucket.pEnd, bucket.stmtDt, bucket.items);
      }
    }

    for (const pEv of periodicWageByKey.values()) {
      ownersWithPeriodicWages.add(pEv.owner);
      datedEvents.push({
        event_date: pEv.event_date,
        category: 'wages',
        amount_cents: pEv.amount_cents,
        owner: pEv.owner,
        taxable_fica: true,
        taxable_casdi: pEv.owner === 'user' || casdiDocs.has(pEv.doc_id),
        ny_sourced_cents: pEv.ny_sourced_cents,
      });
    }

    const spouseDocMeta = new Map<
      string,
      { fed_wages: number; has_casdi: boolean; parking: number }
    >();
    const getSpouseMeta = (docId: string) => {
      let entry = spouseDocMeta.get(docId);
      if (!entry) {
        entry = { fed_wages: 0, has_casdi: false, parking: 0 };
        spouseDocMeta.set(docId, entry);
      }
      return entry;
    };

    for (const item of activeItems) {
      const cat = String(item.category || '');
      const owner = String(item.owner || 'joint');
      const amt = Number(item.amount_cents || 0);
      const docId = String(item.document_id ?? '');
      const doc = docsById.get(docId);
      const acct = accountsById.get(item.account_id ?? doc?.account_id ?? -1);
      const wrapper = String(acct?.tax_wrapper || 'taxable');
      const assumptions = acct?.assumptions_json ?? {};
      const stmtDt = toDateIso(item.statement_date) ?? toDateIso(item.pay_period_end);

      // HSA account wrapper non-conformity
      if (wrapper === 'hsa') {
        if (
          cat === 'interest_income' ||
          cat === 'interest_taxable' ||
          cat === 'dividend_ordinary' ||
          cat === 'cap_gain_short_term' ||
          cat === 'cap_gain_long_term' ||
          cat === 'hsa_earnings'
        ) {
          hsaEarnings += amt;
          if (stmtDt) {
            datedEvents.push({
              event_date: stmtDt,
              category: 'hsa_earnings',
              amount_cents: amt,
              owner,
            });
          }
        } else if (cat === 'pretax_hsa' || cat === 'w2_box12_w') {
          hsaContrib += amt;
          if (stmtDt) {
            datedEvents.push({
              event_date: stmtDt,
              category: 'hsa_addback',
              amount_cents: amt,
              owner,
            });
          }
        }
        continue;
      }

      if (cat === 'w2_box1_wages' || cat === 'taxable_wages_fed') {
        if (owner === 'spouse') {
          spouseFedWages += amt;
          getSpouseMeta(docId).fed_wages += amt;
        } else {
          userFedWages += amt;
        }
        if (stmtDt && !ownersWithPeriodicWages.has(owner)) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'wages',
            amount_cents: amt,
            owner,
            taxable_fica: true,
            taxable_casdi: owner === 'user',
          });
        }
      } else if (cat === 'w2_box16_ca_wages' || cat === 'taxable_wages_ca') {
        detectedStatesSet.add('CA');
        if (owner === 'spouse') {
          spouseCaWages += amt;
        } else {
          userCaWages += amt;
        }
      } else if (cat === 'w2_box16_ny_wages' || cat === 'taxable_wages_ny') {
        detectedStatesSet.add('NY');
        nySourcedWages += amt;
      } else if (cat === 'w2_box16_state_wages' || cat === 'taxable_wages_state') {
        const stNorm = normalizeStateCode(item.state_code) ?? normalizeStateCode(item.jurisdiction);
        if (stNorm) {
          detectedStatesSet.add(stNorm);
          stateWagesMap[stNorm] = (stateWagesMap[stNorm] ?? 0) + amt;
        }
      } else if (
        cat === 'w2_box3_oasdi_wages' ||
        cat === 'w2_box3_ss_wages' ||
        cat === 'taxable_wages_oasdi'
      ) {
        if (owner === 'spouse') {
          spouseOasdiWages += amt;
        } else {
          userOasdiWages += amt;
        }
      } else if (cat === 'w2_box5_medicare_wages' || cat === 'taxable_wages_medicare') {
        if (owner === 'spouse') {
          spouseMedicareWages += amt;
        } else {
          userMedicareWages += amt;
        }
      } else if (cat === 'rsu_income' && doc?.doc_category === 'rsu_statement') {
        if (owner === 'spouse') {
          spouseFedWages += amt;
          spouseCaWages += amt;
          spouseMedicareWages += amt;
          spouseOasdiWages += amt;
          spouseCasdiWages += amt;
        } else {
          userFedWages += amt;
          userCaWages += amt;
          userMedicareWages += amt;
          userOasdiWages += amt;
          userCasdiWages += amt;
        }
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'wages',
            amount_cents: amt,
            owner,
            taxable_fica: true,
            taxable_casdi: true,
          });
        }
      } else if (cat === 'pretax_hsa' || cat === 'w2_box12_w') {
        hsaContrib += amt;
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'hsa_addback',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'pretax_commuter') {
        caCommuterAddback += amt;
        if (owner === 'spouse') {
          getSpouseMeta(docId).parking += amt;
        }
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'ca_commuter_addback',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'interest_income' || cat === 'interest_taxable') {
        if (doc?.doc_category === 'bank_statement' || doc?.doc_category === 'brokerage_statement') {
          const ustPct = assumptions.us_treasury_interest_pct ?? 0;
          const ustPart = pctInt(amt, ustPct);
          const ordPart = amt - ustPart;
          usTreasuryInterest += ustPart;
          ordinaryInterest += ordPart;
          if (stmtDt) {
            if (ustPart) {
              datedEvents.push({
                event_date: stmtDt,
                category: 'us_treasury_interest',
                amount_cents: ustPart,
                owner,
              });
            }
            if (ordPart) {
              datedEvents.push({
                event_date: stmtDt,
                category: 'ordinary_interest',
                amount_cents: ordPart,
                owner,
              });
            }
          }
        } else {
          ordinaryInterest += amt;
          if (stmtDt) {
            datedEvents.push({
              event_date: stmtDt,
              category: 'ordinary_interest',
              amount_cents: amt,
              owner,
            });
          }
        }
      } else if (cat === 'interest_us_treasury') {
        usTreasuryInterest += amt;
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'us_treasury_interest',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'interest_tax_exempt' || cat === 'exempt_interest_dividend') {
        taxExemptInterest += amt;
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'tax_exempt_interest',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'dividend_ordinary') {
        ordinaryDividends += amt;
        if (doc?.doc_category === 'bank_statement' || doc?.doc_category === 'brokerage_statement') {
          const qPct = assumptions.qualified_div_pct ?? 0;
          qualifiedDividends += pctInt(amt, qPct);
        }
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'ordinary_dividends',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'dividend_qualified') {
        qualifiedDividends += amt;
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'qualified_dividends',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'cap_gain_distrib' || cat === 'cap_gain_dist') {
        ltCapGain += amt;
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'long_term_cap_gain',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'cap_gain_short_term') {
        stCapGain += amt;
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'short_term_cap_gain',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'cap_gain_long_term') {
        ltCapGain += amt;
        if (stmtDt) {
          datedEvents.push({
            event_date: stmtDt,
            category: 'long_term_cap_gain',
            amount_cents: amt,
            owner,
          });
        }
      } else if (cat === 'other_income_misc') {
        otherMiscIncome += amt;
      } else if (cat === 'foreign_tax_paid') {
        foreignTaxCredit += amt;
      } else if (cat === 'withholding_fed' || cat === 'withholding_fed_extra') {
        fedWithheld += amt;
      } else if (cat === 'withholding_ca') {
        detectedStatesSet.add('CA');
        caWithheld += amt;
      } else if (cat === 'withholding_ny') {
        detectedStatesSet.add('NY');
        nyWithheld += amt;
      } else if (cat === 'withholding_state') {
        const stNorm = normalizeStateCode(item.state_code) ?? normalizeStateCode(item.jurisdiction);
        if (stNorm) {
          detectedStatesSet.add(stNorm);
          stateWithheldMap[stNorm] = (stateWithheldMap[stNorm] ?? 0) + amt;
        }
      } else if (cat === 'withholding_oasdi') {
        oasdiWithheld += amt;
      } else if (cat === 'withholding_medicare') {
        medicareWithheld += amt;
      } else if (cat === 'withholding_casdi') {
        detectedStatesSet.add('CA');
        casdiWithheld += amt;
        if (owner === 'spouse' && amt > 0) {
          getSpouseMeta(docId).has_casdi = true;
        }
      } else if (cat === 'rsu_withholding_total') {
        postPayslipRsuWhTotal += amt;
      }
    }

    // Spouse CEC payslips without explicit CA/OASDI/Medicare wage lines
    if (!w2Owners.has('spouse') && spouseCaWages === 0 && spouseFedWages > 0) {
      spouseCaWages = spouseFedWages;
    }
    if (!w2Owners.has('spouse') && spouseOasdiWages === 0 && spouseFedWages > 0) {
      const calpersRet = activeItems
        .filter((i) => i.owner === 'spouse' && i.category === 'pretax_401k')
        .reduce((acc, i) => acc + Number(i.amount_cents || 0), 0);
      spouseOasdiWages = spouseFedWages + calpersRet;
      spouseMedicareWages = spouseFedWages + calpersRet;
      for (const [docId, smeta] of spouseDocMeta.entries()) {
        if (smeta.has_casdi) {
          const docRet = activeItems
            .filter((i) => String(i.document_id) === docId && i.category === 'pretax_401k')
            .reduce((acc, i) => acc + Number(i.amount_cents || 0), 0);
          spouseCasdiWages += smeta.fed_wages + docRet;
        }
      }
    }

    // Primary earner CA wages without explicit CASDI wages -> mirror Medicare wages
    if (userCasdiWages === 0 && userMedicareWages > 0) {
      userCasdiWages = userMedicareWages;
    }

    const stateResolution = resolveActiveStates({
      detectedStates: detectedStatesSet,
      stateSettings: householdSettings.state_settings,
    });
    const activeStates = stateResolution.active_states;
    const effResident = stateResolution.effective_resident_state;

    // Allocate post-payslip Shareworks RSU sell-to-cover withholding across Fed and active state(s)
    if (postPayslipRsuWhTotal > 0) {
      const nyIsActive = activeStates.includes('NY');
      const caIsActive = activeStates.includes('CA');
      let effNyRate = ZERO;
      let effCaRate = ZERO;
      if (nyIsActive && caIsActive) {
        const nyFrac = new Decimal(rsuProj.ny_sourced_cents).div(
          new Decimal(Math.max(1, rsuProj.total_gross_cents)),
        );
        effNyRate = rsuNyRate.times(nyFrac);
        effCaRate = rsuCaRate.times(ONE.minus(nyFrac));
      } else if (caIsActive) {
        effCaRate = rsuCaRate;
      } else if (nyIsActive) {
        effNyRate = rsuNyRate;
      }

      const denom = rsuFedRate.plus(effCaRate).plus(effNyRate).plus(new Decimal('0.0145'));
      if (denom.gt(ZERO)) {
        const fedPart = roundCents(new Decimal(postPayslipRsuWhTotal).times(rsuFedRate).div(denom));
        const caPart = roundCents(new Decimal(postPayslipRsuWhTotal).times(effCaRate).div(denom));
        const nyPart = roundCents(new Decimal(postPayslipRsuWhTotal).times(effNyRate).div(denom));
        const medPart = postPayslipRsuWhTotal - fedPart - caPart - nyPart;
        fedWithheld += fedPart;
        caWithheld += caPart;
        nyWithheld += nyPart;
        medicareWithheld += Math.max(0, medPart);
      }
    }

    // Include upcoming projected RSU vests if enabled
    if (includeProjectedRsus && rsuProj.projected_gross_cents > 0) {
      for (const ev of rsuProj.vest_events) {
        if (ev.status === 'vested') continue;
        const vGross = Number(ev.gross_cents || 0);
        if (vGross <= 0) continue;
        if (ev.owner === 'spouse') {
          spouseFedWages += vGross;
          spouseCaWages += vGross;
          spouseOasdiWages += vGross;
          spouseMedicareWages += vGross;
          spouseCasdiWages += vGross;
        } else {
          userFedWages += vGross;
          userCaWages += vGross;
          userOasdiWages += vGross;
          userMedicareWages += vGross;
          userCasdiWages += vGross;
        }
        const vDt = toDateIso(ev.vest_date);
        if (vDt) {
          datedEvents.push({
            event_date: vDt,
            category: 'wages',
            amount_cents: vGross,
            owner: ev.owner || 'user',
            taxable_fica: true,
            taxable_casdi: activeStates.includes('CA'),
            ny_sourced_cents: activeStates.includes('NY') ? Number(ev.ny_sourced_cents || 0) : 0,
          });
        }
      }
      fedWithheld += rsuProj.projected_fed_wh_cents;
      if (activeStates.includes('CA')) {
        caWithheld += rsuProj.projected_ca_wh_cents;
      }
      if (activeStates.includes('NY')) {
        nyWithheld += rsuProj.projected_ny_wh_cents;
      }
    }

    const rsuNySourced = includeProjectedRsus
      ? rsuProj.ny_sourced_cents
      : rsuProj.vest_events
          .filter((ev) => ev.status === 'vested')
          .reduce((acc, ev) => acc + Number(ev.ny_sourced_cents || 0), 0);
    nySourcedWages = activeStates.includes('NY') ? Math.max(nySourcedWages, rsuNySourced) : 0;

    if (!('CA' in stateWagesMap)) stateWagesMap.CA = userCaWages + spouseCaWages;
    if (!('CA' in stateWithheldMap)) stateWithheldMap.CA = caWithheld;
    if (!('NY' in stateWagesMap)) stateWagesMap.NY = nySourcedWages;
    if (!('NY' in stateWithheldMap)) stateWithheldMap.NY = nyWithheld;

    const fedCf = priorYear ? Number(priorYear.fed_cap_loss_carryforward_cents || 0) : 0;
    const caCf = priorYear ? Number(priorYear.ca_cap_loss_carryforward_cents || 0) : 0;
    const qualifiedCapped = Math.min(qualifiedDividends, ordinaryDividends);

    const baseTaxInput: TaxInput = {
      tax_year: taxYear,
      user_fed_wages_cents: userFedWages,
      spouse_fed_wages_cents: spouseFedWages,
      user_ca_wages_cents: userCaWages,
      spouse_ca_wages_cents: spouseCaWages,
      ny_sourced_wages_cents: nySourcedWages,
      user_oasdi_wages_cents: userOasdiWages,
      spouse_oasdi_wages_cents: spouseOasdiWages,
      user_medicare_wages_cents: userMedicareWages,
      spouse_medicare_wages_cents: spouseMedicareWages,
      user_casdi_wages_cents: userCasdiWages,
      spouse_casdi_wages_cents: spouseCasdiWages,
      ordinary_interest_cents: ordinaryInterest,
      us_treasury_interest_cents: usTreasuryInterest,
      tax_exempt_interest_cents: taxExemptInterest,
      ordinary_dividends_cents: ordinaryDividends,
      qualified_dividends_cents: qualifiedCapped,
      short_term_cap_gain_cents: stCapGain,
      long_term_cap_gain_cents: ltCapGain,
      manual_fed_adjustment_cents: otherMiscIncome,
      manual_ca_adjustment_cents: otherMiscIncome,
      fed_cap_loss_carryforward_cents: fedCf,
      ca_cap_loss_carryforward_cents: caCf,
      hsa_fed_exempt_contrib_cents: hsaContrib,
      hsa_earnings_cents: hsaEarnings,
      ca_commuter_addback_cents: caCommuterAddback,
      foreign_tax_credit_cents: foreignTaxCredit,
      fed_withheld_cents: fedWithheld,
      ca_withheld_cents: caWithheld,
      ny_withheld_cents: nyWithheld,
      oasdi_withheld_cents: oasdiWithheld,
      medicare_withheld_cents: medicareWithheld,
      casdi_withheld_cents: casdiWithheld,
      active_states: activeStates,
      resident_state: effResident,
      custom_state_configs: householdSettings.state_settings.custom_state_configs,
      state_wages_cents: stateWagesMap,
      state_withheld_cents: stateWithheldMap,
    };

    const annual = computeAnnualTaxes(baseTaxInput, taxCfg);

    const effectiveAsOf = asOfDateOpt ?? new Date().toISOString().slice(0, 10);
    const quarterly = computeQuarterlyPlan(annual, priorYear, directPayments, taxCfg, {
      asOfDate: effectiveAsOf,
      scheduleAi,
      datedEvents,
    });

    const { breakdown: earnerBreakdown, projectedAnnual } = computeEarnerBreakdownWithAnnual({
      taxYear,
      asOfDate: effectiveAsOf,
      docs,
      items,
      accountsById,
      rsuProjection: rsuProj,
      directPayments,
      householdSettings,
      taxConfig: taxCfg,
      activeStates,
      residentState: annual.resident_state ?? effResident,
      includeProjectedRsus,
      rsuFedRate,
      rsuCaRate,
      rsuNyRate,
      priorYear,
      baseTaxInput,
      annualResult: annual,
      projectRemainingPaychecks: true,
    });

    const hasRemainingPaychecks = earnerBreakdown.both.remaining_paychecks > 0;
    const currentEarnerBreakdown = hasRemainingPaychecks
      ? computeEarnerBreakdown({
          taxYear,
          asOfDate: effectiveAsOf,
          docs,
          items,
          accountsById,
          rsuProjection: rsuProj,
          directPayments,
          householdSettings,
          taxConfig: taxCfg,
          activeStates,
          residentState: annual.resident_state ?? effResident,
          includeProjectedRsus,
          rsuFedRate,
          rsuCaRate,
          rsuNyRate,
          priorYear,
          baseTaxInput,
          annualResult: annual,
          projectRemainingPaychecks: false,
        })
      : earnerBreakdown;

    const projectedQuarterly =
      hasRemainingPaychecks || scheduleAi
        ? computeQuarterlyPlan(projectedAnnual, priorYear, directPayments, taxCfg, {
            asOfDate: effectiveAsOf,
            scheduleAi: false,
          })
        : quarterly;

    const warnings: DomainWarning[] = [...recon.warnings];
    if (activeStates.includes('CA') && (hsaContrib > 0 || hsaEarnings > 0)) {
      warnings.push({
        code: 'ca_hsa_nonconformity',
        severity: 'info',
        title: 'California HSA Non-Conformity Add-Back Applied',
        message:
          `Added back $${formatDollars(hsaContrib + hsaEarnings)} in HSA contributions/earnings ` +
          'to California AGI (HSA deductions and earnings are tax-exempt Federal, taxable CA).',
      });
    }
    if (quarterly.ca_high_income_rule_applied) {
      warnings.push({
        code: 'ca_1m_safe_harbor_rule',
        severity: 'warning',
        title: 'California $1,000,000 AGI Safe Harbor Rule Active',
        message:
          'California AGI is >= $1,000,000 (MFJ), so FTB eliminates the 110% prior-year Safe Harbor. ' +
          'California Safe Harbor is 90% of current-year projected CA tax.',
      });
    }

    return {
      tax_year: taxYear,
      annual,
      projected_annual: projectedAnnual,
      quarterly,
      projected_quarterly: projectedQuarterly,
      rsu_projection: rsuProj,
      earner_breakdown: earnerBreakdown,
      current_earner_breakdown: currentEarnerBreakdown,
      reconciliation_warnings: warnings,
      metrics: recon.metrics,
      state_summary: stateResolution,
      household_settings: householdSettings,
      inputs_summary: {
        user_fed_wages_cents: userFedWages,
        spouse_fed_wages_cents: spouseFedWages,
        user_ca_wages_cents: userCaWages,
        spouse_ca_wages_cents: spouseCaWages,
        ny_sourced_wages_cents: nySourcedWages,
        ordinary_interest_cents: ordinaryInterest,
        us_treasury_interest_cents: usTreasuryInterest,
        ordinary_dividends_cents: ordinaryDividends,
        qualified_dividends_cents: qualifiedCapped,
        short_term_cap_gain_cents: stCapGain,
        long_term_cap_gain_cents: ltCapGain,
        hsa_addback_cents: hsaContrib + hsaEarnings,
        ca_commuter_addback_cents: caCommuterAddback,
        foreign_tax_credit_cents: foreignTaxCredit,
        fed_withheld_cents: fedWithheld,
        ca_withheld_cents: caWithheld,
        ny_withheld_cents: nyWithheld,
      },
      prior_year_return: priorYear,
      estimated_payments: directPayments,
      tax_config: taxCfg,
    };
  }

  async getWaterfall(taxYear: number): Promise<TaxWaterfallResponse> {
    const ctx = await this.loadYearContext(taxYear);
    const { items, docs, recon } = ctx;
    const docsById = new Map<string, DocumentRecord>();
    for (const d of docs) {
      docsById.set(String(d.id), d);
    }

    const stageOrder: [string, string][] = [
      ['gross', '1. Gross Compensation & Earnings'],
      ['employer_benefit', '2. Non-Taxable Employer Contributions'],
      ['pretax_deduction', '3. Pre-Tax Payroll Deductions (Fed vs. CA Rules)'],
      ['taxable_wages', '4. Taxable Wages by Jurisdiction'],
      ['equity_and_investments', '5. Equity (RSU) & Investment Income'],
      ['withholding_and_credits', '6. Taxes Already Withheld & Credits'],
      ['excluded_accounts', '7. Excluded / Tax-Advantaged Accounts'],
    ];

    const stageFor = (item: LineItemRecord): string => {
      if (item.reconciliation_status === 'excluded_wrapper') {
        return 'excluded_accounts';
      }
      const cat = String(item.category || '');
      if (cat === 'wage_regular' || cat === 'wage_imputed') {
        return 'gross';
      }
      if (cat === 'employer_benefit_nontaxable') {
        return 'employer_benefit';
      }
      if (cat.startsWith('pretax_')) {
        return 'pretax_deduction';
      }
      if (
        cat.startsWith('taxable_wages_') ||
        cat.startsWith('w2_box1') ||
        cat.startsWith('w2_box3') ||
        cat.startsWith('w2_box5')
      ) {
        return 'taxable_wages';
      }
      if (
        cat.startsWith('withholding_') ||
        cat === 'rsu_withholding_total' ||
        cat === 'foreign_tax_paid'
      ) {
        return 'withholding_and_credits';
      }
      if (
        cat === 'rsu_income' ||
        cat === 'interest_income' ||
        cat === 'interest_taxable' ||
        cat === 'interest_us_treasury' ||
        cat === 'interest_tax_exempt' ||
        cat === 'dividend_ordinary' ||
        cat === 'dividend_qualified' ||
        cat === 'cap_gain_distrib' ||
        cat === 'cap_gain_dist' ||
        cat === 'cap_gain_short_term' ||
        cat === 'cap_gain_long_term' ||
        cat === 'other_income_misc'
      ) {
        return 'equity_and_investments';
      }
      return 'excluded_accounts';
    };

    const grouped = new Map<string, WaterfallLineItem[]>();
    for (const [key] of stageOrder) {
      grouped.set(key, []);
    }

    for (const item of items) {
      const doc = docsById.get(String(item.document_id ?? ''));
      const stage = stageFor(item);
      grouped.get(stage)!.push({
        id: item.id,
        document_id: item.document_id,
        document_filename: doc?.original_filename ?? '',
        page_number: item.page_number,
        category: item.category,
        label: item.label,
        amount_cents: Number(item.amount_cents || 0),
        owner: item.owner,
        amount_scope: item.amount_scope,
        taxable_fed: Boolean(item.taxable_fed),
        taxable_ca: Boolean(item.taxable_ca),
        taxable_ny: Boolean(item.taxable_ny),
        taxable_fica: Boolean(item.taxable_fica),
        parser_tier: item.parser_tier,
        confidence_status: item.confidence_status,
        reconciliation_status: item.reconciliation_status,
        reconciliation_note: item.reconciliation_note,
        explanation: item.explanation,
      });
    }

    const stages: WaterfallStage[] = stageOrder.map(([key, title]) => {
      const rows = grouped.get(key)!;
      const activeTotal = rows
        .filter((r) => r.reconciliation_status === 'active' && r.amount_scope !== 'informational')
        .reduce((acc, r) => acc + r.amount_cents, 0);
      return {
        stage_key: key,
        title,
        active_total_cents: activeTotal,
        items: rows,
      };
    });

    return {
      tax_year: taxYear,
      stages,
      reconciliation_warnings: recon.warnings,
    };
  }

  async getLineItemProvenance(
    itemId: number,
    opts?: { masked?: boolean },
  ): Promise<LineItemProvenanceResponse | null> {
    const masked = opts?.masked ?? true;
    const item = await this.db.getLineItem(itemId);
    if (item === null) {
      return null;
    }
    const doc = await this.db.getDocument(String(item.document_id));
    const acct = item.account_id ? await this.db.getAccount(Number(item.account_id)) : null;
    const audit = await this.db.listLineItemAudit(itemId);
    const rawLine = String(item.raw_line ?? '');
    const safeRaw = masked ? maskPii(rawLine) : rawLine;
    return {
      line_item: { ...item, raw_line: safeRaw },
      document: doc,
      account: acct,
      audit_trail: audit,
      masked,
    };
  }

  async runWithholdingPlan(payload: Record<string, unknown>): Promise<WithholdingPlanResponse> {
    const targetYear = Number(payload.target_year || 2027);
    const sourceYear = Number(payload.source_year || targetYear - 1);
    const docs = await this.db.listDocuments({ taxYear: sourceYear, includeArchived: false });
    const items = await this.db.listLineItems({ taxYear: sourceYear, activeDocsOnly: true });
    const baselines = extractEmpiricalBaselines(docs, items);

    const cfgRow = await this.db.getTaxConfig(targetYear);
    const taxCfg: TaxConfig =
      cfgRow && cfgRow.config_json && typeof cfgRow.config_json === 'object'
        ? structuredClone(cfgRow.config_json)
        : getDefaultTaxConfig(targetYear);

    const priorYear = await this.db.getPriorYearReturn(targetYear - 1);
    const grants = await this.db.listRsuGrants();
    const vests = await this.db.listRsuVests();

    const scenarioPrice = payload.scenario_price_cents;
    const fedSupp = parseDecimal(payload.rsu_fed_supp_rate ?? '0.22', 'rsu_fed_supp_rate');
    const caSupp = parseDecimal(payload.rsu_ca_supp_rate ?? '0.1023', 'rsu_ca_supp_rate');
    const nySupp = parseDecimal(payload.rsu_ny_supp_rate ?? '0.1170', 'rsu_ny_supp_rate');

    const rsuProj = projectRsuYear(grants, vests, targetYear, {
      scenarioPriceCents:
        scenarioPrice !== null && scenarioPrice !== undefined ? Number(scenarioPrice) : null,
      fedSuppRate: fedSupp,
      caSuppRate: caSupp,
      nySuppRate: nySupp,
    });

    const detectedStatesSet = new Set<string>();
    for (const d of docs) {
      const dmeta = d.parse_metadata_json;
      if (dmeta && typeof dmeta === 'object') {
        const det = dmeta.detected_states;
        if (Array.isArray(det)) {
          for (const stRaw of det) {
            const stNorm = normalizeStateCode(stRaw);
            if (stNorm) detectedStatesSet.add(stNorm);
          }
        }
      }
    }
    for (const item of items) {
      if (
        item.confidence_status === 'excluded' ||
        String(item.reconciliation_status || '').startsWith('excluded')
      ) {
        continue;
      }
      const cat = String(item.category || '');
      if (item.state_code) {
        const stNorm = normalizeStateCode(item.state_code);
        if (stNorm) detectedStatesSet.add(stNorm);
      } else if (STATE_ITEM_CATEGORIES.has(cat)) {
        const stNorm = normalizeStateCode(item.jurisdiction);
        if (stNorm) detectedStatesSet.add(stNorm);
      }
    }
    for (const g of grants) {
      if (Number(g.ny_workdays || 0) > 0 || Number(g.ny_allocation_pct || 0) > 0) {
        detectedStatesSet.add('NY');
      }
      const stAllocs = g.state_allocations_json;
      if (stAllocs && typeof stAllocs === 'object') {
        for (const [rawSt, pct] of Object.entries(stAllocs)) {
          if (Number(pct || 0) > 0) {
            const stNorm = normalizeStateCode(rawSt);
            if (stNorm) detectedStatesSet.add(stNorm);
          }
        }
      }
    }

    const householdSettings: HouseholdSettings =
      typeof this.db.getHouseholdSettings === 'function'
        ? await this.db.getHouseholdSettings()
        : structuredClone(DEFAULT_HOUSEHOLD_SETTINGS);

    const stateResolution = resolveActiveStates({
      detectedStates: detectedStatesSet,
      stateSettings: householdSettings.state_settings,
    });

    const plan = planNextYearWithholding(
      baselines,
      rsuProj,
      {
        ...payload,
        target_year: targetYear,
        active_states: stateResolution.active_states,
        resident_state: stateResolution.effective_resident_state,
        custom_state_configs: householdSettings.state_settings.custom_state_configs,
      },
      taxCfg,
      priorYear,
    );

    return {
      ...plan,
      baselines,
      rsu_projection: rsuProj,
      state_summary: stateResolution,
      household_settings: householdSettings,
    };
  }
}
