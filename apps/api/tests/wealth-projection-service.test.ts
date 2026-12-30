import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeWealthProjectionSeries, type StockPriceServicePort } from '@w2fu/shared';
import { WealthProjectionService } from '../src/wealth/wealth-projection-service.js';
import { FakeDatabase } from './helpers/fake-db.js';

function createStubStockService(quotes: Record<string, number>): StockPriceServicePort {
  return {
    enabled: true,
    async getCachedQuotes(tickers?: string[]) {
      const out: Record<
        string,
        {
          ticker: string;
          price_cents: number;
          previous_close_cents: number | null;
          currency: string;
          market_time: string | null;
          fetched_at: string;
          source: string;
        }
      > = {};
      for (const t of tickers ?? Object.keys(quotes)) {
        const px = quotes[t];
        if (px !== undefined) {
          out[t] = {
            ticker: t,
            price_cents: px,
            previous_close_cents: px,
            currency: 'USD',
            market_time: null,
            fetched_at: '2026-12-30T12:00:00Z',
            source: 'yahoo',
          };
        }
      }
      return out;
    },
    async fetchQuote() {
      throw new Error('not implemented');
    },
    async refreshQuotes() {
      return { quotes: {}, errors: [] };
    },
  };
}

describe('computeWealthProjectionSeries (shared math)', () => {
  it('compounds investable accessible and retirement buckets while keeping real estate flat and draining unvested RSUs', () => {
    const res = computeWealthProjectionSeries({
      asOfDate: '2026-12-30',
      horizonYears: 4,
      startingAccessibleCents: 30_000_000, // $300k
      startingRetirementInvestableCents: 20_000_000, // $200k
      startingRealEstateOtherNetCents: 10_000_000, // $100k flat
      annualNetPaycheckCents: 12_000_000, // $120k
      annualRetirementContribCents: 2_000_000, // $20k
      rsuPriceMultiplierPct: 100,
      expectedAnnualReturnPct: 10,
      salaryGrowthPct: 0,
      expenseMode: 'custom',
      monthlyExpenseCents: 500_000, // $60k/yr
      rsuScheduleBase: [
        {
          year_index: 1,
          label: 'Year 1 (2027)',
          period_start: '2026-12-30',
          period_end: '2027-12-30',
          gross_cents: 10_000_000,
          estimated_tax_cents: 3_200_000,
          after_tax_cents: 6_800_000,
          shares_count: '100',
        },
        {
          year_index: 2,
          label: 'Year 2 (2028)',
          period_start: '2027-12-30',
          period_end: '2028-12-30',
          gross_cents: 10_000_000,
          estimated_tax_cents: 3_200_000,
          after_tax_cents: 6_800_000,
          shares_count: '100',
        },
        {
          year_index: 3,
          label: 'Year 3 (2029)',
          period_start: '2028-12-30',
          period_end: '2029-12-30',
          gross_cents: 0,
          estimated_tax_cents: 0,
          after_tax_cents: 0,
          shares_count: '0',
        },
        {
          year_index: 4,
          label: 'Year 4 (2030)',
          period_start: '2029-12-30',
          period_end: '2030-12-30',
          gross_cents: 0,
          estimated_tax_cents: 0,
          after_tax_cents: 0,
          shares_count: '0',
        },
      ],
      rsuBeyondHorizonAfterTaxCents: 1_000_000,
    });

    assert.equal(res.points.length, 5);
    assert.equal(res.startingUnvestedRsuAfterTaxCents, 14_600_000);
    assert.equal(res.hasCashFlowDeficit, false);

    const y0 = res.points[0]!;
    assert.equal(y0.total_end_cents, 60_000_000);
    assert.equal(y0.remaining_unvested_rsu_after_tax_cents, 14_600_000);

    const y1 = res.points[1]!;
    // Accessible flow = $120k + $68k - $60k = $128k; mid-year base = $300k + $64k = $364k; 10% growth = $36.4k
    assert.equal(y1.accessible_growth_cents, 3_640_000);
    assert.equal(y1.accessible_end_cents, 30_000_000 + 12_800_000 + 3_640_000);
    // Retirement investable: $200k + $20k + 10% of $210k ($21k) = $241k; Real Estate stays flat $100k
    assert.equal(y1.retirement_investable_end_cents, 24_100_000);
    assert.equal(y1.real_estate_other_end_cents, 10_000_000);
    assert.equal(y1.remaining_unvested_rsu_after_tax_cents, 7_800_000);

    // Year 4 ends with only beyond-horizon RSUs remaining
    const y4 = res.points[4]!;
    assert.equal(y4.remaining_unvested_rsu_after_tax_cents, 1_000_000);
    assert.equal(y4.real_estate_other_end_cents, 10_000_000);
  });

  it('flags hasCashFlowDeficit when expenses drive accessible wealth below zero', () => {
    const res = computeWealthProjectionSeries({
      asOfDate: '2026-12-30',
      horizonYears: 4,
      startingAccessibleCents: 1_000_000,
      startingRetirementInvestableCents: 0,
      startingRealEstateOtherNetCents: 0,
      annualNetPaycheckCents: 2_000_000,
      annualRetirementContribCents: 0,
      rsuPriceMultiplierPct: 100,
      expectedAnnualReturnPct: 5,
      salaryGrowthPct: 0,
      expenseMode: 'custom',
      monthlyExpenseCents: 500_000, // $60k/yr > $20k income
      rsuScheduleBase: [],
      rsuBeyondHorizonAfterTaxCents: 0,
    });
    assert.equal(res.hasCashFlowDeficit, true);
    assert.ok(res.points[1]!.accessible_end_cents < 0);
  });
});

describe('WealthProjectionService', () => {
  it('auto-seeds starting balances (respecting available_only), payslip net paychecks + capped 401k/Roth 401k, multi-year RSUs, and historical expenses', async () => {
    const db = new FakeDatabase();

    // 1. Accounts: Shareworks bundled (available_only), Checking, 401(k), Home
    const checking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Checking',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'checking',
      source_kind: 'simplefin',
      disambiguator: 'sf:chk',
    });
    const sw = await db.upsertAccount({
      institution: 'Shareworks',
      account_label: 'Shareworks Plan',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'equity_plan',
      rsu_balance_mode: 'available_only',
      source_kind: 'simplefin',
      disambiguator: 'sf:sw',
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
      account_label: 'Home Equity',
      owner: 'user',
      tax_wrapper: 'real_estate',
      account_subtype: 'real_estate',
      source_kind: 'manual',
      disambiguator: 'manual:home',
    });

    await db.upsertWealthBalanceSnapshot({
      account_id: checking.id,
      snapshot_date: '2026-12-28',
      balance_cents: 10_000_000, // $100k
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: sw.id,
      snapshot_date: '2026-12-28',
      balance_cents: 24_000_000, // $240k raw
      available_balance_cents: 6_000_000, // $60k vested
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: k401.id,
      snapshot_date: '2026-12-28',
      balance_cents: 30_000_000, // $300k
      source: 'simplefin',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: home.id,
      snapshot_date: '2026-12-28',
      balance_cents: 15_000_000, // $150k
      source: 'manual',
    });

    // 2. Payslip baseline (front-loaded 401k + Roth 401k in Jan/Feb -> must cap at $23.5k!)
    const payDoc = await db.upsertDocument({
      sha256: 'a'.repeat(64),
      original_filename: 'payslip_2026_02.pdf',
      cache_filename: 'payslip_2026_02.pdf',
      size_bytes: 1024,
      tax_year: 2026,
      source: 'ui_upload',
    });
    await db.saveDocumentParse(payDoc.id, {
      docOwner: 'user',
      docCategory: 'payslip',
      institution: 'Workday',
      parserName: 'workday',
      parserVersion: '1',
      parseStatus: 'parsed',
      parseMetadataJson: { pay_frequency: 'semi_monthly' },
      taxYear: 2026,
    });
    await db.replaceDocumentLineItems(payDoc.id, [
      {
        tax_year: 2026,
        category: 'wage_regular',
        label: 'Regular Salary',
        amount_cents: 1_000_000, // $10k per semi-monthly check = $240k/yr
        owner: 'user',
        jurisdiction: 'FED',
        amount_scope: 'period',
        pay_period_start: '2026-02-01',
        pay_period_end: '2026-02-15',
        statement_date: '2026-02-15',
      },
      {
        tax_year: 2026,
        category: 'pretax_401k',
        label: '401(k) Pre-Tax',
        amount_cents: 300_000, // $3k/check * 24 = $72k -> capped at $23.5k!
        owner: 'user',
        jurisdiction: 'FED',
        amount_scope: 'period',
        pay_period_end: '2026-02-15',
      },
      {
        tax_year: 2026,
        category: 'posttax_deduction',
        label: 'Roth 401(k) After-Tax',
        amount_cents: 100_000,
        owner: 'user',
        jurisdiction: 'FED',
        amount_scope: 'period',
        pay_period_end: '2026-02-15',
      },
      {
        tax_year: 2026,
        category: 'pretax_hsa',
        label: 'HSA Employee',
        amount_cents: 20_000,
        owner: 'user',
        jurisdiction: 'FED',
        amount_scope: 'period',
        pay_period_end: '2026-02-15',
      },
    ]);

    // 3. Multi-year RSU grant (Y1, Y2, and Y5 beyond horizon)
    const grant = await db.upsertRsuGrant({
      grant_label: 'G-2025',
      ticker: 'GOOG',
      owner: 'user',
      assumed_share_price_cents: 15_000,
      ca_allocation_pct: '100',
      ny_allocation_pct: '0',
    });
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2027-05-15',
      shares: '200',
      status: 'projected',
    });
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2028-05-15',
      shares: '100',
      status: 'projected',
    });
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2031-05-15',
      shares: '50',
      status: 'projected',
    });

    // 4. Historical outflows over 91 days (excluding transfer, trade, and tax!)
    await db.upsertWealthTransactions([
      {
        account_id: checking.id,
        provider: 'simplefin',
        external_tx_id: 'exp-1',
        posted_date: '2026-09-30',
        amount_cents: -450_000,
        payee: 'Rent',
        tx_type: 'expense',
      },
      {
        account_id: checking.id,
        provider: 'simplefin',
        external_tx_id: 'exp-2',
        posted_date: '2026-11-15',
        amount_cents: -450_000,
        payee: 'Rent',
        tx_type: 'expense',
      },
      {
        account_id: checking.id,
        provider: 'simplefin',
        external_tx_id: 'exp-3',
        posted_date: '2026-12-29',
        amount_cents: -900_000,
        payee: 'Living',
        tx_type: 'expense',
      },
      {
        account_id: checking.id,
        provider: 'simplefin',
        external_tx_id: 'tax-ignored',
        posted_date: '2026-11-20',
        amount_cents: -500_000,
        payee: 'IRS',
        tx_type: 'tax',
      },
      {
        account_id: checking.id,
        provider: 'simplefin',
        external_tx_id: 'xfer-ignored',
        posted_date: '2026-12-01',
        amount_cents: -1_000_000,
        payee: 'Transfer',
        tx_type: 'transfer',
        is_transfer: true,
      },
    ]);

    const service = new WealthProjectionService({
      db,
      stockPriceService: createStubStockService({ GOOG: 20_000 }), // $200 live price
    });

    const proj = await service.getProjection({
      owner: 'overall',
      horizonYears: 4,
      asOfDate: '2026-12-30',
    });

    // Starting accessible uses $100k checking + $60k Shareworks vested (NOT $240k raw!)
    assert.equal(proj.starting.accessible_cents, 16_000_000);
    assert.equal(proj.starting.retirement_investable_cents, 30_000_000);
    assert.equal(proj.starting.real_estate_other_net_cents, 15_000_000);
    assert.equal(proj.starting.total_cents, 61_000_000);

    // Paycheck provenance found 2026 payslip, capped 401(k) at $23.5k + HSA $4.8k = $28.3k
    assert.equal(proj.paycheck_provenance.has_data, true);
    assert.equal(proj.paycheck_provenance.source_tax_year, 2026);
    assert.equal(
      proj.paycheck_provenance.auto_annual_retirement_contrib_cents,
      2_350_000 + 480_000,
    );
    assert.ok(proj.paycheck_provenance.auto_annual_net_paycheck_cents > 10_000_000);
    assert.ok(proj.paycheck_provenance.auto_annual_net_paycheck_cents < 20_000_000);

    // RSU schedule uses live $200 price: Y1 = 200*$200 = $40k gross, after 32.23% tax = $27,108
    assert.equal(proj.rsu_schedule_base[0]?.gross_cents, 4_000_000);
    assert.equal(proj.rsu_schedule_base[0]?.after_tax_cents, 4_000_000 - (880_000 + 409_200));
    assert.equal(proj.rsu_schedule_base[1]?.gross_cents, 2_000_000);
    assert.ok(proj.rsu_beyond_horizon_after_tax_cents > 0);

    // Historical expenses: $18,000 over 92 days -> ~$5,955/mo (confidence: high), tax & transfer excluded
    assert.equal(proj.expense_provenance.has_history, true);
    assert.equal(proj.expense_provenance.confidence, 'high');
    assert.equal(proj.expense_provenance.transaction_count, 3);
    assert.equal(proj.assumptions.expense_mode, 'history');
    assert.ok(
      proj.expense_provenance.estimated_monthly_expense_cents > 550_000 &&
        proj.expense_provenance.estimated_monthly_expense_cents < 650_000,
    );

    assert.equal(proj.points.length, 5);
    assert.ok(proj.points[4]!.total_end_cents > proj.starting.total_cents);
  });

  it('defaults expense_mode to off when transaction span is under 14 days', async () => {
    const db = new FakeDatabase();
    const checking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Checking',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'checking',
      source_kind: 'simplefin',
      disambiguator: 'sf:short',
    });
    await db.upsertWealthTransactions([
      {
        account_id: checking.id,
        provider: 'simplefin',
        external_tx_id: 's-1',
        posted_date: '2026-12-25',
        amount_cents: -200_000,
        payee: 'Store',
        tx_type: 'expense',
      },
      {
        account_id: checking.id,
        provider: 'simplefin',
        external_tx_id: 's-2',
        posted_date: '2026-12-29',
        amount_cents: -100_000,
        payee: 'Store',
        tx_type: 'expense',
      },
    ]);

    const service = new WealthProjectionService({ db });
    const proj = await service.getProjection({ asOfDate: '2026-12-30' });
    assert.equal(proj.expense_provenance.has_history, false);
    assert.equal(proj.expense_provenance.confidence, 'none');
    assert.equal(proj.assumptions.expense_mode, 'off');
    assert.equal(proj.assumptions.monthly_expense_cents, 0);
  });
});
