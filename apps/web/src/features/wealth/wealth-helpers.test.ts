import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountRecord, WealthAccountTreeItem, WealthOverviewResponse } from '@w2fu/shared';
import {
  formatDeltaPercent,
  formatNativeOrUsd,
  formatPeriodDeltaLabel,
  formatRsuBalanceModeLabel,
  formatSourceBadge,
  getCostBasisModeOptions,
  groupWealthAccounts,
  isAccountInWealthScope,
  isEquityPlanLikeAccount,
  parseBalanceHistoryCsv,
  resolveAllAccountsSummary,
  resolveInitialCostBasisMode,
  validateHoldingEditInput,
} from './wealth-helpers';

function makeAccount(id: number, overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    id,
    institution: `Inst ${id}`,
    account_label: `Account ${id}`,
    account_last4: String(1000 + id),
    owner: 'user',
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

function makeTreeItem(
  id: number,
  balanceCents: number,
  deltaCents: number | null,
  overrides: Partial<AccountRecord> = {},
  sources: WealthAccountTreeItem['sources'] = ['snaptrade'],
): WealthAccountTreeItem {
  return {
    account: makeAccount(id, overrides),
    balance_cents: balanceCents,
    available_balance_cents: null,
    delta_cents: deltaCents,
    delta_pct:
      deltaCents !== null && balanceCents - deltaCents !== 0
        ? (deltaCents / Math.abs(balanceCents - deltaCents)) * 100
        : null,
    coverage: 'full',
    baseline_date: '2026-11-28',
    last_snapshot_date: '2026-12-28',
    sources,
    holdings_count: 0,
  };
}

test('groupWealthAccounts buckets accounts into the 5 tree sections including equity_comp and excludes non-USD / excluded accounts from USD group totals', () => {
  const items: WealthAccountTreeItem[] = [
    makeTreeItem(1, 2_500_000, 50_000, {
      account_label: 'Checking',
      tax_wrapper: 'taxable',
      account_subtype: 'checking',
      account_kind: 'asset',
    }),
    makeTreeItem(2, 10_000_000, 200_000, {
      account_label: 'Taxable Brokerage',
      tax_wrapper: 'taxable',
      account_subtype: 'brokerage',
      account_kind: 'asset',
    }),
    makeTreeItem(3, 5_000_000, 100_000, {
      account_label: 'CAD Checking',
      tax_wrapper: 'taxable',
      account_subtype: 'checking',
      currency: 'CAD',
    }),
    makeTreeItem(4, 30_000_000, 500_000, {
      account_label: '401(k)',
      tax_wrapper: 'tax_deferred_401k_ira',
      account_subtype: 'retirement',
    }),
    makeTreeItem(5, 1_500_000, 20_000, {
      account_label: 'HSA',
      tax_wrapper: 'hsa',
      account_subtype: 'hsa',
    }),
    makeTreeItem(10, 4_000_000, 100_000, {
      institution: 'Morgan Stanley at Work',
      account_label: 'Shareworks Vested Shares',
      tax_wrapper: 'taxable',
      account_subtype: 'equity_plan',
      rsu_balance_mode: 'available_only',
    }),
    makeTreeItem(11, 25_000_000, 0, {
      institution: 'Shareworks',
      account_label: 'Unvested RSUs',
      tax_wrapper: 'taxable',
      account_subtype: 'rsu_vesting',
      rsu_balance_mode: 'exclude_unvested',
      include_in_net_worth: false,
    }),
    makeTreeItem(6, 120_000_000, 0, {
      account_label: 'Primary Home',
      tax_wrapper: 'real_estate',
      account_subtype: 'real_estate',
    }),
    makeTreeItem(7, -80_000_000, 100_000, {
      account_label: 'Mortgage',
      tax_wrapper: 'loan_mortgage',
      account_subtype: 'mortgage',
      account_kind: 'liability',
    }),
    makeTreeItem(8, -250_000, -10_000, {
      account_label: 'Sapphire Reserve',
      tax_wrapper: 'credit_card',
      account_subtype: 'credit_card',
      account_kind: 'liability',
    }),
    makeTreeItem(9, 9_999_999, 0, {
      account_label: 'Excluded Trust',
      tax_wrapper: 'other_asset',
      account_subtype: 'general',
      include_in_net_worth: false,
    }),
  ];

  const groups = groupWealthAccounts(items);
  assert.deepEqual(
    groups.map((g) => ({ key: g.key, label: g.label })),
    [
      { key: 'cash_taxable', label: 'Cash & Taxable' },
      { key: 'retirement_hsa', label: 'Retirement & HSA' },
      { key: 'real_estate_other', label: 'Real Estate & Other Assets' },
      { key: 'equity_comp', label: 'Equity Comp & Unvested' },
      { key: 'credit_debt', label: 'Credit Cards & Debt' },
    ],
  );

  // Cash & Taxable: includes Checking ($25k) + Brokerage ($100k) + vested Shareworks ($40k); CAD ($50k) kept in items but excluded from total
  assert.equal(groups[0]?.items.length, 4);
  assert.equal(groups[0]?.total_cents, 16_500_000);
  assert.equal(groups[0]?.delta_cents, 350_000);

  // Retirement & HSA: 401(k) + HSA
  assert.equal(groups[1]?.items.length, 2);
  assert.equal(groups[1]?.total_cents, 31_500_000);
  assert.equal(groups[1]?.delta_cents, 520_000);

  // Real Estate & Other Assets: Primary Home + Excluded Trust shown, only Home counted
  assert.equal(groups[2]?.items.length, 2);
  assert.equal(groups[2]?.total_cents, 120_000_000);
  assert.equal(groups[2]?.delta_cents, 0);

  // Equity Comp & Unvested: Unvested RSUs shown, excluded from total
  assert.equal(groups[3]?.items.length, 1);
  assert.equal(groups[3]?.total_cents, 0);
  assert.equal(groups[3]?.delta_cents, null);

  // Credit Cards & Debt: Mortgage + Sapphire Reserve
  assert.equal(groups[4]?.items.length, 2);
  assert.equal(groups[4]?.total_cents, -80_250_000);
  assert.equal(groups[4]?.delta_cents, 90_000);
});

test('isAccountInWealthScope, isEquityPlanLikeAccount, and formatRsuBalanceModeLabel classify scopes and equity plans', () => {
  const checking = makeAccount(1, { tax_wrapper: 'taxable', account_subtype: 'checking' });
  const ira = makeAccount(2, {
    tax_wrapper: 'tax_deferred_401k_ira',
    account_subtype: 'retirement',
  });
  const home = makeAccount(3, { tax_wrapper: 'real_estate', account_subtype: 'real_estate' });
  const card = makeAccount(4, {
    tax_wrapper: 'credit_card',
    account_subtype: 'credit_card',
    account_kind: 'liability',
  });
  const unvested = makeAccount(5, {
    institution: 'Shareworks',
    account_label: 'Unvested RSUs',
    account_subtype: 'rsu_vesting',
    include_in_net_worth: false,
  });

  assert.equal(isAccountInWealthScope(checking, 'accessible', true), true);
  assert.equal(isAccountInWealthScope(ira, 'accessible', true), false);
  assert.equal(isAccountInWealthScope(ira, 'retirement', true), true);
  assert.equal(isAccountInWealthScope(home, 'retirement', true), true);
  assert.equal(isAccountInWealthScope(card, 'accessible', true), true);
  assert.equal(isAccountInWealthScope(card, 'accessible', false), false);
  assert.equal(isAccountInWealthScope(card, 'retirement', false), true);
  assert.equal(isAccountInWealthScope(unvested, 'accessible', true), false);

  assert.equal(isEquityPlanLikeAccount(unvested), true);
  assert.equal(isEquityPlanLikeAccount(checking), false);
  assert.equal(formatRsuBalanceModeLabel('available_only'), 'Vested Only');
  assert.equal(formatRsuBalanceModeLabel('exclude_unvested'), 'Unvested Excluded');
});

test('parseBalanceHistoryCsv parses YYYY-MM-DD,amount lines with headers, currency symbols, negatives, and reports invalid rows', () => {
  const csv = [
    'date,balance',
    '2026-10-01,"$1,250.50"',
    '2026-11-01,-500.25',
    '2026-09-01\t2000',
    '',
    '2026-02-30,100.00',
    '2026-11-01,not-a-number',
    '2026-10-01,1300.00',
  ].join('\n');

  const parsed = parseBalanceHistoryCsv(csv);
  assert.deepEqual(parsed.points, [
    { date: '2026-09-01', balance_cents: 200_000 },
    { date: '2026-10-01', balance_cents: 130_000 },
    { date: '2026-11-01', balance_cents: -50_025 },
  ]);
  assert.equal(parsed.errors.length, 2);
  assert.match(parsed.errors[0] ?? '', /2026-02-30/);
  assert.match(parsed.errors[1] ?? '', /not-a-number/);
});

test('parseBalanceHistoryCsv enforces maximum 1,500 points limit', () => {
  const lines: string[] = [];
  const start = Date.UTC(2020, 0, 1);
  for (let i = 0; i < 1505; i += 1) {
    const dt = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    lines.push(`${dt},100`);
  }
  const parsed = parseBalanceHistoryCsv(lines.join('\n'));
  assert.ok(parsed.errors.some((e) => /1,500|1500/.test(e)));
  assert.equal(parsed.points.length, 1500);
});

test('formatPeriodDeltaLabel formats partial-history baseline labels accurately', () => {
  assert.equal(formatPeriodDeltaLabel('1Y', 'partial', '2026-12-18'), '1Y · since 2026-12-18');
  assert.equal(formatPeriodDeltaLabel('1M', 'full', '2026-11-28'), '1M');
  assert.equal(formatPeriodDeltaLabel('1W', 'none', null), '1W · no history yet');
  assert.equal(formatPeriodDeltaLabel('1D', 'partial', null), '1D');
});

test('formatSourceBadge, formatNativeOrUsd, and formatDeltaPercent return expected labels', () => {
  // Single active primary source — never "Both"
  assert.equal(
    formatSourceBadge(['simplefin', 'snaptrade'], 'snaptrade', undefined, 'snaptrade_first').label,
    'SnapTrade',
  );
  assert.equal(
    formatSourceBadge(['simplefin', 'snaptrade'], 'snaptrade', undefined, 'simplefin_first').label,
    'SimpleFIN',
  );
  assert.equal(
    formatSourceBadge(['simplefin', 'snaptrade'], 'snaptrade', undefined, 'manual_only').label,
    'Manual',
  );
  assert.equal(formatSourceBadge(['snaptrade']).label, 'SnapTrade');
  assert.equal(formatSourceBadge(['simplefin']).label, 'SimpleFIN');
  assert.equal(formatSourceBadge(['manual']).label, 'Manual');
  assert.equal(formatSourceBadge([], 'manual').label, 'Manual');
  assert.equal(formatSourceBadge([], 'document').label, 'Tax Docs');
  assert.equal(formatSourceBadge(['simplefin'], 'simplefin', 'manual').label, 'Manual');

  assert.equal(formatNativeOrUsd(123_456, 'USD'), '$1,234.56');
  assert.equal(formatNativeOrUsd(-123_456, 'USD'), '-$1,234.56');
  assert.equal(formatNativeOrUsd(123_456, 'USD', { showSign: true }), '+$1,234.56');
  assert.equal(formatNativeOrUsd(123_456, 'CAD'), 'CAD 1,234.56');
  assert.equal(formatNativeOrUsd(-123_456, 'EUR'), '-EUR 1,234.56');

  assert.equal(formatDeltaPercent(2.345), '+2.35%');
  assert.equal(formatDeltaPercent(-1.2), '-1.20%');
  assert.equal(formatDeltaPercent(0), '0.00%');
  assert.equal(formatDeltaPercent(null), '—');
});

test('resolveAllAccountsSummary keeps household total on All Accounts rail button when scoped to a single account', () => {
  const baseOverview: WealthOverviewResponse = {
    owner: 'overall',
    include_half_joint: false,
    period: '1M',
    include_rsu: false,
    include_tax: false,
    tax_year: 2026,
    account_id: 1,
    as_of_date: '2026-12-28',
    net_worth_cents: 45_000_000,
    assets_cents: 45_000_000,
    liabilities_cents: 0,
    delta_cents: 1_200_000,
    delta_pct: 2.74,
    coverage: 'full',
    baseline_date: '2026-11-28',
    trend: [],
    individuals: {
      user: {
        owner: 'user',
        display_name: 'Alice',
        net_worth_cents: 45_000_000,
        assets_cents: 45_000_000,
        liabilities_cents: 0,
        delta_cents: 1_200_000,
        delta_pct: 2.74,
        coverage: 'full',
        baseline_date: '2026-11-28',
        rsu_after_tax_cents: 0,
        unpaid_tax_cents: 0,
      },
      spouse: {
        owner: 'spouse',
        display_name: 'Bob',
        net_worth_cents: 60_000_000,
        assets_cents: 60_000_000,
        liabilities_cents: 0,
        delta_cents: 2_000_000,
        delta_pct: 3.45,
        coverage: 'full',
        baseline_date: '2026-11-28',
        rsu_after_tax_cents: 0,
        unpaid_tax_cents: 0,
      },
      joint: {
        owner: 'joint',
        display_name: 'Joint',
        net_worth_cents: 15_000_000,
        assets_cents: 15_000_000,
        liabilities_cents: 0,
        delta_cents: 300_000,
        delta_pct: 2.04,
        coverage: 'partial',
        baseline_date: '2026-12-10',
        rsu_after_tax_cents: 0,
        unpaid_tax_cents: 0,
      },
    },
    rsu_overlay: {
      included: false,
      after_tax_rsu_value_cents: 0,
      gross_rsu_value_cents: 0,
      estimated_rsu_tax_cents: 0,
      unvested_shares_count: '0',
    },
    tax_overlay: {
      included: false,
      tax_year: 2026,
      unpaid_tax_cents: 0,
      annual_accrued_tax_cents: 0,
      ytd_withholding_cents: 0,
      estimated_payments_cents: 0,
    },
    liquid_cash_vs_tax: {
      liquid_cash_cents: 0,
      checking_savings_mm_cents: 0,
      brokerage_cash_sweep_cents: 0,
      estimated_unpaid_tax_cents: 0,
      net_cash_after_tax_cents: 0,
      coverage_ratio: null,
    },
    wrapper_allocation: [],
    accounts: [],
    pending_review_count: 0,
    non_usd_excluded_summary: [],
    sync_freshness: {
      last_synced_at: null,
      latest_run: null,
      has_errors: false,
      warnings: [],
    },
  };

  const overall = resolveAllAccountsSummary(baseOverview);
  assert.equal(overall.netWorthCents, 120_000_000);
  assert.equal(overall.deltaCents, 3_500_000);
  assert.equal(overall.coverage, 'partial');
  assert.equal(overall.baselineDate, '2026-11-28');

  const userHalfJoint = resolveAllAccountsSummary({
    ...baseOverview,
    owner: 'user',
    include_half_joint: true,
  });
  assert.equal(userHalfJoint.netWorthCents, 52_500_000);
  assert.equal(userHalfJoint.deltaCents, 1_350_000);
});

test('parseBalanceHistoryCsv normalizes positive amounts to negative cents for liability accounts', () => {
  const csv = [
    'date,balance',
    '2026-01-01,450000',
    '2026-02-01,-448000.50',
    '2026-03-01,"$445,000.25"',
    '2026-04-01,0',
  ].join('\n');

  const parsed = parseBalanceHistoryCsv(csv, { isLiability: true });
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.points, [
    { date: '2026-01-01', balance_cents: -45_000_000 },
    { date: '2026-02-01', balance_cents: -44_800_050 },
    { date: '2026-03-01', balance_cents: -44_500_025 },
    { date: '2026-04-01', balance_cents: 0 },
  ]);
  assert.equal(Object.is(parsed.points[3]?.balance_cents, -0), false);
});

test('getCostBasisModeOptions and validateHoldingEditInput restrict manual holdings and reject invalid values', () => {
  assert.deepEqual(
    getCostBasisModeOptions('manual').map((o) => o.value),
    ['manual', 'unavailable'],
  );
  assert.deepEqual(
    getCostBasisModeOptions('snaptrade').map((o) => o.value),
    ['auto', 'per_share', 'total', 'manual'],
  );
  assert.equal(resolveInitialCostBasisMode('manual', 'unavailable'), 'unavailable');
  assert.equal(resolveInitialCostBasisMode('manual', 'auto'), 'manual');
  assert.equal(resolveInitialCostBasisMode('snaptrade', 'unavailable'), 'manual');

  // Rejects zero/negative shares on manual holdings
  const zeroShares = validateHoldingEditInput({
    source: 'manual',
    costBasisMode: 'manual',
    manualBasisInput: '100',
    symbol: 'VTI',
    securityName: 'Vanguard',
    sharesInput: '0',
    marketValueInput: '100',
  });
  assert.equal(zeroShares.ok, false);

  // Rejects negative market value on manual holdings
  const negValue = validateHoldingEditInput({
    source: 'manual',
    costBasisMode: 'manual',
    manualBasisInput: '100',
    symbol: 'VTI',
    securityName: 'Vanguard',
    sharesInput: '1',
    marketValueInput: '-10',
  });
  assert.equal(negValue.ok, false);

  // Rejects negative cost basis
  const negBasis = validateHoldingEditInput({
    source: 'snaptrade',
    costBasisMode: 'manual',
    manualBasisInput: '-50',
    symbol: 'VTI',
    securityName: 'Vanguard',
    sharesInput: '1',
    marketValueInput: '100',
  });
  assert.equal(negBasis.ok, false);

  // Rejects provider-only modes on manual holdings
  const autoManual = validateHoldingEditInput({
    source: 'manual',
    costBasisMode: 'auto',
    manualBasisInput: '',
    symbol: 'VTI',
    securityName: 'Vanguard',
    sharesInput: '10',
    marketValueInput: '1000',
  });
  assert.equal(autoManual.ok, false);

  // Clears cost_basis_total_cents when unavailable on manual holdings
  const unavailableManual = validateHoldingEditInput({
    source: 'manual',
    costBasisMode: 'unavailable',
    manualBasisInput: '999',
    symbol: 'spaxx',
    securityName: 'Money Market',
    sharesInput: '100',
    marketValueInput: '100',
  });
  assert.deepEqual(unavailableManual, {
    ok: true,
    payload: {
      cost_basis_mode: 'unavailable',
      cost_basis_total_cents: null,
      symbol: 'SPAXX',
      security_name: 'Money Market',
      shares: '100',
      market_value_cents: 10_000,
    },
  });
});
