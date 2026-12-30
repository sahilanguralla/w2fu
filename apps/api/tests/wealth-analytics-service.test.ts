import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  StockHistoricalSeriesRecord,
  StockPeriodReturnRecord,
  StockPriceServicePort,
  StockQuoteRecord,
  TaxSummaryResponse,
} from '@w2fu/shared';
import {
  WealthAnalyticsService,
  type TaxSummaryServiceLike,
} from '../src/wealth/wealth-analytics-service.js';
import { FakeDatabase } from './helpers/fake-db.js';

function createStubStockService(opts?: {
  enabled?: boolean;
  quotes?: Record<string, StockQuoteRecord>;
  periodReturns?: Record<string, StockPeriodReturnRecord>;
  historicalSeries?: Record<string, StockHistoricalSeriesRecord>;
}): StockPriceServicePort {
  const enabled = opts?.enabled ?? true;
  return {
    enabled,
    async getCachedQuotes(tickers?: string[]) {
      const src = opts?.quotes ?? {};
      if (!tickers) return { ...src };
      const out: Record<string, StockQuoteRecord> = {};
      for (const t of tickers) {
        const key = t.trim().toUpperCase();
        if (src[key]) out[key] = src[key];
      }
      return out;
    },
    async fetchQuote() {
      throw new Error('not used in analytics tests');
    },
    async refreshQuotes() {
      return { quotes: {}, errors: [] };
    },
    async getPeriodReturns(tickers: string[]) {
      if (!enabled) return {};
      const out: Record<string, StockPeriodReturnRecord> = {};
      for (const t of tickers) {
        const key = t.trim().toUpperCase();
        if (opts?.periodReturns?.[key]) out[key] = opts.periodReturns[key];
      }
      return out;
    },
    async getHistoricalSeries(tickers: string[]) {
      if (!enabled) return {};
      const out: Record<string, StockHistoricalSeriesRecord> = {};
      for (const t of tickers) {
        const key = t.trim().toUpperCase();
        if (opts?.historicalSeries?.[key]) out[key] = opts.historicalSeries[key];
      }
      return out;
    },
  };
}

function createStubTaxSummaryService(params: {
  annualAccruedTaxCents: number;
  withheldYtdCents: number;
  directPaymentsCents: number;
  userSharePct: string;
  spouseSharePct: string;
  onCall?: (
    taxYear: number,
    opts?: { asOfDate?: string | Date | null; includeProjectedRsus?: boolean },
  ) => void;
}): TaxSummaryServiceLike {
  const balanceDue =
    params.annualAccruedTaxCents - params.withheldYtdCents - params.directPaymentsCents;
  return {
    async getYearSummary(taxYear, opts) {
      params.onCall?.(taxYear, opts);
      return {
        tax_year: taxYear,
        current_earner_breakdown: {
          as_of_date: '2026-12-28',
          active_states: ['CA'],
          joint_investment_income_cents: 0,
          joint_direct_payments_cents: params.directPaymentsCents,
          both: {
            scope: 'both',
            display_name: 'Both (Household)',
            income_share_pct: '100.00',
            total: {
              jurisdiction: 'total',
              label: 'Total',
              withheld_ytd_cents: params.withheldYtdCents,
              direct_payments_cents: params.directPaymentsCents,
              taxes_paid_ytd_cents: params.withheldYtdCents + params.directPaymentsCents,
              projected_remaining_withholding_cents: 0,
              projected_tax_payments_cents: params.withheldYtdCents + params.directPaymentsCents,
              projected_tax_liability_cents: params.annualAccruedTaxCents,
              projected_balance_due_cents: balanceDue,
            },
          },
          user: {
            scope: 'user',
            display_name: 'Alice',
            income_share_pct: params.userSharePct,
            total: {
              jurisdiction: 'total',
              label: 'Total',
              withheld_ytd_cents: 0,
              direct_payments_cents: 0,
              taxes_paid_ytd_cents: 0,
              projected_remaining_withholding_cents: 0,
              projected_tax_payments_cents: 0,
              projected_tax_liability_cents: 0,
              projected_balance_due_cents: 0,
            },
          },
          spouse: {
            scope: 'spouse',
            display_name: 'Bob',
            income_share_pct: params.spouseSharePct,
            total: {
              jurisdiction: 'total',
              label: 'Total',
              withheld_ytd_cents: 0,
              direct_payments_cents: 0,
              taxes_paid_ytd_cents: 0,
              projected_remaining_withholding_cents: 0,
              projected_tax_payments_cents: 0,
              projected_tax_liability_cents: 0,
              projected_balance_due_cents: 0,
            },
          },
        },
      } as unknown as TaxSummaryResponse;
    },
  };
}

describe('WealthAnalyticsService', () => {
  it('carries forward sparse manual home snapshots across every daily point in 1M (Review Focus #2)', async () => {
    const db = new FakeDatabase();
    const home = await db.upsertAccount({
      institution: 'Manual',
      account_label: 'Primary Home',
      owner: 'joint',
      tax_wrapper: 'real_estate',
      account_kind: 'asset',
      account_subtype: 'real_estate',
      source_kind: 'manual',
      disambiguator: 'manual:home',
    });
    const checking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Joint Checking',
      account_last4: '1234',
      owner: 'joint',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });

    await db.upsertWealthBalanceSnapshot({
      account_id: home.id,
      snapshot_date: '2026-01-01',
      balance_cents: 89_000_000, // $890,000
      source: 'manual',
    });
    // Checking syncs on a few days inside 1M (2026-11-28..2026-12-28)
    await db.upsertWealthBalanceSnapshot({
      account_id: checking.id,
      snapshot_date: '2026-11-28',
      balance_cents: 1_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: checking.id,
      snapshot_date: '2026-12-15',
      balance_cents: 1_200_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: checking.id,
      snapshot_date: '2026-12-28',
      balance_cents: 1_500_000,
      source: 'simplefin',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '50.00',
        spouseSharePct: '50.00',
      }),
    });

    const overview = await service.getOverview({
      owner: 'overall',
      period: '1M',
      asOfDate: '2026-12-28',
    });

    assert.equal(overview.coverage, 'full');
    assert.equal(overview.baseline_date, '2026-11-28');
    assert.equal(overview.trend.length, 31); // Nov 28 .. Dec 28 inclusive
    for (const pt of overview.trend) {
      assert.ok(
        pt.net_worth_cents >= 89_000_000,
        `Expected ${pt.date} (${pt.net_worth_cents}) to carry forward $890,000 home balance`,
      );
    }
    assert.equal(overview.trend[0]?.net_worth_cents, 90_000_000);
    assert.equal(overview.trend[17]?.net_worth_cents, 90_200_000); // Dec 15
    assert.equal(overview.trend.at(-1)?.net_worth_cents, 90_500_000);
    assert.equal(overview.net_worth_cents, 90_500_000);
    assert.equal(overview.delta_cents, 500_000);
  });

  it('excludes pure tax-document-only accounts with no wealth data or provider links from Wealth overview', async () => {
    const db = new FakeDatabase();
    // Pure tax-only PDF accounts (no snapshots, no holdings, no provider links)
    await db.upsertAccount({
      institution: 'Uber Technologies',
      account_label: 'Uber Technologies',
      owner: 'user',
      tax_wrapper: 'taxable',
      source_kind: 'document',
    });
    await db.upsertAccount({
      institution: 'Tax Return',
      account_label: 'Tax Return',
      owner: 'joint',
      tax_wrapper: 'taxable',
      source_kind: 'document',
    });
    // PDF account that HAS a linked SnapTrade balance snapshot -> MUST stay visible
    const fidLinked = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fidelity (****7434)',
      account_last4: '7434',
      owner: 'user',
      tax_wrapper: 'taxable',
      source_kind: 'document',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: fidLinked.id,
      snapshot_date: '2026-12-28',
      balance_cents: 500_000,
      source: 'snaptrade',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '50.00',
        spouseSharePct: '50.00',
      }),
    });

    const overview = await service.getOverview({
      owner: 'overall',
      period: '1M',
      asOfDate: '2026-12-28',
    });
    assert.deepEqual(
      overview.accounts.map((a) => a.account.id),
      [fidLinked.id],
    );
  });

  it('reports partial history coverage and computes delta against earliest snapshot (never $0)', async () => {
    const db = new FakeDatabase();
    const acct = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Brokerage',
      account_last4: '9999',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'snaptrade',
    });

    await db.upsertWealthBalanceSnapshot({
      account_id: acct.id,
      snapshot_date: '2026-12-18',
      balance_cents: 150_000_000,
      source: 'snaptrade',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 153_000_000,
      source: 'snaptrade',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    const overview = await service.getOverview({
      owner: 'overall',
      period: '1Y',
      asOfDate: '2026-12-28',
    });

    assert.equal(overview.coverage, 'partial');
    assert.equal(overview.baseline_date, '2026-12-18');
    assert.equal(overview.trend[0]?.date, '2026-12-18');
    assert.equal(overview.trend[0]?.net_worth_cents, 150_000_000);
    assert.equal(overview.delta_cents, 3_000_000);
    assert.equal(overview.delta_pct, 2);
  });

  it('scopes owner totals, supports +50% Joint, and excludes non-USD accounts from USD totals (Review Focus #4)', async () => {
    const db = new FakeDatabase();
    const userAcct = await db.upsertAccount({
      institution: 'Schwab',
      account_label: 'Alice 401k',
      account_last4: '1111',
      owner: 'user',
      tax_wrapper: 'tax_deferred_401k_ira',
      account_kind: 'asset',
      account_subtype: 'retirement',
      source_kind: 'simplefin',
    });
    const spouseAcct = await db.upsertAccount({
      institution: 'Vanguard',
      account_label: 'Bob Roth',
      account_last4: '2222',
      owner: 'spouse',
      tax_wrapper: 'roth',
      account_kind: 'asset',
      account_subtype: 'retirement',
      source_kind: 'simplefin',
    });
    const jointChecking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Joint Checking',
      account_last4: '3333',
      owner: 'joint',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    const jointCard = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Sapphire Reserve',
      account_last4: '4444',
      owner: 'joint',
      tax_wrapper: 'credit_card',
      account_kind: 'liability',
      account_subtype: 'credit_card',
      source_kind: 'simplefin',
    });
    const cadAcct = await db.upsertAccount({
      institution: 'TD',
      account_label: 'Canadian Brokerage',
      account_last4: '5555',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      currency: 'CAD',
      source_kind: 'manual',
    });

    await db.upsertWealthBalanceSnapshot({
      account_id: userAcct.id,
      snapshot_date: '2026-12-21',
      balance_cents: 10_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: userAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 10_500_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: spouseAcct.id,
      snapshot_date: '2026-12-21',
      balance_cents: 6_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: spouseAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 6_200_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: jointChecking.id,
      snapshot_date: '2026-12-21',
      balance_cents: 4_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: jointChecking.id,
      snapshot_date: '2026-12-28',
      balance_cents: 4_600_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: jointCard.id,
      snapshot_date: '2026-12-21',
      balance_cents: -200_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: jointCard.id,
      snapshot_date: '2026-12-28',
      balance_cents: -400_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: cadAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 25_000_000, // CAD 250,000 — must NOT be summed into USD net worth
      source: 'manual',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '60.00',
        spouseSharePct: '40.00',
      }),
    });

    const overall = await service.getOverview({
      owner: 'overall',
      period: '1W',
      asOfDate: '2026-12-28',
    });
    assert.equal(overall.assets_cents, 21_300_000);
    assert.equal(overall.liabilities_cents, -400_000);
    assert.equal(overall.net_worth_cents, 20_900_000);
    assert.equal(overall.delta_cents, 1_100_000);
    assert.equal(
      overall.individuals.user.net_worth_cents +
        overall.individuals.spouse.net_worth_cents +
        overall.individuals.joint.net_worth_cents,
      overall.net_worth_cents,
    );

    // CAD account appears in accounts tree with native currency & in non_usd_excluded_summary
    const cadTreeItem = overall.accounts.find((a) => a.account.id === cadAcct.id);
    assert.ok(cadTreeItem);
    assert.equal(cadTreeItem.account.currency, 'CAD');
    assert.equal(cadTreeItem.balance_cents, 25_000_000);
    assert.deepEqual(overall.non_usd_excluded_summary, [
      {
        account_id: cadAcct.id,
        account_label: 'Canadian Brokerage',
        currency: 'CAD',
        balance_cents: 25_000_000,
      },
    ]);

    // owner='user' + includeHalfJoint=true adds exact 50% of joint assets, liabilities, and deltas
    const userHalf = await service.getOverview({
      owner: 'user',
      includeHalfJoint: true,
      period: '1W',
      asOfDate: '2026-12-28',
    });
    assert.equal(userHalf.assets_cents, 10_500_000 + 2_300_000);
    assert.equal(userHalf.liabilities_cents, -200_000);
    assert.equal(userHalf.net_worth_cents, 12_600_000);
    assert.equal(userHalf.delta_cents, 500_000 + 300_000 - 100_000);
  });

  it('computes Liquid Cash vs Unpaid Tax excluding brokerage equities/ETFs and retirement accounts', async () => {
    const db = new FakeDatabase();
    const checking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Checking',
      account_last4: '1001',
      owner: 'joint',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    const hysa = await db.upsertAccount({
      institution: 'Ally',
      account_label: 'HYSA',
      account_last4: '1002',
      owner: 'joint',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'savings',
      source_kind: 'simplefin',
    });
    const mm = await db.upsertAccount({
      institution: 'Vanguard',
      account_label: 'Settlement MM',
      account_last4: '1003',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'money_market',
      source_kind: 'snaptrade',
    });
    const brokerage = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Taxable Brokerage',
      account_last4: '1004',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'snaptrade',
    });
    const k401 = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: '401k',
      account_last4: '1005',
      owner: 'user',
      tax_wrapper: 'tax_deferred_401k_ira',
      account_kind: 'asset',
      account_subtype: 'retirement',
      source_kind: 'simplefin',
    });

    await db.upsertWealthBalanceSnapshot({
      account_id: checking.id,
      snapshot_date: '2026-12-28',
      balance_cents: 1_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: hysa.id,
      snapshot_date: '2026-12-28',
      balance_cents: 2_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: mm.id,
      snapshot_date: '2026-12-28',
      balance_cents: 500_000,
      source: 'snaptrade',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: brokerage.id,
      snapshot_date: '2026-12-28',
      balance_cents: 10_000_000,
      source: 'snaptrade',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: k401.id,
      snapshot_date: '2026-12-28',
      balance_cents: 50_000_000,
      source: 'simplefin',
    });

    // Cash sweep inside taxable brokerage -> INCLUDED in Liquid Cash
    await db.upsertWealthHolding({
      account_id: brokerage.id,
      source: 'snaptrade',
      external_holding_key: 'SPAXX',
      symbol: 'SPAXX',
      asset_type: 'cash',
      shares: '4000',
      market_value_cents: 400_000,
    });
    // Equities/ETFs inside taxable brokerage -> EXCLUDED from Liquid Cash
    await db.upsertWealthHolding({
      account_id: brokerage.id,
      source: 'snaptrade',
      external_holding_key: 'VTI',
      symbol: 'VTI',
      asset_type: 'etf',
      shares: '200',
      market_value_cents: 6_000_000,
    });
    await db.upsertWealthHolding({
      account_id: brokerage.id,
      source: 'snaptrade',
      external_holding_key: 'NVDA',
      symbol: 'NVDA',
      asset_type: 'equity',
      shares: '300',
      market_value_cents: 3_600_000,
    });
    // Cash inside 401k -> EXCLUDED from Liquid Cash
    await db.upsertWealthHolding({
      account_id: k401.id,
      source: 'simplefin',
      external_holding_key: 'CASH401K',
      symbol: 'CASH',
      asset_type: 'cash',
      shares: '1000',
      market_value_cents: 100_000,
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 12_000_000,
        withheldYtdCents: 9_000_000,
        directPaymentsCents: 1_000_000, // unpaid = 2,000,000 ($20k)
        userSharePct: '60.00',
        spouseSharePct: '40.00',
      }),
    });

    const overview = await service.getOverview({
      owner: 'overall',
      period: '1D',
      includeTax: false, // liquid_cash_vs_tax must still be populated
      asOfDate: '2026-12-28',
    });

    assert.equal(overview.liquid_cash_vs_tax.checking_savings_mm_cents, 3_500_000);
    assert.equal(overview.liquid_cash_vs_tax.brokerage_cash_sweep_cents, 400_000);
    assert.equal(overview.liquid_cash_vs_tax.liquid_cash_cents, 3_900_000);
    assert.equal(overview.liquid_cash_vs_tax.estimated_unpaid_tax_cents, 2_000_000);
    assert.equal(overview.liquid_cash_vs_tax.net_cash_after_tax_cents, 1_900_000);
    assert.equal(overview.liquid_cash_vs_tax.coverage_ratio, 1.95);
  });

  it('applies +Unvested RSUs after-tax overlay using Yahoo daily closes and excludes already-vested/past shares', async () => {
    const db = new FakeDatabase();
    const checking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Checking',
      account_last4: '1111',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: checking.id,
      snapshot_date: '2026-12-27',
      balance_cents: 1_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: checking.id,
      snapshot_date: '2026-12-28',
      balance_cents: 1_000_000,
      source: 'simplefin',
    });

    const grant = await db.upsertRsuGrant({
      grant_label: 'GOOG-2026',
      ticker: 'GOOG',
      owner: 'user',
      employer: 'Alphabet',
      assumed_share_price_cents: 15000,
      ca_allocation_pct: '100',
      ny_allocation_pct: '0',
    });
    // Already vested -> EXCLUDED
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2026-11-01',
      shares: '50',
      status: 'vested',
    });
    // Past projected -> EXCLUDED
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2026-12-01',
      shares: '25',
      status: 'projected',
    });
    // Future projected -> INCLUDED (100 shares total)
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2027-01-15',
      shares: '100',
      status: 'projected',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({
        enabled: true,
        quotes: {
          GOOG: {
            ticker: 'GOOG',
            price_cents: 20000,
            previous_close_cents: 19000,
            currency: 'USD',
            market_time: '2026-12-28T21:00:00Z',
            fetched_at: '2026-12-28T21:00:00Z',
            source: 'yahoo_finance',
          },
        },
        historicalSeries: {
          GOOG: {
            ticker: 'GOOG',
            currency: 'USD',
            fetched_at: '2026-12-28T21:00:00Z',
            source: 'yahoo_finance',
            points: [
              { date: '2026-12-27', close_cents: 19000 },
              { date: '2026-12-28', close_cents: 20000 },
            ],
          },
        },
      }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    const overview = await service.getOverview({
      owner: 'overall',
      period: '1D',
      includeRsu: true,
      asOfDate: '2026-12-28',
    });

    // 100 shares * $200 = $20,000 gross (2,000,000 cents)
    // CA 100%: fed 22% (440,000) + CA 10.23% (204,600) = 644,600 tax -> 1,355,400 after-tax
    assert.equal(overview.rsu_overlay.included, true);
    assert.equal(overview.rsu_overlay.unvested_shares_count, '100');
    assert.equal(overview.rsu_overlay.gross_rsu_value_cents, 2_000_000);
    assert.equal(overview.rsu_overlay.estimated_rsu_tax_cents, 644_600);
    assert.equal(overview.rsu_overlay.after_tax_rsu_value_cents, 1_355_400);
    assert.equal(overview.net_worth_cents, 2_355_400);

    // Trend day 1 uses $190 close: 1,900,000 gross - (418,000 + 194,370 = 612,370 tax) = 1,287,630
    assert.equal(overview.trend[0]?.rsu_after_tax_cents, 1_287_630);
    assert.equal(overview.trend[0]?.net_worth_cents, 2_287_630);
    assert.equal(overview.trend[1]?.rsu_after_tax_cents, 1_355_400);
    assert.equal(overview.trend[1]?.net_worth_cents, 2_355_400);
    assert.equal(overview.delta_cents, 67_770); // RSU price movement ($10 * 100 * 67.77%)
  });

  it('applies -Est. Unpaid Tax uniformly with 0 impact on period delta and apportions by income_share_pct', async () => {
    const db = new FakeDatabase();
    const userAcct = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Alice',
      account_last4: '1111',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    const spouseAcct = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Bob',
      account_last4: '2222',
      owner: 'spouse',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    const jointAcct = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Joint',
      account_last4: '3333',
      owner: 'joint',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });

    await db.upsertWealthBalanceSnapshot({
      account_id: userAcct.id,
      snapshot_date: '2026-12-21',
      balance_cents: 5_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: userAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 5_300_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: spouseAcct.id,
      snapshot_date: '2026-12-21',
      balance_cents: 3_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: spouseAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 3_100_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: jointAcct.id,
      snapshot_date: '2026-12-21',
      balance_cents: 2_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: jointAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 2_000_000,
      source: 'simplefin',
    });

    const taxCalls: {
      taxYear: number;
      opts?: { asOfDate?: string | Date | null; includeProjectedRsus?: boolean };
    }[] = [];
    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 10_000_000,
        withheldYtdCents: 7_500_000,
        directPaymentsCents: 1_500_000, // unpaid = 1,000,000
        userSharePct: '65.00',
        spouseSharePct: '35.00',
        onCall(taxYear, opts) {
          taxCalls.push({ taxYear, opts });
        },
      }),
    });

    const withoutTax = await service.getOverview({
      owner: 'overall',
      period: '1W',
      includeTax: false,
      taxYear: 2026,
      asOfDate: '2026-12-28',
    });
    const withTax = await service.getOverview({
      owner: 'overall',
      period: '1W',
      includeTax: true,
      taxYear: 2026,
      asOfDate: '2026-12-28',
    });

    assert.equal(taxCalls[0]?.taxYear, 2026);
    assert.equal(taxCalls[0]?.opts?.includeProjectedRsus, false);
    assert.equal(withTax.tax_overlay.included, true);
    assert.equal(withTax.tax_overlay.unpaid_tax_cents, 1_000_000);
    assert.equal(withTax.net_worth_cents, withoutTax.net_worth_cents - 1_000_000);
    assert.equal(withTax.delta_cents, withoutTax.delta_cents);
    assert.equal(withTax.delta_pct, withoutTax.delta_pct);

    // Every trend point shifted uniformly by unpaid tax
    for (let i = 0; i < withTax.trend.length; i += 1) {
      assert.equal(
        withTax.trend[i]!.net_worth_cents,
        withoutTax.trend[i]!.net_worth_cents - 1_000_000,
      );
      assert.equal(withTax.trend[i]!.unpaid_tax_cents, 1_000_000);
    }

    // Individual apportionment: user = 65%, spouse = 35%, joint = 0
    assert.equal(withTax.individuals.user.unpaid_tax_cents, 650_000);
    assert.equal(withTax.individuals.spouse.unpaid_tax_cents, 350_000);
    assert.equal(withTax.individuals.joint.unpaid_tax_cents, 0);
    assert.equal(
      withTax.individuals.user.net_worth_cents +
        withTax.individuals.spouse.net_worth_cents +
        withTax.individuals.joint.net_worth_cents,
      withTax.net_worth_cents,
    );
  });

  it('honors holdings/transactions source priority, falls back to holding snapshots, and excludes transfers & trades from cash flow', async () => {
    const db = new FakeDatabase();
    const dualAcct = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Joint Brokerage',
      account_last4: '7777',
      owner: 'joint',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'snaptrade',
      holdings_source_priority: 'snaptrade_first',
      transactions_source_priority: 'snaptrade_first',
    });
    const simplefinOnlyAcct = await db.upsertAccount({
      institution: 'Schwab',
      account_label: 'Private Fund',
      account_last4: '8888',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'simplefin',
      holdings_source_priority: 'snaptrade_first',
      transactions_source_priority: 'snaptrade_first',
    });

    // Dual-linked holdings: SnapTrade wins over SimpleFIN
    await db.upsertWealthHolding({
      account_id: dualAcct.id,
      source: 'snaptrade',
      external_holding_key: 'VTI-ST',
      symbol: 'VTI',
      asset_type: 'etf',
      shares: '10',
      market_price_cents: 30000,
      market_value_cents: 300_000,
      cost_basis_total_cents: 250_000,
    });
    await db.upsertWealthHolding({
      account_id: dualAcct.id,
      source: 'simplefin',
      external_holding_key: 'VTI-SF',
      symbol: 'VTI',
      asset_type: 'etf',
      shares: '10',
      market_price_cents: 30000,
      market_value_cents: 300_000,
    });

    // Non-ticker holding with snapshot fallback
    await db.upsertWealthHolding({
      account_id: simplefinOnlyAcct.id,
      source: 'simplefin',
      external_holding_key: 'PRIV-1',
      symbol: '',
      security_name: 'Private Equity Fund',
      asset_type: 'other',
      shares: '1',
      market_value_cents: 1_050_000,
      cost_basis_total_cents: 1_000_000,
    });
    await db.upsertWealthHoldingSnapshot({
      account_id: simplefinOnlyAcct.id,
      snapshot_date: '2026-11-28',
      holding_key: 'PRIV-1',
      symbol: '',
      shares: '1',
      market_value_cents: 1_000_000,
      cost_basis_total_cents: 1_000_000,
    });

    // Transactions: SnapTrade wins on dualAcct
    await db.upsertWealthTransactions([
      {
        account_id: dualAcct.id,
        provider: 'snaptrade',
        external_tx_id: 'st-div',
        posted_date: '2026-12-20',
        amount_cents: 20_000,
        payee: 'Vanguard Dividend',
        tx_type: 'dividend',
      },
      {
        account_id: dualAcct.id,
        provider: 'snaptrade',
        external_tx_id: 'st-trade',
        posted_date: '2026-12-21',
        amount_cents: -300_000,
        payee: 'Buy VTI',
        tx_type: 'trade',
      },
      // Duplicate on SimpleFIN -> must be excluded because SnapTrade wins
      {
        account_id: dualAcct.id,
        provider: 'simplefin',
        external_tx_id: 'sf-dup-div',
        posted_date: '2026-12-20',
        amount_cents: 20_000,
        payee: 'Vanguard Dividend (Dup)',
        tx_type: 'dividend',
      },
      // SimpleFIN-only account transactions
      {
        account_id: simplefinOnlyAcct.id,
        provider: 'simplefin',
        external_tx_id: 'sf-pay',
        posted_date: '2026-12-15',
        amount_cents: 500_000,
        payee: 'Employer Payroll',
        tx_type: 'income',
      },
      {
        account_id: simplefinOnlyAcct.id,
        provider: 'simplefin',
        external_tx_id: 'sf-int',
        posted_date: '2026-12-16',
        amount_cents: 5_000,
        payee: 'Interest Paid',
        tx_type: 'interest',
      },
      {
        account_id: simplefinOnlyAcct.id,
        provider: 'simplefin',
        external_tx_id: 'sf-exp',
        posted_date: '2026-12-18',
        amount_cents: -120_000,
        payee: 'Grocery Store',
        tx_type: 'expense',
      },
      {
        account_id: simplefinOnlyAcct.id,
        provider: 'simplefin',
        external_tx_id: 'sf-tax',
        posted_date: '2026-12-19',
        amount_cents: -80_000,
        payee: 'IRS Estimated Tax',
        tx_type: 'tax',
      },
      {
        account_id: simplefinOnlyAcct.id,
        provider: 'simplefin',
        external_tx_id: 'sf-xfer',
        posted_date: '2026-12-22',
        amount_cents: -100_000,
        payee: 'Internal Transfer',
        tx_type: 'transfer',
        is_transfer: true,
      },
    ]);

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({
        enabled: true,
        periodReturns: {
          VTI: {
            ticker: 'VTI',
            current_price_cents: 30000,
            currency: 'USD',
            as_of_date: '2026-12-28',
            change_1d_cents: 300,
            change_1d_pct: 1.01,
            change_1w_cents: 900,
            change_1w_pct: 3.09,
            change_1m_cents: 1500,
            change_1m_pct: 5.26,
            change_1y_cents: 4000,
            change_1y_pct: 15.38,
            reference_prices: { '1D': 29700, '1W': 29100, '1M': 28500, '1Y': 26000 },
            source: 'yahoo',
            fetched_at: '2026-12-28T18:00:00Z',
          },
        },
      }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    // Holdings: user + 50% joint
    const holdings = await service.getHoldings({
      owner: 'user',
      includeHalfJoint: true,
      period: '1M',
      sort: 'period',
      asOfDate: '2026-12-28',
    });
    assert.equal(holdings.holdings.length, 2); // No duplicate SimpleFIN VTI
    const vti = holdings.holdings.find((h) => h.symbol === 'VTI');
    assert.ok(vti);
    assert.equal(vti.source, 'snaptrade');
    assert.equal(vti.effective_shares, '5');
    assert.equal(vti.effective_market_value_cents, 150_000);
    assert.equal(vti.period_delta_cents, 7_500); // 5 * 1500
    assert.equal(vti.period_delta_pct, 5.26);
    assert.equal(vti.price_source, 'yahoo');

    const priv = holdings.holdings.find((h) => h.external_holding_key === 'PRIV-1');
    assert.ok(priv);
    assert.equal(priv.price_source, 'snapshot');
    assert.equal(priv.period_delta_cents, 50_000);
    assert.equal(priv.period_delta_pct, 5);
    assert.equal(holdings.total_market_value_cents, 1_200_000);
    assert.equal(holdings.period_delta_cents, 57_500);

    // Transactions: overall — SnapTrade wins on dualAcct, cash flow excludes transfer & trade
    const txRes = await service.getTransactions({
      owner: 'overall',
      period: '1M',
      includeTransfers: false,
      includeTrades: false,
      limit: 10,
      offset: 0,
      asOfDate: '2026-12-28',
    });
    assert.equal(txRes.total_count, 5); // div, pay, int, exp, tax
    assert.equal(txRes.inflows_cents, 525_000); // 500k + 20k + 5k
    assert.equal(txRes.outflows_cents, 200_000); // 120k + 80k
    assert.equal(txRes.net_cash_flow_cents, 325_000);
    assert.equal(
      txRes.transactions.some((t) => t.external_tx_id === 'sf-dup-div'),
      false,
    );

    // Showing transfers/trades in ledger still keeps cash flow totals excluding them
    const txAll = await service.getTransactions({
      owner: 'overall',
      period: '1M',
      includeTransfers: true,
      includeTrades: true,
      asOfDate: '2026-12-28',
    });
    assert.equal(txAll.total_count, 7);
    assert.equal(txAll.inflows_cents, 525_000);
    assert.equal(txAll.outflows_cents, 200_000);
    assert.equal(txAll.net_cash_flow_cents, 325_000);

    // Search filters display rows while keeping cash flow for the scoped period
    const txSearch = await service.getTransactions({
      owner: 'overall',
      period: '1M',
      q: 'grocery',
      asOfDate: '2026-12-28',
    });
    assert.equal(txSearch.total_count, 1);
    assert.equal(txSearch.transactions[0]?.external_tx_id, 'sf-exp');
  });

  it('scopes single-account detail without household overlays and honors simplefin_first/manual_only priorities', async () => {
    const db = new FakeDatabase();
    const acct = await db.upsertAccount({
      institution: 'Vanguard',
      account_label: 'SimpleFIN First Brokerage',
      account_last4: '1234',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'simplefin',
      holdings_source_priority: 'simplefin_first',
      transactions_source_priority: 'manual_only',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acct.id,
      snapshot_date: '2026-12-27',
      balance_cents: 1_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: acct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 1_050_000,
      source: 'simplefin',
    });
    await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'snaptrade',
      external_holding_key: 'ST-ONLY',
      symbol: 'SPY',
      asset_type: 'etf',
      shares: '10',
      market_value_cents: 500_000,
    });
    await db.upsertWealthHolding({
      account_id: acct.id,
      source: 'simplefin',
      external_holding_key: 'SF-WIN',
      symbol: 'VOO',
      asset_type: 'etf',
      shares: '20',
      market_value_cents: 1_050_000,
      cost_basis_total_cents: 900_000,
    });
    await db.upsertWealthTransactions([
      {
        account_id: acct.id,
        provider: 'simplefin',
        external_tx_id: 'sf-old',
        posted_date: '2026-12-28',
        amount_cents: 100_000,
        payee: 'Should Hide',
        tx_type: 'income',
      },
      {
        account_id: acct.id,
        provider: 'manual',
        external_tx_id: 'man-keep',
        posted_date: '2026-12-28',
        amount_cents: 25_000,
        payee: 'Manual Entry',
        tx_type: 'income',
      },
    ]);

    const grant = await db.upsertRsuGrant({
      grant_label: 'G-1',
      ticker: 'GOOG',
      owner: 'user',
      employer: 'Alphabet',
      assumed_share_price_cents: 10000,
    });
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2027-06-01',
      shares: '100',
      status: 'projected',
    });

    let taxCalls = 0;
    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 5_000_000,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
        onCall() {
          taxCalls += 1;
        },
      }),
    });

    // Account Detail ignores household RSU, unpaid tax overlays, and liquid_cash_vs_tax unpaid tax
    const detail = await service.getOverview({
      accountId: acct.id,
      period: '1D',
      includeRsu: true,
      includeTax: true,
      asOfDate: '2026-12-28',
    });
    assert.equal(taxCalls, 0);
    assert.equal(detail.account_id, acct.id);
    assert.equal(detail.include_rsu, false);
    assert.equal(detail.include_tax, false);
    assert.equal(detail.net_worth_cents, 1_050_000);
    assert.equal(detail.delta_cents, 50_000);
    assert.equal(detail.rsu_overlay.after_tax_rsu_value_cents, 0);
    assert.equal(detail.tax_overlay.unpaid_tax_cents, 0);
    assert.equal(detail.liquid_cash_vs_tax.estimated_unpaid_tax_cents, 0);
    assert.equal(
      detail.liquid_cash_vs_tax.net_cash_after_tax_cents,
      detail.liquid_cash_vs_tax.liquid_cash_cents,
    );
    assert.equal(detail.liquid_cash_vs_tax.coverage_ratio, null);
    assert.equal(detail.wrapper_allocation.length, 1);
    assert.equal(detail.wrapper_allocation[0]?.share_pct, 100);

    // Non-zero cash account detail keeps liquid_cash_cents intact with zero unpaid tax & null coverage_ratio
    const checkingAcct = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Alice Checking',
      account_last4: '9001',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: checkingAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 450_000,
      source: 'simplefin',
    });
    const checkingDetail = await service.getOverview({
      accountId: checkingAcct.id,
      period: '1D',
      asOfDate: '2026-12-28',
    });
    assert.equal(taxCalls, 0);
    assert.equal(checkingDetail.liquid_cash_vs_tax.liquid_cash_cents, 450_000);
    assert.equal(checkingDetail.liquid_cash_vs_tax.estimated_unpaid_tax_cents, 0);
    assert.equal(checkingDetail.liquid_cash_vs_tax.net_cash_after_tax_cents, 450_000);
    assert.equal(checkingDetail.liquid_cash_vs_tax.coverage_ratio, null);

    const hRes = await service.getHoldings({
      accountId: acct.id,
      period: '1M',
      sort: 'gain',
      asOfDate: '2026-12-28',
    });
    assert.equal(hRes.holdings.length, 1);
    assert.equal(hRes.holdings[0]?.source, 'simplefin');
    assert.equal(hRes.holdings[0]?.symbol, 'VOO');
    assert.equal(hRes.total_unrealized_gain_cents, 150_000);

    const tRes = await service.getTransactions({
      accountId: acct.id,
      period: '1M',
      asOfDate: '2026-12-28',
    });
    assert.equal(tRes.total_count, 1);
    assert.equal(tRes.transactions[0]?.external_tx_id, 'man-keep');
    assert.equal(tRes.inflows_cents, 25_000);
  });

  it('prevents dual-linked accounts from flipping from snaptrade to simplefin on narrow windows', async () => {
    const db = new FakeDatabase();
    const acct = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Dual Brokerage',
      account_last4: '5555',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'snaptrade',
      transactions_source_priority: 'snaptrade_first',
    });
    await db.upsertWealthTransactions([
      {
        account_id: acct.id,
        provider: 'snaptrade',
        external_tx_id: 'st-60d-ago',
        posted_date: '2026-10-20',
        amount_cents: 50_000,
        payee: 'Old SnapTrade Div',
        tx_type: 'dividend',
      },
      {
        account_id: acct.id,
        provider: 'simplefin',
        external_tx_id: 'sf-recent',
        posted_date: '2026-12-27',
        amount_cents: 50_000,
        payee: 'Recent SimpleFIN Row',
        tx_type: 'dividend',
      },
    ]);

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    const tx1w = await service.getTransactions({
      accountId: acct.id,
      period: '1W',
      asOfDate: '2026-12-28',
    });
    assert.equal(tx1w.total_count, 0);
    assert.equal(tx1w.inflows_cents, 0);
  });

  it('includes non-USD holdings with native currency in household getHoldings while excluding them from USD totals', async () => {
    const db = new FakeDatabase();
    const usdAcct = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'US Brokerage',
      account_last4: '1111',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      currency: 'USD',
      source_kind: 'snaptrade',
    });
    const cadAcct = await db.upsertAccount({
      institution: 'TD Canada',
      account_label: 'CAD Brokerage',
      account_last4: '2222',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      currency: 'CAD',
      source_kind: 'simplefin',
    });

    await db.upsertWealthHolding({
      account_id: usdAcct.id,
      source: 'snaptrade',
      external_holding_key: 'US-VTI',
      symbol: 'VTI',
      asset_type: 'etf',
      currency: 'USD',
      shares: '10',
      market_price_cents: 30_000,
      market_value_cents: 300_000,
      cost_basis_total_cents: 250_000,
    });
    await db.upsertWealthHolding({
      account_id: cadAcct.id,
      source: 'simplefin',
      external_holding_key: 'CA-XIU',
      symbol: 'XIU',
      asset_type: 'etf',
      currency: 'CAD',
      shares: '100',
      market_price_cents: 4_000,
      market_value_cents: 400_000,
      cost_basis_total_cents: 300_000,
      cost_basis_needs_review: true,
    });
    await db.upsertWealthHoldingSnapshot({
      account_id: cadAcct.id,
      snapshot_date: '2026-11-28',
      holding_key: 'CA-XIU',
      symbol: 'XIU',
      shares: '100',
      market_value_cents: 350_000,
      cost_basis_total_cents: 300_000,
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({
        enabled: true,
        periodReturns: {
          VTI: {
            ticker: 'VTI',
            current_price_cents: 30_000,
            currency: 'USD',
            as_of_date: '2026-12-28',
            change_1d_cents: 100,
            change_1d_pct: 0.33,
            change_1w_cents: 500,
            change_1w_pct: 1.69,
            change_1m_cents: 1_000,
            change_1m_pct: 3.45,
            change_1y_cents: 3_000,
            change_1y_pct: 11.11,
            reference_prices: { '1D': 29_900, '1W': 29_500, '1M': 29_000, '1Y': 27_000 },
            source: 'yahoo',
            fetched_at: '2026-12-28T18:00:00Z',
          },
        },
      }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    const res = await service.getHoldings({
      owner: 'overall',
      period: '1M',
      asOfDate: '2026-12-28',
    });

    assert.equal(res.holdings.length, 2);
    assert.equal(res.non_usd_excluded_count, 1);
    assert.equal(res.needs_review_count, 1);

    const cadRow = res.holdings.find((h) => h.symbol === 'XIU');
    assert.ok(cadRow);
    assert.equal(cadRow.currency, 'CAD');
    assert.equal(cadRow.effective_market_value_cents, 400_000);
    assert.equal(cadRow.price_source, 'snapshot');
    assert.equal(cadRow.period_delta_cents, 50_000);

    // USD summary totals must exclude the CAD holding completely
    assert.equal(res.total_market_value_cents, 300_000);
    assert.equal(res.total_cost_basis_cents, 250_000);
    assert.equal(res.total_unrealized_gain_cents, 50_000);
    assert.equal(res.period_delta_cents, 10_000);
  });

  it('does not count newly connected accounts entire balance as 1D/1W/1M/1Y gains or losses', async () => {
    const db = new FakeDatabase();
    const existingChecking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Alice Checking',
      account_last4: '1111',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    const newBrokerage = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Alice New Brokerage',
      account_last4: '2222',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'snaptrade',
    });
    const newMortgage = await db.upsertAccount({
      institution: 'Wells Fargo',
      account_label: 'Joint Mortgage',
      account_last4: '3333',
      owner: 'joint',
      tax_wrapper: 'loan_mortgage',
      account_kind: 'liability',
      account_subtype: 'mortgage',
      source_kind: 'simplefin',
    });

    // Existing account has full history across 1M / 1W / 1D
    await db.upsertWealthBalanceSnapshot({
      account_id: existingChecking.id,
      snapshot_date: '2026-11-28',
      balance_cents: 1_000_000, // $10,000
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: existingChecking.id,
      snapshot_date: '2026-12-21',
      balance_cents: 1_050_000, // $10,500
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: existingChecking.id,
      snapshot_date: '2026-12-27',
      balance_cents: 1_100_000, // $11,000
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: existingChecking.id,
      snapshot_date: '2026-12-28',
      balance_cents: 1_120_000, // $11,200
      source: 'simplefin',
    });

    // Newly connected today with only today's snapshot
    await db.upsertWealthBalanceSnapshot({
      account_id: newBrokerage.id,
      snapshot_date: '2026-12-28',
      balance_cents: 50_000_000, // $500,000
      source: 'snaptrade',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: newMortgage.id,
      snapshot_date: '2026-12-28',
      balance_cents: -20_000_000, // -$200,000
      source: 'simplefin',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    const expectedByPeriod = [
      { period: '1D' as const, deltaCents: 20_000 },
      { period: '1W' as const, deltaCents: 70_000 },
      { period: '1M' as const, deltaCents: 120_000 },
      { period: '1Y' as const, deltaCents: 120_000 },
    ];

    for (const { period, deltaCents } of expectedByPeriod) {
      const overview = await service.getOverview({
        owner: 'overall',
        period,
        asOfDate: '2026-12-28',
      });

      assert.equal(overview.net_worth_cents, 31_120_000, `${period} net worth`);
      assert.equal(overview.delta_cents, deltaCents, `${period} overall delta`);
      assert.equal(overview.individuals.user.delta_cents, deltaCents, `${period} user delta`);
      assert.equal(overview.individuals.joint.delta_cents, 0, `${period} joint delta`);
      assert.equal(
        overview.trend.at(-1)!.net_worth_cents - overview.trend[0]!.net_worth_cents,
        deltaCents,
        `${period} trend start-to-end matches delta`,
      );
      // Assets & liabilities stay smooth before the new accounts' first snapshot date
      assert.equal(
        overview.trend[0]!.liabilities_cents,
        -20_000_000,
        `${period} baseline liabilities`,
      );
    }
  });

  it('reports zero change on initial connect when accounts have staggered provider balance dates', async () => {
    const db = new FakeDatabase();
    const staleSimplefin = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Stale Bank',
      account_last4: '4444',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    const freshSnaptrade = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fresh Brokerage',
      account_last4: '5555',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'snaptrade',
    });

    // Day-1 connect: SimpleFIN bank balance-date was 2 days ago, SnapTrade is today
    await db.upsertWealthBalanceSnapshot({
      account_id: staleSimplefin.id,
      snapshot_date: '2026-12-26',
      balance_cents: 1_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: freshSnaptrade.id,
      snapshot_date: '2026-12-28',
      balance_cents: 75_000_000,
      source: 'snaptrade',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    for (const period of ['1D', '1W', '1M', '1Y'] as const) {
      const overview = await service.getOverview({
        owner: 'overall',
        period,
        asOfDate: '2026-12-28',
      });
      assert.equal(overview.net_worth_cents, 76_000_000, `${period} net worth`);
      assert.equal(overview.delta_cents, 0, `${period} delta must be 0 on initial connect`);
      assert.equal(overview.delta_pct, 0, `${period} delta_pct must be 0 on initial connect`);
      for (const pt of overview.trend) {
        assert.equal(pt.net_worth_cents, 76_000_000, `${period} flat trend on ${pt.date}`);
      }
    }
  });

  it('includes only real observed post-connect gains for accounts added mid-window', async () => {
    const db = new FakeDatabase();
    const oldAcct = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Existing Checking',
      account_last4: '6666',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'checking',
      source_kind: 'simplefin',
    });
    const midWindowAcct = await db.upsertAccount({
      institution: 'Schwab',
      account_label: 'Mid-Window Brokerage',
      account_last4: '7777',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      account_subtype: 'brokerage',
      source_kind: 'snaptrade',
    });

    // Old account grew +$2,000 over 1M (Nov 28 -> Dec 28)
    await db.upsertWealthBalanceSnapshot({
      account_id: oldAcct.id,
      snapshot_date: '2026-11-28',
      balance_cents: 1_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: oldAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 1_200_000,
      source: 'simplefin',
    });

    // Mid-window account connected on Dec 26 at $500k and grew +$5k by Dec 28
    await db.upsertWealthBalanceSnapshot({
      account_id: midWindowAcct.id,
      snapshot_date: '2026-12-26',
      balance_cents: 50_000_000,
      source: 'snaptrade',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: midWindowAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 50_500_000,
      source: 'snaptrade',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    const overview1m = await service.getOverview({
      owner: 'overall',
      period: '1M',
      asOfDate: '2026-12-28',
    });
    // Real combined change = +$2,000 + $5,000 = +$7,000 (never +$507,000)
    assert.equal(overview1m.delta_cents, 700_000);
    assert.equal(overview1m.trend[0]?.net_worth_cents, 51_000_000);
    assert.equal(overview1m.trend.at(-1)?.net_worth_cents, 51_700_000);

    // Aggregate delta equals the sum of individual account deltas
    const sumAccountDeltas = overview1m.accounts.reduce(
      (sum, item) => sum + (item.delta_cents ?? 0),
      0,
    );
    assert.equal(overview1m.delta_cents, sumAccountDeltas);
  });

  it('resolves rsu_balance_mode=available_only at read time across historical snapshots without cliffs and warns on RSU double-count', async () => {
    const db = new FakeDatabase();
    const swAcct = await db.upsertAccount({
      institution: 'Shareworks by Morgan Stanley',
      account_label: 'Shareworks Equity Plan',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'equity_plan',
      rsu_balance_mode: 'available_only',
      source_kind: 'simplefin',
      disambiguator: 'simplefin:sw-bundled',
    });
    const unvestedAcct = await db.upsertAccount({
      institution: 'Shareworks by Morgan Stanley',
      account_label: 'Shareworks Unvested RSUs',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'rsu_vesting',
      rsu_balance_mode: 'exclude_unvested',
      include_in_net_worth: false,
      source_kind: 'simplefin',
      disambiguator: 'simplefin:sw-unv',
    });

    // Historical snapshots store raw total balance ($240k -> $250k) and available/vested ($60k -> $65k)
    await db.upsertWealthBalanceSnapshot({
      account_id: swAcct.id,
      snapshot_date: '2026-12-01',
      balance_cents: 24_000_000,
      available_balance_cents: 6_000_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: swAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 25_000_000,
      available_balance_cents: 6_500_000,
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: unvestedAcct.id,
      snapshot_date: '2026-12-28',
      balance_cents: 17_500_000,
      available_balance_cents: 0,
      source: 'simplefin',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 0,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    const ov = await service.getOverview({
      owner: 'overall',
      period: '1M',
      asOfDate: '2026-12-28',
    });
    // Read-time resolution: $60k -> $65k (+$5k delta, NO bogus -$175k crash cliff!)
    assert.equal(ov.net_worth_cents, 6_500_000);
    assert.equal(ov.delta_cents, 500_000);
    assert.equal(ov.rsu_double_count_warning, null);

    const swItem = ov.accounts.find((a) => a.account.id === swAcct.id);
    assert.equal(swItem?.balance_cents, 6_500_000);
    assert.equal(swItem?.raw_balance_cents, 25_000_000);
    assert.equal(swItem?.unvested_excluded_cents, 18_500_000);

    const unvItem = ov.accounts.find((a) => a.account.id === unvestedAcct.id);
    assert.equal(unvItem?.unvested_excluded_cents, 17_500_000);

    // Switching mode to full_balance immediately reflects full $240k -> $250k reversibly
    await db.updateAccount(swAcct.id, { rsu_balance_mode: 'full_balance' });
    const ovFull = await service.getOverview({
      owner: 'overall',
      period: '1M',
      asOfDate: '2026-12-28',
    });
    assert.equal(ovFull.net_worth_cents, 25_000_000);
    assert.equal(ovFull.delta_cents, 1_000_000);

    // Force-including an rsu_vesting account while includeRsu=true raises double-count warning
    await db.updateAccount(unvestedAcct.id, { include_in_net_worth: true });
    const ovWarn = await service.getOverview({
      owner: 'overall',
      period: '1M',
      includeRsu: true,
      asOfDate: '2026-12-28',
    });
    assert.match(ovWarn.rsu_double_count_warning ?? '', /double-count/i);
  });

  it('computes exact additive wealth_buckets (Accessible + Retirement === Total) and filters overview & holdings by wealthScope', async () => {
    const db = new FakeDatabase();
    const checking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Checking',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'checking',
      source_kind: 'simplefin',
      disambiguator: 'sf:chk',
    });
    const brokerage = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Taxable Brokerage',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'brokerage',
      source_kind: 'snaptrade',
      disambiguator: 'st:brk',
    });
    const card = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Sapphire Card',
      owner: 'user',
      tax_wrapper: 'credit_card',
      account_kind: 'liability',
      account_subtype: 'credit_card',
      source_kind: 'simplefin',
      disambiguator: 'sf:cc',
    });
    const k401 = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: '401(k)',
      owner: 'user',
      tax_wrapper: 'tax_deferred_401k_ira',
      account_subtype: 'retirement',
      source_kind: 'simplefin',
      disambiguator: 'sf:401k',
    });
    const home = await db.upsertAccount({
      institution: 'Manual',
      account_label: 'Primary Home',
      owner: 'user',
      tax_wrapper: 'real_estate',
      account_subtype: 'real_estate',
      source_kind: 'manual',
      disambiguator: 'manual:home',
    });
    const mortgage = await db.upsertAccount({
      institution: 'Manual',
      account_label: 'Mortgage',
      owner: 'user',
      tax_wrapper: 'loan_mortgage',
      account_kind: 'liability',
      account_subtype: 'mortgage',
      source_kind: 'manual',
      disambiguator: 'manual:mtg',
    });

    for (const [acct, bal] of [
      [checking, 10_000_000], // $100k
      [brokerage, 25_000_000], // $250k
      [card, -1_000_000], // -$10k
      [k401, 40_000_000], // $400k
      [home, 80_000_000], // $800k
      [mortgage, -60_000_000], // -$600k
    ] as const) {
      await db.upsertWealthBalanceSnapshot({
        account_id: acct.id,
        snapshot_date: '2026-12-28',
        balance_cents: bal,
        source: acct.source_kind === 'manual' ? 'manual' : 'simplefin',
      });
    }

    await db.upsertWealthHolding({
      account_id: brokerage.id,
      source: 'snaptrade',
      external_holding_key: 'brk-vti',
      symbol: 'VTI',
      shares: '100',
      market_value_cents: 25_000_000,
    });
    await db.upsertWealthHolding({
      account_id: k401.id,
      source: 'simplefin',
      external_holding_key: '401k-fxaix',
      symbol: 'FXAIX',
      shares: '200',
      market_value_cents: 40_000_000,
    });

    const grant = await db.upsertRsuGrant({
      grant_label: 'G1',
      ticker: 'ACME',
      owner: 'user',
      assumed_share_price_cents: 10_000,
    });
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2027-06-15',
      shares: '1000',
      status: 'projected',
    });

    const service = new WealthAnalyticsService({
      db,
      stockPriceService: createStubStockService({ enabled: false }),
      taxSummaryService: createStubTaxSummaryService({
        annualAccruedTaxCents: 2_000_000,
        withheldYtdCents: 0,
        directPaymentsCents: 0,
        userSharePct: '100.00',
        spouseSharePct: '0.00',
      }),
    });

    // Default: deduct_cards_from_accessible = true
    const ovTotal = await service.getOverview({
      owner: 'overall',
      period: '1M',
      asOfDate: '2026-12-28',
    });
    assert.ok(ovTotal.wealth_buckets);
    assert.equal(ovTotal.wealth_buckets.accessible.cash_cents, 10_000_000);
    assert.equal(ovTotal.wealth_buckets.accessible.taxable_investments_cents, 25_000_000);
    assert.equal(ovTotal.wealth_buckets.accessible.short_term_debt_cents, -1_000_000);
    assert.equal(ovTotal.wealth_buckets.accessible.net_worth_cents, 34_000_000);
    assert.equal(ovTotal.wealth_buckets.retirement_long_term.net_worth_cents, 60_000_000);
    assert.equal(
      ovTotal.wealth_buckets.accessible.net_worth_cents +
        ovTotal.wealth_buckets.retirement_long_term.net_worth_cents,
      ovTotal.wealth_buckets.total.net_worth_cents,
    );

    // deduct_cards_from_accessible = false still preserves exact additive invariant
    const ovNoCards = await service.getOverview({
      owner: 'overall',
      period: '1M',
      deductCardsFromAccessible: false,
      asOfDate: '2026-12-28',
    });
    assert.equal(ovNoCards.wealth_buckets?.accessible.net_worth_cents, 35_000_000);
    assert.equal(ovNoCards.wealth_buckets?.retirement_long_term.net_worth_cents, 59_000_000);
    assert.equal(
      (ovNoCards.wealth_buckets?.accessible.net_worth_cents ?? 0) +
        (ovNoCards.wealth_buckets?.retirement_long_term.net_worth_cents ?? 0),
      ovNoCards.wealth_buckets?.total.net_worth_cents,
    );

    // Accessible scope suppresses includeRsu overlay, applies includeTax overlay, and filters holdings
    const ovAcc = await service.getOverview({
      owner: 'overall',
      period: '1M',
      wealthScope: 'accessible',
      includeRsu: true,
      includeTax: true,
      asOfDate: '2026-12-28',
    });
    assert.equal(ovAcc.wealth_scope, 'accessible');
    assert.equal(ovAcc.include_rsu, false);
    assert.equal(ovAcc.include_tax, true);
    assert.equal(ovAcc.net_worth_cents, 34_000_000 - 2_000_000);

    const accHoldings = await service.getHoldings({
      owner: 'overall',
      period: '1M',
      wealthScope: 'accessible',
      asOfDate: '2026-12-28',
    });
    assert.equal(accHoldings.holdings.length, 1);
    assert.equal(accHoldings.holdings[0]?.symbol, 'VTI');

    const retHoldings = await service.getHoldings({
      owner: 'overall',
      period: '1M',
      wealthScope: 'retirement',
      asOfDate: '2026-12-28',
    });
    assert.equal(retHoldings.holdings.length, 1);
    assert.equal(retHoldings.holdings[0]?.symbol, 'FXAIX');
  });
});
