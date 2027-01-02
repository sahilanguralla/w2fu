import type {
  AccountRecord,
  AddonCardSuggestion,
  WealthTransactionRecord,
  WealthDataSource,
} from '@w2fu/shared';
import type { DatabasePort } from '../types/db.js';
import { diffDaysIso, toIsoDate } from '../spends/spending-filter.js';

const normalize = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const currency = (value: string | undefined) => (value || 'USD').toUpperCase();
const isCard = (account: AccountRecord) =>
  account.tax_wrapper === 'credit_card' || account.account_subtype === 'credit_card';

function textTier(a: WealthTransactionRecord, b: WealthTransactionRecord): number | null {
  const ad = normalize(a.description);
  const bd = normalize(b.description);
  const ap = normalize(a.payee);
  const bp = normalize(b.payee);
  if (ad && ad === bd) return 0;
  if (ap && ap === bp) return 1;
  const at = normalize(`${a.payee} ${a.description}`);
  const bt = normalize(`${b.payee} ${b.description}`);
  if (at.length < 4 || bt.length < 4) return null;
  if (at.includes(bt) || bt.includes(at)) return 2;
  const as = new Set(at.split(' ').filter((token) => token.length >= 2));
  const bs = new Set(bt.split(' ').filter((token) => token.length >= 2));
  const union = new Set([...as, ...bs]).size;
  return union > 0 && [...as].filter((token) => bs.has(token)).length / union >= 0.6 ? 2 : null;
}

export function matchAddonTransactions(
  primary: WealthTransactionRecord[],
  addon: WealthTransactionRecord[],
): Map<number, number> {
  const candidates: {
    p: WealthTransactionRecord;
    a: WealthTransactionRecord;
    days: number;
    tier: number;
  }[] = [];
  for (const p of primary)
    for (const a of addon) {
      if (
        p.addon_dedup_overridden ||
        p.amount_cents === 0 ||
        p.amount_cents !== a.amount_cents ||
        currency(p.currency) !== currency(a.currency)
      )
        continue;
      if (p.tx_type === 'trade' || a.tx_type === 'trade' || p.is_transfer || a.is_transfer)
        continue;
      const pd = toIsoDate(p.posted_date);
      const ad = toIsoDate(a.posted_date);
      if (!pd || !ad) continue;
      const days = Math.abs(diffDaysIso(pd, ad));
      if (days > 2) continue;
      const tier = textTier(p, a);
      if (tier != null) candidates.push({ p, a, days, tier });
    }
  candidates.sort(
    (x, y) =>
      Number(y.p.duplicate_of_tx_id === y.a.id) - Number(x.p.duplicate_of_tx_id === x.a.id) ||
      x.days - y.days ||
      x.tier - y.tier ||
      Number(y.p.is_pending === y.a.is_pending) - Number(x.p.is_pending === x.a.is_pending) ||
      x.a.id - y.a.id ||
      x.p.id - y.p.id,
  );
  const assigned = new Map<number, number>();
  const usedAddons = new Set<number>();
  for (const { p, a } of candidates)
    if (!assigned.has(p.id) && !usedAddons.has(a.id)) {
      assigned.set(p.id, a.id);
      usedAddons.add(a.id);
    }
  return assigned;
}

async function allTransactions(
  db: DatabasePort,
  accountIds: number[],
): Promise<WealthTransactionRecord[]> {
  const result: WealthTransactionRecord[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = await db.listWealthTransactions({
      accountIds,
      includeTransfers: true,
      includeTrades: true,
      limit: 500,
      offset,
    });
    result.push(...page.transactions);
    if (offset + page.transactions.length >= page.totalCount) break;
  }
  return result;
}

function winningSource(
  account: AccountRecord,
  txs: WealthTransactionRecord[],
): WealthDataSource | null {
  const order: WealthDataSource[] =
    account.transactions_source_priority === 'manual_only'
      ? ['manual']
      : account.transactions_source_priority === 'simplefin_first'
        ? ['simplefin', 'snaptrade', 'manual']
        : ['snaptrade', 'simplefin', 'manual'];
  return order.find((source) => txs.some((tx) => tx.provider === source)) ?? null;
}

export async function reconcileAddonCardDuplicates(
  db: DatabasePort,
  primaryAccountId: number,
): Promise<void> {
  const accounts = await db.listAccounts({ activeOnly: true });
  const primary = accounts.find((account) => account.id === primaryAccountId);
  const children = accounts.filter(
    (account) => account.parent_account_id === primaryAccountId && isCard(account),
  );
  const primaryTx = await allTransactions(db, [primaryAccountId]);
  const addonTx = children.length
    ? await allTransactions(
        db,
        children.map((account) => account.id),
      )
    : [];
  const winningPrimary = primary ? winningSource(primary, primaryTx) : null;
  const winningChildren = new Map(
    children.map((child) => [
      child.id,
      winningSource(
        child,
        addonTx.filter((tx) => tx.account_id === child.id),
      ),
    ]),
  );
  const assignments =
    primary && isCard(primary)
      ? matchAddonTransactions(
          primaryTx.filter((tx) => tx.provider === winningPrimary),
          addonTx.filter((tx) => tx.provider === winningChildren.get(tx.account_id)),
        )
      : new Map<number, number>();
  const clearIds = primaryTx
    .filter(
      (tx) => tx.duplicate_of_tx_id != null && tx.duplicate_of_tx_id !== assignments.get(tx.id),
    )
    .map((tx) => tx.id);
  const pairs: [number, number][] = [...assignments].filter(
    ([id, addonId]) => primaryTx.find((tx) => tx.id === id)?.duplicate_of_tx_id !== addonId,
  );
  await db.applyAddonCardDuplicateLinks(primaryAccountId, clearIds, pairs);
}

export async function reconcileAllAddonCardDuplicates(db: DatabasePort): Promise<void> {
  const accounts = await db.listAccounts({ activeOnly: true });
  const ids = new Set(
    accounts
      .filter((account) => account.parent_account_id != null)
      .map((account) => account.parent_account_id!),
  );
  for (const id of ids) await reconcileAddonCardDuplicates(db, id);
}

export async function detectAddonCardSuggestions(
  db: DatabasePort,
  accounts: AccountRecord[],
): Promise<AddonCardSuggestion[]> {
  const cards = accounts.filter(
    (account) => account.is_active && isCard(account) && account.parent_account_id == null,
  );
  const since = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
  const txs = (
    await allTransactions(
      db,
      cards.map((card) => card.id),
    )
  ).filter((tx) => tx.posted_date >= since);
  const selected = txs.filter(
    (tx) =>
      tx.provider ===
      winningSource(
        cards.find((card) => card.id === tx.account_id)!,
        txs.filter((item) => item.account_id === tx.account_id),
      ),
  );
  const suggestions: AddonCardSuggestion[] = [];
  for (const addon of cards) {
    if (accounts.some((card) => card.is_active && card.parent_account_id === addon.id)) continue;
    const addonTxs = selected.filter((tx) => tx.account_id === addon.id);
    if (!addonTxs.length) continue;
    const nameHint = /\b(additional|add[\s-]?on|authorized\s+user)\b/i.test(addon.account_label);
    const dismissed = Array.isArray(addon.assumptions_json.addon_suggestion_dismissed_primary_ids)
      ? addon.assumptions_json.addon_suggestion_dismissed_primary_ids
      : [];
    const matches = cards
      .filter(
        (primary) =>
          primary.id !== addon.id &&
          currency(primary.currency) === currency(addon.currency) &&
          normalize(primary.institution).replace(/american express/g, 'amex') ===
            normalize(addon.institution).replace(/american express/g, 'amex') &&
          !dismissed.includes(primary.id),
      )
      .map((primary) => {
        const primaryTxs = selected.filter((tx) => tx.account_id === primary.id);
        const count = matchAddonTransactions(primaryTxs, addonTxs).size;
        return { primary, count, primaryCount: primaryTxs.length };
      })
      .filter(
        ({ count, primaryCount }) =>
          count / addonTxs.length >= 0.5 &&
          ((count >= 2 && (primaryCount > addonTxs.length || nameHint)) ||
            (nameHint && count >= 1)),
      );
    matches.sort(
      (a, b) => b.count - a.count || b.primaryCount - a.primaryCount || a.primary.id - b.primary.id,
    );
    const best = matches[0];
    if (best)
      suggestions.push({
        addon_account_id: addon.id,
        primary_account_id: best.primary.id,
        matched_tx_count: best.count,
        addon_tx_count: addonTxs.length,
        reason: nameHint ? 'name_and_overlap' : 'transaction_overlap',
      });
  }
  return suggestions;
}
