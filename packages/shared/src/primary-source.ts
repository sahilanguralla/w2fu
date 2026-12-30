import type { AccountRecord, PrimaryDataSource } from './types.js';

export type LinkedWealthProvider = 'simplefin' | 'snaptrade';

/**
 * Resolves the single active data source for an account.
 *
 * Only one data source drives balances, holdings, and transactions at a time:
 * - `'snaptrade'` or `'simplefin'` when linked and selected by priority
 * - `'document'` when pure tax-document account with no linked provider and no wealth data
 * - `'manual'` otherwise (including `'manual_only'` with wealth data or disconnected provider accounts)
 */
export function resolvePrimaryDataSource(
  account: Pick<AccountRecord, 'source_kind' | 'balance_source_priority'>,
  linkedProviders: Iterable<LinkedWealthProvider>,
  opts?: { hasWealthData?: boolean },
): PrimaryDataSource {
  const linked = new Set<LinkedWealthProvider>(linkedProviders);
  const priority = account.balance_source_priority ?? 'snaptrade_first';
  const hasWealthData = opts?.hasWealthData ?? false;
  const isPureDocument = account.source_kind === 'document' && linked.size === 0 && !hasWealthData;

  if (priority === 'manual_only') {
    return isPureDocument ? 'document' : 'manual';
  }

  if (priority === 'simplefin_first') {
    if (linked.has('simplefin')) return 'simplefin';
    if (linked.has('snaptrade')) return 'snaptrade';
    return isPureDocument ? 'document' : 'manual';
  }

  // Default: snaptrade_first
  if (linked.has('snaptrade')) return 'snaptrade';
  if (linked.has('simplefin')) return 'simplefin';
  return isPureDocument ? 'document' : 'manual';
}
