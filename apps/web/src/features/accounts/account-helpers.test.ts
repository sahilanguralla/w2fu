import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountRecord, WealthProviderAccountWithAccount } from '@w2fu/shared';
import {
  filterVisibleIgnoredFeeds,
  formatPrimarySourceBadge,
  getAvailablePrimarySources,
  hasMixedLegacyPriorities,
  primarySourceToPriority,
  resolveDrawerPriorityUpdate,
} from './account-helpers';

function makeAccount(overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    id: 1,
    institution: 'Fidelity',
    account_label: 'Brokerage',
    account_last4: '4821',
    owner: 'joint',
    tax_wrapper: 'taxable',
    plan_number: '',
    is_active: true,
    assumptions_json: {},
    account_kind: 'asset',
    account_subtype: 'brokerage',
    source_kind: 'snaptrade',
    include_in_net_worth: true,
    currency: 'USD',
    balance_source_priority: 'snaptrade_first',
    holdings_source_priority: 'snaptrade_first',
    transactions_source_priority: 'snaptrade_first',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

test('formatPrimarySourceBadge returns single clean label and color for each source', () => {
  assert.deepEqual(formatPrimarySourceBadge('snaptrade'), { label: 'SnapTrade', color: 'primary' });
  assert.deepEqual(formatPrimarySourceBadge('simplefin'), {
    label: 'SimpleFIN',
    color: 'secondary',
  });
  assert.deepEqual(formatPrimarySourceBadge('manual'), { label: 'Manual', color: 'default' });
  assert.deepEqual(formatPrimarySourceBadge('document'), { label: 'Tax Docs', color: 'warning' });
});

test('getAvailablePrimarySources and primarySourceToPriority return valid single-choice options', () => {
  assert.deepEqual(getAvailablePrimarySources(makeAccount(), ['snaptrade', 'simplefin'], true), [
    'snaptrade',
    'simplefin',
    'manual',
  ]);
  assert.deepEqual(getAvailablePrimarySources(makeAccount(), ['simplefin'], true), [
    'simplefin',
    'manual',
  ]);
  assert.deepEqual(
    getAvailablePrimarySources(makeAccount({ source_kind: 'document' }), [], false),
    ['document', 'manual'],
  );
  assert.deepEqual(getAvailablePrimarySources(makeAccount({ source_kind: 'manual' }), [], false), [
    'manual',
  ]);

  assert.equal(primarySourceToPriority('snaptrade'), 'snaptrade_first');
  assert.equal(primarySourceToPriority('simplefin'), 'simplefin_first');
  assert.equal(primarySourceToPriority('manual'), 'manual_only');
  assert.equal(primarySourceToPriority('document'), 'manual_only');
});

test('hasMixedLegacyPriorities detects split balance/holdings/transactions priorities', () => {
  assert.equal(hasMixedLegacyPriorities(makeAccount()), false);
  assert.equal(
    hasMixedLegacyPriorities(
      makeAccount({
        balance_source_priority: 'snaptrade_first',
        holdings_source_priority: 'simplefin_first',
        transactions_source_priority: 'snaptrade_first',
      }),
    ),
    true,
  );
});

test('resolveDrawerPriorityUpdate omits priority when unchanged on unlinked pre-registered account, but emits it on explicit change or mixed legacy priorities', () => {
  const preRegistered = makeAccount({
    source_kind: 'manual',
    balance_source_priority: 'snaptrade_first',
    holdings_source_priority: 'snaptrade_first',
    transactions_source_priority: 'snaptrade_first',
  });
  // Unchanged 'manual' display on pre-registered snaptrade_first account must NOT downgrade to manual_only
  assert.equal(resolveDrawerPriorityUpdate(preRegistered, 'manual', 'manual'), undefined);
  // Explicitly changing source DOES emit priority
  assert.equal(resolveDrawerPriorityUpdate(preRegistered, 'snaptrade', 'manual'), 'manual_only');
  // Pre-existing mixed legacy priorities ALWAYS emit priority to reconcile
  const mixed = makeAccount({
    balance_source_priority: 'snaptrade_first',
    holdings_source_priority: 'simplefin_first',
    transactions_source_priority: 'snaptrade_first',
  });
  assert.equal(resolveDrawerPriorityUpdate(mixed, 'snaptrade', 'snaptrade'), 'snaptrade_first');
});

test('filterVisibleIgnoredFeeds hides archive-ignored feeds belonging to soft-removed accounts', () => {
  const feeds: WealthProviderAccountWithAccount[] = [
    {
      id: 1,
      connection_id: 10,
      provider: 'simplefin',
      external_account_id: 'sf-1',
      institution_name: 'Chase',
      account_name: 'Archived Checking',
      account_number_last4: '3310',
      account_type_raw: 'checking',
      currency: 'USD',
      canonical_account_id: null,
      sync_status: 'ignored',
      raw_balance_cents: 100_000,
      available_balance_cents: null,
      balance_as_of: null,
      last_synced_at: null,
      metadata_json: { archived_from_account_id: 42 },
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      canonical_account: null,
    },
    {
      id: 2,
      connection_id: 10,
      provider: 'simplefin',
      external_account_id: 'sf-2',
      institution_name: 'Ally',
      account_name: 'User Ignored Savings',
      account_number_last4: '9999',
      account_type_raw: 'savings',
      currency: 'USD',
      canonical_account_id: null,
      sync_status: 'ignored',
      raw_balance_cents: 50_000,
      available_balance_cents: null,
      balance_as_of: null,
      last_synced_at: null,
      metadata_json: {},
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      canonical_account: null,
    },
    {
      id: 3,
      connection_id: 10,
      provider: 'snaptrade',
      external_account_id: 'st-3',
      institution_name: 'Fidelity',
      account_name: 'Active Brokerage',
      account_number_last4: '4821',
      account_type_raw: 'brokerage',
      currency: 'USD',
      canonical_account_id: 1,
      sync_status: 'linked',
      raw_balance_cents: 500_000,
      available_balance_cents: null,
      balance_as_of: null,
      last_synced_at: null,
      metadata_json: {},
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      canonical_account: null,
    },
  ];

  const visible = filterVisibleIgnoredFeeds(feeds, new Set([42]));
  assert.deepEqual(
    visible.map((f) => f.id),
    [2],
  );
});
