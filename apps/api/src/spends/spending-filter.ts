import type {
  AccountRecord,
  OwnerRole,
  SourcePriority,
  WealthDataSource,
  WealthOwnerScope,
  WealthTransactionRecord,
} from '@w2fu/shared';
import type { DatabasePort } from '../types/db.js';
import { Decimal, roundCents } from '../decimal.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;
export const EXPENSE_PAIR_WINDOW_DAYS = 5;

export const NON_SPENDING_TRANSFER_OR_CC_PMT_RE =
  /\b(transfer|xfer|zelle|venmo|ach transfer|wire transfer|internal transfer|external transfer|online transfer|credit card payment|credit crd|crcardpmt|card pmt|card payment|card services|autopay|online payment|mobile pmt|epayment|e-payment|epay|payment thank you|thank you - payment|applecard gsbank|payment to .*card|chase credit|amex epayment|american express.*(pmt|pay)|citi card|citicard|capital one.*(pmt|pay|mobile)|discover.*(pmt|pay)|barclaycard|barclays.*(pmt|pay)|bilt\s+card.*(pmt|pay)|moneyline|moneylink|fid bkg|fidelity.*(brokerage|invest|401k|ira)|vanguard|charles schwab|schwab brokerage|robinhood|wealthfront|betterment|sofi invest|etrade|e\*trade|morgan stanley|shareworks|treasurydirect|treasury direct|coinbase|interactive brokers|ibkr|ally bank|marcus by goldman|ira contrib|roth ira|529 plan|hsa contrib)\b/i;

export const CREDIT_CARD_PAYMENT_CREDIT_RE =
  /\b(payment|pmt|autopay|auto\s*pay|pay\s*by\s*phone|bill\s*pay|epay|e-pay|ach|transfer|xfer)\b/i;

export const PAYROLL_RE = /\b(payroll|direct deposit|salary|paycheck)\b/i;

export const NON_SPENDING_TRADE_RE =
  /\b(you bought|you sold|purchase into core|redemption from core|reinvestment|div reinvest|drip|stock purchase|etf purchase|mutual fund|shares of|sell to cover|rsu vest)\b/i;

export const NON_SPENDING_TAX_RE =
  /\b(irs|usataxpymt|eftps|tax payment|franchise tax|ftb|nys tax|state tax|estimated tax|us treasury)\b/i;

export function toIsoDate(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.length >= 10) {
    const head = value.slice(0, 10);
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

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const utcMs = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(utcMs + deltaDays * MS_PER_DAY).toISOString().slice(0, 10);
}

export function diffDaysIso(laterIso: string, earlierIso: string): number {
  const a = Date.parse(`${laterIso}T00:00:00Z`);
  const b = Date.parse(`${earlierIso}T00:00:00Z`);
  return Math.round((a - b) / MS_PER_DAY);
}

function normalizeCurrency(raw: string | null | undefined): string {
  return (raw ?? 'USD').trim().toUpperCase() || 'USD';
}

export function getOwnershipMultiplier(
  accountOwner: OwnerRole,
  scope: WealthOwnerScope,
  includeHalfJoint: boolean,
): number {
  if (scope === 'overall') return 1;
  if (scope === 'joint') return accountOwner === 'joint' ? 1 : 0;
  if (accountOwner === scope) return 1;
  if (accountOwner === 'joint' && includeHalfJoint) return 0.5;
  return 0;
}

export function applyOwnershipWeight(cents: number, weight: number): number {
  if (weight === 1) return cents;
  if (weight === 0) return 0;
  return roundCents(new Decimal(cents).times(weight));
}

function priorityOrder(priority: SourcePriority | undefined): WealthDataSource[] {
  if (priority === 'manual_only') return ['manual'];
  if (priority === 'simplefin_first') return ['simplefin', 'snaptrade', 'manual'];
  return ['snaptrade', 'simplefin', 'manual'];
}

export function isSpendingAccount(
  acct: AccountRecord | undefined,
  allowLinkedAddon = false,
): boolean {
  if (
    !acct ||
    (acct.include_in_net_worth === false &&
      !(allowLinkedAddon && acct.parent_account_id != null && isSpendingCreditCardAccount(acct)))
  )
    return false;
  if (normalizeCurrency(acct.currency) !== 'USD') return false;
  if (
    acct.account_subtype === 'brokerage' ||
    acct.account_subtype === 'retirement' ||
    acct.account_subtype === 'hsa' ||
    acct.account_subtype === '529' ||
    acct.account_subtype === 'equity_plan' ||
    acct.account_subtype === 'rsu_vesting' ||
    acct.account_subtype === 'mortgage' ||
    acct.account_subtype === 'loan' ||
    acct.account_subtype === 'real_estate'
  ) {
    return false;
  }
  if (
    acct.account_subtype === 'checking' ||
    acct.account_subtype === 'savings' ||
    acct.account_subtype === 'money_market' ||
    acct.account_subtype === 'credit_card'
  ) {
    return true;
  }
  return acct.tax_wrapper === 'taxable' || acct.tax_wrapper === 'credit_card';
}

export function isSpendingCreditCardAccount(acct: AccountRecord | undefined): boolean {
  return acct?.account_subtype === 'credit_card' || acct?.tax_wrapper === 'credit_card';
}

export interface QualifyingSpendTransaction {
  tx: WealthTransactionRecord;
  account: AccountRecord;
  weight: number;
  weightedOutflowCents: number;
  postedDate: string;
}

export interface MerchantTotalEntry {
  label: string;
  totalCents: number;
  count: number;
}

export interface FilterSpendingWindowOptions {
  db: DatabasePort;
  owner: WealthOwnerScope;
  includeHalfJoint: boolean;
  startDate: string;
  endDate: string;
  accounts?: AccountRecord[];
}

export interface FilteredSpendingWindowResult {
  startDate: string;
  endDate: string;
  qualifyingOutflows: QualifyingSpendTransaction[];
  grossSpendCents: number;
  checkingOutflowsCents: number;
  creditCardNetCents: number;
  refundOffsetCents: number;
  totalSpendCents: number;
  excludedCount: number;
  transactionCount: number;
  minDate: string | null;
  maxDate: string | null;
  merchantTotals: MerchantTotalEntry[];
}

async function fetchAllBufferedTransactions(
  db: DatabasePort,
  accountIds: number[],
  fromDate: string,
  toDate: string,
): Promise<WealthTransactionRecord[]> {
  if (accountIds.length === 0) return [];
  const pageSize = 500;
  let offset = 0;
  const all: WealthTransactionRecord[] = [];
  while (true) {
    const page = await db.listWealthTransactions({
      accountIds,
      fromDate,
      toDate,
      includeTransfers: true,
      includeTrades: true,
      limit: pageSize,
      offset,
    });
    all.push(...page.transactions);
    offset += page.transactions.length;
    if (page.transactions.length < pageSize || offset >= page.totalCount) {
      break;
    }
  }
  return all;
}

/**
 * Shared canonical spending-outflow filter used by both SpendsService and WealthProjectionService.
 *
 * Queries winning-source transactions across `[startDate - 5d, endDate + 5d]` so boundary
 * credit-card payments and cross-account transfers near period edges are paired and excluded,
 * then computes gross outflows, per-card applied refunds, and net total spending strictly within
 * `[startDate, endDate]`.
 *
 * Accounting invariant:
 *   `totalSpendCents === Math.max(0, grossSpendCents - refundOffsetCents)`
 */
export async function filterSpendingWindow(
  opts: FilterSpendingWindowOptions,
): Promise<FilteredSpendingWindowResult> {
  const allActiveAccounts = opts.accounts ?? (await opts.db.listAccounts({ activeOnly: true }));
  const scopedAccounts: { account: AccountRecord; weight: number }[] = [];
  const accountById = new Map<number, AccountRecord>();
  const weightByAccountId = new Map<number, number>();
  const activeAccountById = new Map(allActiveAccounts.map((acct) => [acct.id, acct]));

  for (const acct of allActiveAccounts) {
    if (
      acct.include_in_net_worth === false &&
      !(
        acct.parent_account_id != null &&
        activeAccountById.has(acct.parent_account_id) &&
        isSpendingCreditCardAccount(acct)
      )
    )
      continue;
    if (normalizeCurrency(acct.currency) !== 'USD') continue;
    const weight = getOwnershipMultiplier(acct.owner, opts.owner, opts.includeHalfJoint);
    if (weight > 0) {
      scopedAccounts.push({ account: acct, weight });
      accountById.set(acct.id, acct);
      weightByAccountId.set(acct.id, weight);
    }
  }

  if (scopedAccounts.length === 0) {
    return {
      startDate: opts.startDate,
      endDate: opts.endDate,
      qualifyingOutflows: [],
      grossSpendCents: 0,
      checkingOutflowsCents: 0,
      creditCardNetCents: 0,
      refundOffsetCents: 0,
      totalSpendCents: 0,
      excludedCount: 0,
      transactionCount: 0,
      minDate: null,
      maxDate: null,
      merchantTotals: [],
    };
  }

  const bufferedStart = shiftIsoDate(opts.startDate, -EXPENSE_PAIR_WINDOW_DAYS);
  const bufferedEnd = shiftIsoDate(opts.endDate, EXPENSE_PAIR_WINDOW_DAYS);

  const rawBufferedTxs = await fetchAllBufferedTransactions(
    opts.db,
    scopedAccounts.map((s) => s.account.id),
    bufferedStart,
    bufferedEnd,
  );

  const providersByAccount = new Map<number, Set<WealthDataSource>>();
  for (const tx of rawBufferedTxs) {
    let set = providersByAccount.get(tx.account_id);
    if (!set) {
      set = new Set<WealthDataSource>();
      providersByAccount.set(tx.account_id, set);
    }
    set.add(tx.provider);
  }

  const winningProviderByAccount = new Map<number, WealthDataSource | null>();
  for (const { account } of scopedAccounts) {
    const order = priorityOrder(account.transactions_source_priority);
    const presentInWindow = providersByAccount.get(account.id);
    if (!presentInWindow || presentInWindow.size === 0) {
      winningProviderByAccount.set(account.id, null);
      continue;
    }

    let winner: WealthDataSource | null = null;
    for (const candidate of order) {
      if (presentInWindow.has(candidate)) {
        winner = candidate;
        break;
      }
      const probe = await opts.db.listWealthTransactions({
        accountIds: [account.id],
        providers: [candidate],
        includeTransfers: true,
        includeTrades: true,
        limit: 1,
        offset: 0,
      });
      if (probe.totalCount > 0) {
        winner = candidate;
        break;
      }
    }
    winningProviderByAccount.set(account.id, winner);
  }

  const bufferedWinningTxs = rawBufferedTxs.filter(
    (tx) =>
      winningProviderByAccount.get(tx.account_id) === tx.provider &&
      tx.tx_type !== 'trade' &&
      tx.duplicate_of_tx_id == null &&
      normalizeCurrency(tx.currency) === 'USD',
  );

  // 1. Read-time cross-account transfer pair detection (5-day window, exact cent magnitude)
  //    and same-account exact reversal detection across the ±5-day buffered window.
  const settledUsdTxs = bufferedWinningTxs.filter((tx) => !tx.is_pending && tx.amount_cents !== 0);
  const pairedIds = new Set<number>();
  const byMagnitude = new Map<number, WealthTransactionRecord[]>();

  for (const tx of settledUsdTxs) {
    if (tx.user_edited && !tx.is_transfer && tx.tx_type === 'expense') continue;
    const mag = Math.abs(Math.trunc(Number(tx.amount_cents)));
    if (mag <= 0) continue;
    const list = byMagnitude.get(mag);
    if (list) list.push(tx);
    else byMagnitude.set(mag, [tx]);
  }

  for (const bucket of byMagnitude.values()) {
    const positives = bucket.filter((t) => t.amount_cents > 0);
    const negatives = bucket.filter((t) => t.amount_cents < 0);
    if (positives.length === 0 || negatives.length === 0) continue;

    const pairs: {
      pos: WealthTransactionRecord;
      neg: WealthTransactionRecord;
      sameAccount: boolean;
      gap: number;
    }[] = [];

    for (const pos of positives) {
      const posDt = toIsoDate(pos.posted_date);
      if (!posDt) continue;
      const posText = `${pos.payee || ''} ${pos.description || ''}`.trim();
      for (const neg of negatives) {
        const negDt = toIsoDate(neg.posted_date);
        if (!negDt) continue;
        const sameAccount = pos.account_id === neg.account_id;
        if (sameAccount && PAYROLL_RE.test(posText)) continue;
        const gap = Math.abs(diffDaysIso(posDt, negDt));
        if (gap > EXPENSE_PAIR_WINDOW_DAYS) continue;
        pairs.push({ pos, neg, sameAccount, gap });
      }
    }

    pairs.sort((a, b) => {
      if (a.sameAccount !== b.sameAccount) return a.sameAccount ? 1 : -1;
      if (a.gap !== b.gap) return a.gap - b.gap;
      if (a.pos.id !== b.pos.id) return a.pos.id - b.pos.id;
      return a.neg.id - b.neg.id;
    });

    for (const pair of pairs) {
      if (pairedIds.has(pair.pos.id) || pairedIds.has(pair.neg.id)) continue;
      pairedIds.add(pair.pos.id);
      pairedIds.add(pair.neg.id);
    }
  }

  // 2. Tally outflows, refunds, and exclusions strictly inside [startDate, endDate]
  let excludedCount = 0;
  let minDate: string | null = null;
  let maxDate: string | null = null;
  let checkingOutflowsCents = 0;
  let grossSpendCents = 0;
  const cardGrossByAccount = new Map<number, number>();
  const cardRefundsByAccount = new Map<number, number>();
  const merchantTotalsMap = new Map<string, MerchantTotalEntry>();
  const qualifyingOutflows: QualifyingSpendTransaction[] = [];

  for (const tx of bufferedWinningTxs) {
    const dt = toIsoDate(tx.posted_date);
    if (!dt || dt < opts.startDate || dt > opts.endDate) continue;

    const acct = accountById.get(tx.account_id);
    const weight = weightByAccountId.get(tx.account_id) ?? 0;
    if (!acct || weight <= 0) continue;

    const isOutflow = tx.amount_cents < 0;

    if (tx.is_pending) {
      if (isOutflow) excludedCount += 1;
      continue;
    }

    if (
      !isSpendingAccount(
        acct,
        acct.parent_account_id != null && activeAccountById.has(acct.parent_account_id),
      )
    ) {
      if (isOutflow) excludedCount += 1;
      continue;
    }

    if (tx.tx_type === 'trade' || tx.tx_type === 'tax') {
      if (isOutflow) excludedCount += 1;
      continue;
    }

    if (tx.is_transfer || pairedIds.has(tx.id)) {
      if (isOutflow) excludedCount += 1;
      continue;
    }

    const txText = `${tx.payee || ''} ${tx.description || ''}`.trim();
    const userConfirmedExpense = tx.user_edited && !tx.is_transfer && tx.tx_type === 'expense';

    if (!userConfirmedExpense) {
      if (
        NON_SPENDING_TRANSFER_OR_CC_PMT_RE.test(txText) ||
        NON_SPENDING_TRADE_RE.test(txText) ||
        NON_SPENDING_TAX_RE.test(txText)
      ) {
        if (isOutflow) excludedCount += 1;
        continue;
      }
    }

    if (isOutflow) {
      const weightedOutflow = applyOwnershipWeight(Math.abs(Number(tx.amount_cents)), weight);
      grossSpendCents += weightedOutflow;
      if (isSpendingCreditCardAccount(acct)) {
        cardGrossByAccount.set(
          tx.account_id,
          (cardGrossByAccount.get(tx.account_id) ?? 0) + weightedOutflow,
        );
      } else {
        checkingOutflowsCents += weightedOutflow;
      }
      qualifyingOutflows.push({
        tx,
        account: acct,
        weight,
        weightedOutflowCents: weightedOutflow,
        postedDate: dt,
      });
      if (!minDate || dt < minDate) minDate = dt;
      if (!maxDate || dt > maxDate) maxDate = dt;

      const rawLabel = (
        tx.normalized_payee ||
        tx.payee ||
        tx.description ||
        acct.account_label ||
        'Other'
      ).trim();
      const merchantKey = rawLabel.toLowerCase().replace(/\s+/g, ' ').slice(0, 60);
      const existingMerchant = merchantTotalsMap.get(merchantKey);
      if (existingMerchant) {
        existingMerchant.totalCents += weightedOutflow;
        existingMerchant.count += 1;
      } else {
        merchantTotalsMap.set(merchantKey, {
          label: rawLabel.slice(0, 48),
          totalCents: weightedOutflow,
          count: 1,
        });
      }
    } else if (
      tx.amount_cents > 0 &&
      isSpendingCreditCardAccount(acct) &&
      tx.tx_type !== 'interest' &&
      tx.tx_type !== 'dividend' &&
      !CREDIT_CARD_PAYMENT_CREDIT_RE.test(txText)
    ) {
      const weightedRefund = applyOwnershipWeight(Number(tx.amount_cents), weight);
      cardRefundsByAccount.set(
        tx.account_id,
        (cardRefundsByAccount.get(tx.account_id) ?? 0) + weightedRefund,
      );
    }
  }

  qualifyingOutflows.sort((a, b) => {
    if (a.postedDate !== b.postedDate) {
      return a.postedDate > b.postedDate ? -1 : 1;
    }
    return b.tx.id - a.tx.id;
  });

  let creditCardNetCents = 0;
  let refundOffsetCents = 0;
  for (const [acctId, gross] of cardGrossByAccount.entries()) {
    const refunds = cardRefundsByAccount.get(acctId) ?? 0;
    const appliedRefund = Math.min(gross, refunds);
    creditCardNetCents += gross - appliedRefund;
    refundOffsetCents += appliedRefund;
  }

  const totalSpendCents = Math.max(0, grossSpendCents - refundOffsetCents);
  const merchantTotals = Array.from(merchantTotalsMap.values()).sort(
    (a, b) => b.totalCents - a.totalCents,
  );

  return {
    startDate: opts.startDate,
    endDate: opts.endDate,
    qualifyingOutflows,
    grossSpendCents,
    checkingOutflowsCents,
    creditCardNetCents,
    refundOffsetCents,
    totalSpendCents,
    excludedCount,
    transactionCount: qualifyingOutflows.length,
    minDate,
    maxDate,
    merchantTotals,
  };
}
