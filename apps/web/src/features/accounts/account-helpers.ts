import type {
  AccountRecord,
  LinkedWealthProvider,
  PrimaryDataSource,
  SourcePriority,
  WealthProviderAccountWithAccount,
} from '@w2fu/shared';

export interface PrimarySourceBadge {
  label: string;
  color: 'primary' | 'secondary' | 'warning' | 'default';
}

export function formatPrimarySourceBadge(source: PrimaryDataSource): PrimarySourceBadge {
  switch (source) {
    case 'snaptrade':
      return { label: 'SnapTrade', color: 'primary' };
    case 'simplefin':
      return { label: 'SimpleFIN', color: 'secondary' };
    case 'document':
      return { label: 'Tax Docs', color: 'warning' };
    default:
      return { label: 'Manual', color: 'default' };
  }
}

export function getAvailablePrimarySources(
  account: Pick<AccountRecord, 'source_kind'>,
  linkedProviders: Iterable<LinkedWealthProvider>,
  hasWealthData: boolean,
): PrimaryDataSource[] {
  const linked = new Set<LinkedWealthProvider>(linkedProviders);
  const options: PrimaryDataSource[] = [];
  if (linked.has('snaptrade')) {
    options.push('snaptrade');
  }
  if (linked.has('simplefin')) {
    options.push('simplefin');
  }
  if (linked.size === 0 && account.source_kind === 'document' && !hasWealthData) {
    options.push('document');
  }
  options.push('manual');
  return options;
}

export function primarySourceToPriority(source: PrimaryDataSource): SourcePriority {
  if (source === 'snaptrade') return 'snaptrade_first';
  if (source === 'simplefin') return 'simplefin_first';
  return 'manual_only';
}

export function hasMixedLegacyPriorities(
  account: Pick<
    AccountRecord,
    'balance_source_priority' | 'holdings_source_priority' | 'transactions_source_priority'
  >,
): boolean {
  const bal = account.balance_source_priority ?? 'snaptrade_first';
  const hold = account.holdings_source_priority ?? 'snaptrade_first';
  const tx = account.transactions_source_priority ?? 'snaptrade_first';
  return bal !== hold || bal !== tx;
}

/**
 * Returns the lockstep priority to submit when saving AccountConfigureDrawer.
 * Avoids silently downgrading unlinked pre-registered / tax-doc accounts to `manual_only`
 * when the user edits unrelated fields like Name or Notes.
 */
export function resolveDrawerPriorityUpdate(
  account: Pick<
    AccountRecord,
    'balance_source_priority' | 'holdings_source_priority' | 'transactions_source_priority'
  >,
  initialPrimarySource: PrimaryDataSource,
  selectedPrimarySource: PrimaryDataSource,
): SourcePriority | undefined {
  if (selectedPrimarySource !== initialPrimarySource || hasMixedLegacyPriorities(account)) {
    return primarySourceToPriority(selectedPrimarySource);
  }
  return undefined;
}

/**
 * Returns ignored provider feeds that should be shown in the "Ignored Provider Feeds"
 * accordion, excluding archive-ignored feeds owned by currently soft-removed accounts
 * (which are restored together with their account via "Show removed -> Restore").
 */
export function filterVisibleIgnoredFeeds(
  providerAccounts: readonly WealthProviderAccountWithAccount[],
  archivedAccountIds: ReadonlySet<number>,
): WealthProviderAccountWithAccount[] {
  return providerAccounts.filter((pa) => {
    if (pa.sync_status !== 'ignored') return false;
    const archivedFrom = Number(pa.metadata_json?.archived_from_account_id);
    if (Number.isInteger(archivedFrom) && archivedAccountIds.has(archivedFrom)) {
      return false;
    }
    return true;
  });
}

export function getAccountNotes(acct: AccountRecord): string {
  const rawNotes = acct.assumptions_json?.notes;
  return typeof rawNotes === 'string' ? rawNotes : '';
}

export function getAccountMaskDisplay(acct: AccountRecord): string {
  const last4 = acct.account_last4 || '';
  if (!last4) return '—';
  return last4.startsWith('*') ? last4 : `****${last4}`;
}
