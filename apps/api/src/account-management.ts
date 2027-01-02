import {
  resolvePrimaryDataSource,
  type AccountKind,
  type AccountManagementSummary,
  type AccountRecord,
  type AccountSubtype,
  type LinkedWealthProvider,
  type OwnerRole,
  type RsuBalanceMode,
  type SourcePriority,
  type TaxWrapper,
} from '@w2fu/shared';
import type { DatabasePort } from './types/db.js';
import { reconcileAddonCardDuplicates } from './wealth/addon-card-dedup.js';

export const ALLOWED_OWNERS = new Set<OwnerRole>(['user', 'spouse', 'joint']);
export const ALLOWED_WRAPPERS = new Set<TaxWrapper>([
  'taxable',
  'hsa',
  'tax_deferred_401k_ira',
  'roth',
  '529',
  'credit_card',
  'real_estate',
  'loan_mortgage',
  'other_asset',
  'other_liability',
]);
export const ALLOWED_ACCOUNT_KINDS = new Set<AccountKind>(['asset', 'liability']);
export const ALLOWED_ACCOUNT_SUBTYPES = new Set<AccountSubtype>([
  'checking',
  'savings',
  'money_market',
  'brokerage',
  'equity_plan',
  'rsu_vesting',
  'retirement',
  'hsa',
  '529',
  'credit_card',
  'mortgage',
  'loan',
  'real_estate',
  'general',
]);
export const ALLOWED_RSU_BALANCE_MODES = new Set<RsuBalanceMode>([
  'full_balance',
  'available_only',
  'exclude_unvested',
]);
export const ALLOWED_SOURCE_PRIORITIES = new Set<SourcePriority>([
  'snaptrade_first',
  'simplefin_first',
  'manual_only',
]);

const CURRENCY_RE = /^[A-Z]{3}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function inferDefaultAccountKind(wrapper: TaxWrapper): AccountKind {
  if (wrapper === 'credit_card' || wrapper === 'loan_mortgage' || wrapper === 'other_liability') {
    return 'liability';
  }
  return 'asset';
}

export function inferDefaultAccountSubtype(wrapper: TaxWrapper): AccountSubtype {
  switch (wrapper) {
    case 'credit_card':
      return 'credit_card';
    case 'loan_mortgage':
      return 'mortgage';
    case 'real_estate':
      return 'real_estate';
    case 'hsa':
      return 'hsa';
    case '529':
      return '529';
    case 'tax_deferred_401k_ira':
    case 'roth':
      return 'retirement';
    default:
      return 'general';
  }
}

export function normalizeSignedBalanceCents(rawCents: number, kind: AccountKind): number {
  const truncated = Math.trunc(rawCents);
  if (truncated === 0) return 0;
  if (kind === 'liability' && truncated > 0) {
    return -truncated;
  }
  return truncated;
}

export function parseBoundedAccountText(
  raw: unknown,
  fieldName: string,
  maxLen: number,
  opts?: { required?: boolean },
): string {
  if (raw === undefined || raw === null) {
    if (opts?.required) throw new Error(`${fieldName} is required`);
    return '';
  }
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} must be a string`);
  }
  const trimmed = raw.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${fieldName} contains invalid control characters`);
  }
  if (opts?.required && !trimmed) {
    throw new Error(`${fieldName} is required`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(`${fieldName} exceeds maximum length of ${maxLen}`);
  }
  return trimmed;
}

export function parseAccountCurrency(raw: unknown, fallback = 'USD'): string {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') {
    throw new Error('currency must be a 3-letter ISO code');
  }
  const normalized = raw.trim().toUpperCase();
  if (!CURRENCY_RE.test(normalized)) {
    throw new Error('currency must be a 3-letter ISO code');
  }
  return normalized;
}

/**
 * Resolves a single lockstep SourcePriority from either `primary_source_priority`
 * or legacy per-column `*_source_priority` fields. Rejects mismatched values so
 * balances, holdings, and transactions always use one active source at a time.
 */
export function stripReservedAccountAssumptions(
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned = { ...incoming };
  delete cleaned.archived_at;
  delete cleaned.archived_reason;
  delete cleaned.merged_into_account_id;
  return cleaned;
}

export function resolveLockstepPriority(payload: Record<string, unknown>): SourcePriority | null {
  const candidates: SourcePriority[] = [];

  const parsePriorityValue = (raw: unknown, field: string): SourcePriority => {
    if (typeof raw !== 'string') {
      throw new Error(`Invalid ${field}`);
    }
    const trimmed = raw.trim();
    if (!ALLOWED_SOURCE_PRIORITIES.has(trimmed as SourcePriority)) {
      throw new Error(`Invalid ${field}`);
    }
    return trimmed as SourcePriority;
  };

  if (payload.primary_source_priority !== undefined && payload.primary_source_priority !== null) {
    candidates.push(parsePriorityValue(payload.primary_source_priority, 'primary_source_priority'));
  }

  for (const field of [
    'balance_source_priority',
    'holdings_source_priority',
    'transactions_source_priority',
  ] as const) {
    if (payload[field] !== undefined && payload[field] !== null) {
      candidates.push(parsePriorityValue(payload[field], field));
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  const unique = new Set(candidates);
  if (unique.size > 1) {
    throw new Error(
      'An account can have only one active data source at a time; priority fields must match',
    );
  }
  return candidates[0]!;
}

export async function applyPostAccountUpdateEffects(
  db: DatabasePort,
  existing: AccountRecord,
  updated: AccountRecord,
): Promise<void> {
  if (existing.parent_account_id !== updated.parent_account_id) {
    if (existing.parent_account_id != null)
      await reconcileAddonCardDuplicates(db, existing.parent_account_id);
    if (updated.parent_account_id != null)
      await reconcileAddonCardDuplicates(db, updated.parent_account_id);
  }
  // Preserve explicit manual owner or RSU/classification edits across future provider re-syncs.
  const ownerEdited = updated.owner !== existing.owner;
  const classificationEdited =
    updated.account_subtype !== existing.account_subtype ||
    (updated.rsu_balance_mode ?? 'full_balance') !==
      (existing.rsu_balance_mode ?? 'full_balance') ||
    (updated.include_in_net_worth ?? true) !== (existing.include_in_net_worth ?? true);

  if (ownerEdited || classificationEdited) {
    const linkedForEdit = await db.listWealthProviderAccounts({
      canonicalAccountId: updated.id,
    });
    for (const pa of linkedForEdit) {
      await db.upsertWealthProviderAccount({
        connection_id: pa.connection_id,
        provider: pa.provider,
        external_account_id: pa.external_account_id,
        institution_name: pa.institution_name,
        account_name: pa.account_name,
        account_number_last4: pa.account_number_last4,
        account_type_raw: pa.account_type_raw,
        currency: pa.currency,
        canonical_account_id: pa.canonical_account_id,
        sync_status: pa.sync_status,
        raw_balance_cents: pa.raw_balance_cents,
        available_balance_cents: pa.available_balance_cents,
        balance_as_of: pa.balance_as_of,
        last_synced_at: pa.last_synced_at,
        metadata_json: {
          ...(pa.metadata_json ?? {}),
          ...(ownerEdited ? { owner_user_edited: true } : {}),
          ...(classificationEdited ? { classification_user_edited: true } : {}),
        },
      });
    }
  }

  // Immediately apply the newly preferred provider's latest raw balance snapshot
  // so switching sources between SimpleFIN and SnapTrade takes effect right away.
  const nextPriority = updated.balance_source_priority ?? 'snaptrade_first';
  if (
    nextPriority !== 'manual_only' &&
    nextPriority !== (existing.balance_source_priority ?? 'snaptrade_first')
  ) {
    const [linkedProviders, connections] = await Promise.all([
      db.listWealthProviderAccounts({ canonicalAccountId: updated.id }),
      db.listWealthConnections(),
    ]);
    const activeConnIds = new Set(
      connections.filter((c) => c.status !== 'disabled').map((c) => c.id),
    );
    const eligible = linkedProviders.filter(
      (pa) =>
        pa.sync_status === 'linked' &&
        activeConnIds.has(pa.connection_id) &&
        pa.raw_balance_cents !== null,
    );
    const preferredOrder: readonly LinkedWealthProvider[] =
      nextPriority === 'simplefin_first' ? ['simplefin', 'snaptrade'] : ['snaptrade', 'simplefin'];
    const chosen = preferredOrder
      .map((prov) => eligible.find((pa) => pa.provider === prov))
      .find((pa) => pa !== undefined);
    if (chosen && chosen.raw_balance_cents !== null) {
      const signedCents = normalizeSignedBalanceCents(
        chosen.raw_balance_cents,
        updated.account_kind ?? 'asset',
      );
      const snapshotDate = (chosen.balance_as_of ?? new Date().toISOString()).slice(0, 10);
      await db.upsertWealthBalanceSnapshot({
        account_id: updated.id,
        snapshot_date: snapshotDate,
        balance_cents: signedCents,
        available_balance_cents: chosen.available_balance_cents,
        source: chosen.provider,
        captured_at: new Date(),
      });
    }
  }
}

export async function buildAccountManagementSummaries(
  db: DatabasePort,
  accounts: AccountRecord[],
): Promise<Record<number, AccountManagementSummary>> {
  const summaries: Record<number, AccountManagementSummary> = {};
  if (accounts.length === 0) {
    return summaries;
  }

  const accountIds = accounts.map((a) => a.id);
  const [providerAccounts, connections, snapshots, holdings, docs] = await Promise.all([
    db.listWealthProviderAccounts(),
    db.listWealthConnections(),
    db.listWealthBalanceSnapshots({ accountIds }),
    db.listWealthHoldings({ accountIds }),
    db.listDocuments({ includeArchived: false }),
  ]);

  const activeConnIds = new Set<number>(
    connections.filter((c) => c.status !== 'disabled').map((c) => c.id),
  );

  const linkedProvidersByAccount = new Map<number, Set<LinkedWealthProvider>>();
  const linkedFeedCountByAccount = new Map<number, number>();
  for (const pa of providerAccounts) {
    if (
      pa.canonical_account_id !== null &&
      pa.sync_status === 'linked' &&
      activeConnIds.has(pa.connection_id)
    ) {
      let set = linkedProvidersByAccount.get(pa.canonical_account_id);
      if (!set) {
        set = new Set<LinkedWealthProvider>();
        linkedProvidersByAccount.set(pa.canonical_account_id, set);
      }
      set.add(pa.provider);
      linkedFeedCountByAccount.set(
        pa.canonical_account_id,
        (linkedFeedCountByAccount.get(pa.canonical_account_id) ?? 0) + 1,
      );
    }
  }

  const snapsByAccount = new Map<number, typeof snapshots>();
  for (const snap of snapshots) {
    const list = snapsByAccount.get(snap.account_id) ?? [];
    list.push(snap);
    snapsByAccount.set(snap.account_id, list);
  }

  const holdingsByAccount = new Map<number, typeof holdings>();
  for (const h of holdings) {
    const list = holdingsByAccount.get(h.account_id) ?? [];
    list.push(h);
    holdingsByAccount.set(h.account_id, list);
  }

  const docCountByAccount = new Map<number, number>();
  for (const doc of docs) {
    if (doc.account_id !== null && doc.status === 'active') {
      docCountByAccount.set(doc.account_id, (docCountByAccount.get(doc.account_id) ?? 0) + 1);
    }
  }

  const pickLatestSnapshot = (
    acct: AccountRecord,
    acctSnaps: typeof snapshots,
  ): { cents: number; date: string } | null => {
    if (acctSnaps.length === 0) return null;
    const priority = acct.balance_source_priority ?? 'snaptrade_first';
    const preferredOrder: readonly ('snaptrade' | 'simplefin' | 'manual')[] =
      priority === 'manual_only'
        ? ['manual']
        : priority === 'simplefin_first'
          ? ['simplefin', 'snaptrade', 'manual']
          : ['snaptrade', 'simplefin', 'manual'];

    const preferredSnaps =
      priority === 'manual_only' ? acctSnaps.filter((s) => s.source === 'manual') : acctSnaps;
    const pool = preferredSnaps.length > 0 ? preferredSnaps : acctSnaps;

    let best: (typeof pool)[number] | null = null;
    for (const snap of pool) {
      if (!best || snap.snapshot_date > best.snapshot_date) {
        best = snap;
      } else if (snap.snapshot_date === best.snapshot_date) {
        const snapRank = preferredOrder.indexOf(snap.source);
        const bestRank = preferredOrder.indexOf(best.source);
        const normSnap = snapRank === -1 ? 99 : snapRank;
        const normBest = bestRank === -1 ? 99 : bestRank;
        if (normSnap < normBest) {
          best = snap;
        }
      }
    }
    return best ? { cents: best.balance_cents, date: best.snapshot_date } : null;
  };

  const hasWinningHoldings = (acct: AccountRecord, acctHoldings: typeof holdings): boolean => {
    if (acctHoldings.length === 0) return false;
    const priority = acct.holdings_source_priority ?? 'snaptrade_first';
    if (priority === 'manual_only') {
      return acctHoldings.some((h) => h.source === 'manual');
    }
    return true;
  };

  for (const acct of accounts) {
    const linkedSet = linkedProvidersByAccount.get(acct.id) ?? new Set<LinkedWealthProvider>();
    const acctSnaps = snapsByAccount.get(acct.id) ?? [];
    const acctHoldings = holdingsByAccount.get(acct.id) ?? [];
    const latestSnap = pickLatestSnapshot(acct, acctSnaps);
    const hasWealthData = latestSnap !== null || hasWinningHoldings(acct, acctHoldings);
    summaries[acct.id] = {
      primary_source: resolvePrimaryDataSource(acct, linkedSet, { hasWealthData }),
      latest_balance_cents: latestSnap ? latestSnap.cents : null,
      latest_snapshot_date: latestSnap ? latestSnap.date : null,
      linked_provider_count: linkedFeedCountByAccount.get(acct.id) ?? 0,
      linked_providers: Array.from(linkedSet),
      linked_document_count: docCountByAccount.get(acct.id) ?? 0,
      has_wealth_data: hasWealthData,
    };
  }

  return summaries;
}
