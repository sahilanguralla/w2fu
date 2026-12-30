import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { decryptSecret, parseEncryptionKey } from '../src/crypto-secrets.js';
import {
  SimpleFinTimeoutError,
  SimpleFinUpstreamError,
  SimpleFinValidationError,
  type SimpleFinAccountPayload,
  type SimpleFinFetchResult,
} from '../src/wealth/simplefin-client.js';
import {
  SnapTradeUpstreamError,
  type SnapTradeAccountPayload,
  type SnapTradeActivityPayload,
  type SnapTradeBalancePayload,
  type SnapTradePositionPayload,
} from '../src/wealth/snaptrade-client.js';
import {
  SIMPLEFIN_DAILY_REQUEST_LIMIT,
  WealthSyncError,
  WealthSyncService,
  inferAccountClassification,
  inferAccountClassificationWithRsu,
  normalizeInstitutionKey,
  normalizeSimpleFinCostBasis,
  type SimpleFinClientLike,
  type SnapTradeClientLike,
} from '../src/wealth/wealth-sync-service.js';
import { FakeDatabase } from './helpers/fake-db.js';

const TEST_KEY_HEX = randomBytes(32).toString('hex');
const TEST_KEY_BUF = parseEncryptionKey(TEST_KEY_HEX);

class FakeSimpleFinClient implements SimpleFinClientLike {
  claimResult = 'https://user123:pass456@bridge.simplefin.org/simplefin';

  claimError: Error | null = null;

  fetchResult: SimpleFinFetchResult = { errors: [], accounts: [] };

  fetchError: Error | null = null;

  claimCalls: string[] = [];

  fetchCalls: {
    accessUrl: string;
    opts?: { startDateUnix?: number; includePending?: boolean; balancesOnly?: boolean };
  }[] = [];

  onFetch:
    | ((opts?: {
        startDateUnix?: number;
        includePending?: boolean;
        balancesOnly?: boolean;
      }) => Promise<SimpleFinFetchResult | void>)
    | null = null;

  async claimSetupToken(setupToken: string): Promise<string> {
    this.claimCalls.push(setupToken);
    if (this.claimError) throw this.claimError;
    return this.claimResult;
  }

  async fetchAccounts(
    accessUrl: string,
    opts?: { startDateUnix?: number; includePending?: boolean; balancesOnly?: boolean },
  ): Promise<SimpleFinFetchResult> {
    this.fetchCalls.push({ accessUrl, opts });
    if (this.onFetch) {
      const override = await this.onFetch(opts);
      if (override) return override;
    }
    if (this.fetchError) throw this.fetchError;
    return this.fetchResult;
  }
}

class FakeSnapTradeClient implements SnapTradeClientLike {
  registerCalls: string[] = [];

  portalCalls: {
    userId: string | null | undefined;
    userSecret: string | null | undefined;
    customRedirect?: string;
  }[] = [];

  listCalls: { userId: string | null | undefined; userSecret: string | null | undefined }[] = [];

  balanceCalls: {
    userId: string | null | undefined;
    userSecret: string | null | undefined;
    accountId: string;
  }[] = [];

  positionCalls: {
    userId: string | null | undefined;
    userSecret: string | null | undefined;
    accountId: string;
  }[] = [];

  activityCalls: {
    userId: string | null | undefined;
    userSecret: string | null | undefined;
    accountId: string;
  }[] = [];

  deleteCalls: string[] = [];

  accounts: SnapTradeAccountPayload[] = [];

  balancesByAccount = new Map<string, SnapTradeBalancePayload[]>();

  positionsByAccount = new Map<string, SnapTradePositionPayload[]>();

  activitiesByAccount = new Map<string, SnapTradeActivityPayload[]>();

  deleteResult: { deleted: boolean; alreadyMissing: boolean } = {
    deleted: true,
    alreadyMissing: false,
  };

  registerError: Error | null = null;

  deleteError: Error | null = null;

  listError: Error | null = null;

  async registerUser(userId: string): Promise<{ userId: string; userSecret: string }> {
    this.registerCalls.push(userId);
    if (this.registerError) throw this.registerError;
    return { userId, userSecret: `secret-${userId}` };
  }

  async createConnectionPortalUrl(
    userId?: string | null,
    userSecret?: string | null,
    opts?: { customRedirect?: string },
  ): Promise<string> {
    this.portalCalls.push({ userId, userSecret, customRedirect: opts?.customRedirect });
    return 'https://app.snaptrade.com/snapTrade/redeemToken?token=readonly-portal';
  }

  async deleteUser(userId: string): Promise<{ deleted: boolean; alreadyMissing: boolean }> {
    this.deleteCalls.push(userId);
    if (this.deleteError) throw this.deleteError;
    return this.deleteResult;
  }

  async listAccounts(
    userId?: string | null,
    userSecret?: string | null,
  ): Promise<SnapTradeAccountPayload[]> {
    this.listCalls.push({ userId, userSecret });
    if (this.listError) throw this.listError;
    return this.accounts;
  }

  async getAccountBalances(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
  ): Promise<SnapTradeBalancePayload[]> {
    this.balanceCalls.push({ userId, userSecret, accountId });
    return this.balancesByAccount.get(accountId) ?? [];
  }

  async getAccountPositions(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
  ): Promise<SnapTradePositionPayload[]> {
    this.positionCalls.push({ userId, userSecret, accountId });
    return this.positionsByAccount.get(accountId) ?? [];
  }

  async getAccountActivities(
    userId: string | null | undefined,
    userSecret: string | null | undefined,
    accountId: string,
  ): Promise<SnapTradeActivityPayload[]> {
    this.activityCalls.push({ userId, userSecret, accountId });
    return this.activitiesByAccount.get(accountId) ?? [];
  }
}

function makeSimpleFinAccount(
  overrides: Partial<SimpleFinAccountPayload> = {},
): SimpleFinAccountPayload {
  return {
    id: 'sf-acc-1',
    name: 'Individual Brokerage',
    currency: 'USD',
    org: {
      id: 'org-fid',
      name: 'Fidelity',
      domain: 'fidelity.com',
      url: 'https://www.fidelity.com',
      sfinUrl: 'https://bridge.simplefin.org/simplefin',
    },
    balanceCents: 28_450_000,
    availableBalanceCents: 500_000,
    balanceDateUnix: Math.floor(Date.parse('2026-12-28T12:00:00Z') / 1000),
    accountNumberLast4: '1234',
    accountTypeRaw: 'brokerage',
    transactions: [],
    holdings: [],
    extra: {},
    ...overrides,
  };
}

function makeSnapTradeAccount(
  overrides: Partial<SnapTradeAccountPayload> = {},
): SnapTradeAccountPayload {
  return {
    id: 'st-acc-1',
    brokerageAuthorizationId: 'auth-1',
    name: 'Fidelity Individual',
    number: 'X123451234',
    accountNumberLast4: '1234',
    institutionName: 'Fidelity Investments',
    accountTypeRaw: 'brokerage',
    currency: 'USD',
    balanceCents: 28_500_000,
    createdDate: '2025-01-01',
    raw: {},
    ...overrides,
  };
}

function makeService(
  opts: {
    db?: FakeDatabase;
    encryptionKey?: string | null;
    wealthSyncEnabled?: boolean;
    now?: () => Date;
    simplefinSyncIntervalSeconds?: number;
    simplefinTimeoutMs?: number;
    snaptradeSyncIntervalSeconds?: number;
  } = {},
) {
  const db = opts.db ?? new FakeDatabase();
  const simpleFin = new FakeSimpleFinClient();
  const snapTrade = new FakeSnapTradeClient();
  const service = new WealthSyncService({
    db,
    simpleFinClient: simpleFin,
    snapTradeClient: snapTrade,
    encryptionKey: opts.encryptionKey === undefined ? TEST_KEY_HEX : opts.encryptionKey,
    wealthSyncEnabled: opts.wealthSyncEnabled ?? true,
    now: opts.now,
    simplefinSyncIntervalSeconds: opts.simplefinSyncIntervalSeconds,
    simplefinTimeoutMs: opts.simplefinTimeoutMs,
    snaptradeSyncIntervalSeconds: opts.snaptradeSyncIntervalSeconds,
  });
  return { db, simpleFin, snapTrade, service };
}

describe('WealthSyncService pure helpers', () => {
  it('normalizes institution names consistently across providers', () => {
    assert.equal(normalizeInstitutionKey('Fidelity Investments'), 'fidelity');
    assert.equal(normalizeInstitutionKey('Fidelity'), 'fidelity');
    assert.equal(normalizeInstitutionKey('Fidelity Brokerage Services LLC'), 'fidelity');
    assert.equal(normalizeInstitutionKey('The Vanguard Group'), 'vanguard');
    assert.equal(normalizeInstitutionKey('Vanguard'), 'vanguard');
    assert.equal(normalizeInstitutionKey('JPMorgan Chase Bank, N.A.'), 'chase');
    assert.equal(normalizeInstitutionKey('Chase Bank'), 'chase');
    assert.equal(normalizeInstitutionKey('Charles Schwab & Co., Inc.'), 'schwab');
  });

  it('infers account tax wrapper, kind, and subtype without misclassifying credit unions', () => {
    assert.deepEqual(inferAccountClassification('Chase', 'Sapphire Reserve', 'credit'), {
      taxWrapper: 'credit_card',
      accountKind: 'liability',
      accountSubtype: 'credit_card',
    });
    assert.deepEqual(
      inferAccountClassification('Navy Federal Credit Union', 'Everyday Checking', 'checking'),
      {
        taxWrapper: 'taxable',
        accountKind: 'asset',
        accountSubtype: 'checking',
      },
    );
    assert.deepEqual(inferAccountClassification('Wells Fargo', 'Primary Mortgage', 'loan'), {
      taxWrapper: 'loan_mortgage',
      accountKind: 'liability',
      accountSubtype: 'mortgage',
    });
    assert.deepEqual(inferAccountClassification('Fidelity', 'Roth IRA', 'retirement'), {
      taxWrapper: 'roth',
      accountKind: 'asset',
      accountSubtype: 'retirement',
    });
    assert.deepEqual(inferAccountClassification('Fidelity', 'Employer 401(k)', ''), {
      taxWrapper: 'tax_deferred_401k_ira',
      accountKind: 'asset',
      accountSubtype: 'retirement',
    });
    assert.deepEqual(inferAccountClassification('Optum', 'Health Savings Account', ''), {
      taxWrapper: 'hsa',
      accountKind: 'asset',
      accountSubtype: 'hsa',
    });
    assert.deepEqual(inferAccountClassification('Fidelity', 'College 529 Plan', ''), {
      taxWrapper: '529',
      accountKind: 'asset',
      accountSubtype: '529',
    });
    assert.deepEqual(inferAccountClassification('Marcus', 'High Yield Savings', ''), {
      taxWrapper: 'taxable',
      accountKind: 'asset',
      accountSubtype: 'savings',
    });
  });

  it('normalizes SimpleFIN cost basis per institution, detects outliers, and preserves overrides', () => {
    // Fidelity = total position cost
    const fid = normalizeSimpleFinCostBasis({
      institution: 'Fidelity Investments',
      shares: 100,
      marketValueCents: 2_500_000,
      rawCostBasisCents: 2_000_000,
    });
    assert.deepEqual(fid, {
      costBasisTotalCents: 2_000_000,
      costBasisPerShareCents: 20_000,
      mode: 'auto',
      needsReview: false,
    });

    // Vanguard = per-share cost
    const vgd = normalizeSimpleFinCostBasis({
      institution: 'The Vanguard Group',
      shares: 100,
      marketValueCents: 2_500_000,
      rawCostBasisCents: 20_000,
    });
    assert.deepEqual(vgd, {
      costBasisTotalCents: 2_000_000,
      costBasisPerShareCents: 20_000,
      mode: 'auto',
      needsReview: false,
    });

    // Outlier: Fidelity reporting per-share ($200) looks like >500% gain ($200 total vs $25,000 MV)
    // while alternate per-share interpretation ($20,000 total) is 0.8x MV.
    const fidOutlier = normalizeSimpleFinCostBasis({
      institution: 'Fidelity',
      shares: 100,
      marketValueCents: 2_500_000,
      rawCostBasisCents: 20_000,
    });
    assert.equal(fidOutlier.needsReview, true);
    assert.equal(fidOutlier.mode, 'auto');

    // Outlier: Vanguard reporting total ($20,000) looks like >85% loss ($2,000,000 total vs $25,000 MV)
    // while alternate total interpretation ($20,000) is 0.8x MV.
    const vgdOutlier = normalizeSimpleFinCostBasis({
      institution: 'Vanguard',
      shares: 100,
      marketValueCents: 2_500_000,
      rawCostBasisCents: 2_000_000,
    });
    assert.equal(vgdOutlier.needsReview, true);
    assert.equal(vgdOutlier.mode, 'auto');

    // Manual override preserved
    const manual = normalizeSimpleFinCostBasis({
      institution: 'Fidelity',
      shares: 50,
      marketValueCents: 1_500_000,
      rawCostBasisCents: 100,
      existingMode: 'manual',
      existingManualTotalCents: 1_000_000,
    });
    assert.deepEqual(manual, {
      costBasisTotalCents: 1_000_000,
      costBasisPerShareCents: 20_000,
      mode: 'manual',
      needsReview: false,
    });

    // Null cost basis -> unavailable
    const missing = normalizeSimpleFinCostBasis({
      institution: 'Fidelity',
      shares: 10,
      marketValueCents: 500_000,
      rawCostBasisCents: null,
    });
    assert.deepEqual(missing, {
      costBasisTotalCents: null,
      costBasisPerShareCents: null,
      mode: 'unavailable',
      needsReview: false,
    });
  });
});

describe('WealthSyncService cross-provider dedup and source priority', () => {
  it('auto-links SimpleFIN and SnapTrade on exact institution+last4 match with snaptrade_first priority', async () => {
    const nowDate = new Date('2026-12-28T16:00:00Z');
    const { db, simpleFin, snapTrade, service } = makeService({
      now: () => nowDate,
    });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-fid-1234',
          org: { id: 'fid', name: 'Fidelity', domain: 'fidelity.com', url: '', sfinUrl: '' },
          accountNumberLast4: '1234',
          balanceCents: 28_450_000,
          holdings: [
            {
              id: 'sf-h1',
              symbol: 'VTI',
              description: 'Vanguard Total Stock',
              currency: 'USD',
              shares: '100',
              marketValueCents: 2_800_000,
              costBasisCents: 2_100_000,
              purchasePriceCents: null,
              createdUnix: null,
            },
          ],
          transactions: [
            {
              id: 'sf-tx1',
              postedUnix: Math.floor(Date.parse('2026-12-26T00:00:00Z') / 1000),
              postedDate: '2026-12-26',
              transactedAtUnix: null,
              amountCents: 15_000,
              description: 'VTI Dividend',
              payee: 'Vanguard',
              memo: '',
              pending: false,
              extra: {},
            },
          ],
        }),
      ],
    };

    const claimRes = await service.claimSimplefinToken({
      label: 'Household SimpleFIN',
      defaultOwner: 'user',
      setupToken: 'bW9jay10b2tlbg==',
    });
    assert.equal(claimRes.syncResult.status, 'success');
    assert.equal(claimRes.syncResult.accounts_synced, 1);

    // Ensure secret is encrypted at rest and never exposed on returned record
    const rawConn = await db.getWealthConnectionWithCredentials(claimRes.connection.id);
    assert.ok(rawConn?.encrypted_credentials.startsWith('v1:'));
    assert.equal(
      decryptSecret(
        rawConn!.encrypted_credentials,
        TEST_KEY_BUF,
        `wealth_connection:simplefin:${claimRes.connection.id}`,
      ),
      simpleFin.claimResult,
    );
    assert.equal('encrypted_credentials' in claimRes.connection, false);

    // Now register and sync SnapTrade discovering Fidelity Investments *1234
    snapTrade.accounts = [makeSnapTradeAccount({ balanceCents: 28_500_000 })];
    snapTrade.balancesByAccount.set('st-acc-1', [
      { currency: 'USD', cashCents: 500_000, buyingPowerCents: 500_000, totalCents: 28_500_000 },
    ]);
    snapTrade.positionsByAccount.set('st-acc-1', [
      {
        externalHoldingKey: 'st-vti',
        symbol: 'VTI',
        securityName: 'Vanguard Total Stock',
        assetType: 'etf',
        currency: 'USD',
        units: '100',
        priceCents: 280_00,
        marketValueCents: 2_800_000,
        averagePurchasePriceCents: 210_00,
        openPnlCents: 700_000,
      },
      {
        externalHoldingKey: 'st-vxus',
        symbol: 'VXUS',
        securityName: 'Vanguard Total Intl',
        assetType: 'etf',
        currency: 'USD',
        units: '50',
        priceCents: 60_00,
        marketValueCents: 300_000,
        averagePurchasePriceCents: 55_00,
        openPnlCents: 25_000,
      },
      {
        externalHoldingKey: 'st-bnd',
        symbol: 'BND',
        securityName: 'Vanguard Total Bond',
        assetType: 'etf',
        currency: 'USD',
        units: '25',
        priceCents: 72_00,
        marketValueCents: 180_000,
        averagePurchasePriceCents: 70_00,
        openPnlCents: 5_000,
      },
    ]);
    snapTrade.activitiesByAccount.set('st-acc-1', [
      {
        id: 'st-act-1',
        type: 'DIVIDEND',
        amountCents: 15_000,
        units: null,
        priceCents: null,
        feeCents: 0,
        currency: 'USD',
        symbol: 'VTI',
        description: 'Dividend VTI',
        tradeDate: '2026-12-26',
        settlementDate: '2026-12-26',
        postedDate: '2026-12-26',
        raw: {},
      },
      {
        id: 'st-act-2',
        type: 'BUY',
        amountCents: -180_000,
        units: '25',
        priceCents: 72_00,
        feeCents: 0,
        currency: 'USD',
        symbol: 'BND',
        description: 'Bought BND',
        tradeDate: '2026-12-27',
        settlementDate: '2026-12-27',
        postedDate: '2026-12-27',
        raw: {},
      },
    ]);

    const stConn = await service.registerSnaptradeUser({
      label: 'User SnapTrade',
      defaultOwner: 'user',
    });
    const stSync = await service.syncConnection(stConn.id, 'manual');
    assert.equal(stSync.status, 'success');
    assert.equal(stSync.holdings_synced, 3);
    assert.equal(stSync.transactions_synced, 2);

    // Must share ONE canonical accounts row
    const accounts = await db.listAccounts({ activeOnly: true });
    assert.equal(accounts.length, 1);
    const canonicalId = accounts[0]!.id;

    const providerAccounts = await db.listWealthProviderAccounts();
    assert.equal(providerAccounts.length, 2);
    for (const pa of providerAccounts) {
      assert.equal(pa.canonical_account_id, canonicalId);
      assert.equal(pa.sync_status, 'linked');
    }

    // SnapTrade wins balance snapshot ($285,000)
    const snapshots = await db.listWealthBalanceSnapshots({ accountIds: [canonicalId] });
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0]!.balance_cents, 28_500_000);
    assert.equal(snapshots[0]!.source, 'snaptrade');

    // Re-sync SimpleFIN after cooldown -> updates raw_balance_cents but must NOT overwrite SnapTrade snapshot
    nowDate.setMinutes(nowDate.getMinutes() + 20);
    const sfResync = await service.syncConnection(claimRes.connection.id, 'manual');
    assert.equal(sfResync.status, 'success');

    const snapshotsAfter = await db.listWealthBalanceSnapshots({ accountIds: [canonicalId] });
    assert.equal(snapshotsAfter.length, 1);
    assert.equal(snapshotsAfter[0]!.balance_cents, 28_500_000);
    assert.equal(snapshotsAfter[0]!.source, 'snaptrade');

    const sfProviderAcc = (await db.listWealthProviderAccounts({ provider: 'simplefin' }))[0]!;
    assert.equal(sfProviderAcc.raw_balance_cents, 28_450_000);

    // Holdings & transactions stored per provider source cleanly
    const stHoldings = await db.listWealthHoldings({
      accountIds: [canonicalId],
      sources: ['snaptrade'],
    });
    assert.equal(stHoldings.length, 3);
    const stTxs = await db.listWealthTransactions({
      accountIds: [canonicalId],
      providers: ['snaptrade'],
    });
    assert.equal(stTxs.totalCount, 2);
    assert.equal(stTxs.transactions.find((t) => t.external_tx_id === 'st-act-2')?.tx_type, 'trade');
  });

  it('honors simplefin_first and manual_only balance source priority', async () => {
    const { db, simpleFin, snapTrade, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });

    const manualAcc = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fidelity Manual Override',
      account_last4: '9999',
      owner: 'user',
      tax_wrapper: 'taxable',
      balance_source_priority: 'manual_only',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: manualAcc.id,
      snapshot_date: '2026-12-28',
      balance_cents: 10_000_000,
      source: 'manual',
    });

    const sfFirstAcc = await db.upsertAccount({
      institution: 'Schwab',
      account_label: 'Schwab SimpleFIN First',
      account_last4: '8888',
      owner: 'user',
      tax_wrapper: 'taxable',
      balance_source_priority: 'simplefin_first',
    });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-9999',
          accountNumberLast4: '9999',
          balanceCents: 11_111_100,
        }),
        makeSimpleFinAccount({
          id: 'sf-8888',
          org: { id: 'schwab', name: 'Charles Schwab', domain: 'schwab.com', url: '', sfinUrl: '' },
          name: 'Schwab Taxable',
          accountNumberLast4: '8888',
          balanceCents: 15_000_000,
        }),
      ],
    };
    await service.claimSimplefinToken({
      label: 'SF',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });

    // manual_only untouched by SimpleFIN
    const manualSnaps = await db.listWealthBalanceSnapshots({ accountIds: [manualAcc.id] });
    assert.equal(manualSnaps[0]!.balance_cents, 10_000_000);
    assert.equal(manualSnaps[0]!.source, 'manual');

    // simplefin_first writes SimpleFIN snapshot
    const sfFirstBefore = await db.listWealthBalanceSnapshots({ accountIds: [sfFirstAcc.id] });
    assert.equal(sfFirstBefore[0]!.balance_cents, 15_000_000);
    assert.equal(sfFirstBefore[0]!.source, 'simplefin');

    // SnapTrade links to both -> neither manual_only nor simplefin_first is overwritten
    snapTrade.accounts = [
      makeSnapTradeAccount({
        id: 'st-9999',
        accountNumberLast4: '9999',
        balanceCents: 22_222_200,
      }),
      makeSnapTradeAccount({
        id: 'st-8888',
        institutionName: 'Schwab',
        accountNumberLast4: '8888',
        balanceCents: 16_000_000,
      }),
    ];
    snapTrade.balancesByAccount.set('st-9999', [
      { currency: 'USD', cashCents: 0, buyingPowerCents: 0, totalCents: 22_222_200 },
    ]);
    snapTrade.balancesByAccount.set('st-8888', [
      { currency: 'USD', cashCents: 0, buyingPowerCents: 0, totalCents: 16_000_000 },
    ]);
    const stConn = await service.registerSnaptradeUser({ label: 'ST', defaultOwner: 'user' });
    await service.syncConnection(stConn.id, 'manual');

    const manualAfter = await db.listWealthBalanceSnapshots({ accountIds: [manualAcc.id] });
    assert.equal(manualAfter[0]!.balance_cents, 10_000_000);
    assert.equal(manualAfter[0]!.source, 'manual');

    const sfFirstAfter = await db.listWealthBalanceSnapshots({ accountIds: [sfFirstAcc.id] });
    assert.equal(sfFirstAfter[0]!.balance_cents, 15_000_000);
    assert.equal(sfFirstAfter[0]!.source, 'simplefin');
  });

  it('flags fuzzy duplicate as pending_review without writing snapshots until resolved', async () => {
    const { db, simpleFin, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });

    const existing = await db.upsertAccount({
      institution: 'Vanguard',
      account_label: 'Vanguard Brokerage',
      account_last4: '5555',
      owner: 'user',
      tax_wrapper: 'taxable',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: existing.id,
      snapshot_date: '2026-12-27',
      balance_cents: 10_000_000,
      source: 'manual',
    });

    // SimpleFIN account omits last4 and has balance within 1% ($100,500 vs $100,000)
    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-vgd-fuzzy',
          org: {
            id: 'vgd',
            name: 'The Vanguard Group',
            domain: 'vanguard.com',
            url: '',
            sfinUrl: '',
          },
          name: 'Vanguard Taxable',
          accountNumberLast4: '',
          balanceCents: 10_050_000,
        }),
      ],
    };

    const claim = await service.claimSimplefinToken({
      label: 'SF Vanguard',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });
    assert.equal(claim.syncResult.pending_review_count, 1);
    assert.equal(claim.syncResult.snapshots_written, 0);

    const pa = (await db.listWealthProviderAccounts())[0]!;
    assert.equal(pa.sync_status, 'pending_review');
    assert.equal(pa.canonical_account_id, null);

    // Excluded from snapshots while pending_review
    assert.equal((await db.listWealthBalanceSnapshots()).length, 1);

    // Resolve via link_existing
    const resolved = await service.linkProviderAccount(pa.id, {
      action: 'link_existing',
      canonicalAccountId: existing.id,
    });
    assert.equal(resolved.providerAccount.sync_status, 'linked');
    assert.equal(resolved.providerAccount.canonical_account_id, existing.id);
    assert.equal(resolved.canonicalAccount?.id, existing.id);

    // Snapshot now written for the resolved account
    const snaps = await db.listWealthBalanceSnapshots({ accountIds: [existing.id] });
    assert.equal(snaps.length, 2);
  });

  it('creates separate linked accounts when same-institution accounts have distinct non-empty last4 and close or $0 balances', async () => {
    const { db, simpleFin, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });

    const existing = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fidelity Checking 1111',
      account_last4: '1111',
      owner: 'user',
      tax_wrapper: 'taxable',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: existing.id,
      snapshot_date: '2026-12-27',
      balance_cents: 0,
      source: 'manual',
    });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-fid-2222',
          org: {
            id: 'fid',
            name: 'Fidelity Investments',
            domain: 'fidelity.com',
            url: '',
            sfinUrl: '',
          },
          name: 'Fidelity Brokerage 2222',
          accountNumberLast4: '2222',
          balanceCents: 0,
        }),
        makeSimpleFinAccount({
          id: 'sf-fid-3333',
          org: { id: 'fid', name: 'Fidelity', domain: 'fidelity.com', url: '', sfinUrl: '' },
          name: 'Fidelity Brokerage 3333',
          accountNumberLast4: '3333',
          balanceCents: 5_000, // $50, within $100 tolerance of $0
        }),
      ],
    };

    const claim = await service.claimSimplefinToken({
      label: 'SF Distinct Last4',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });
    assert.equal(claim.syncResult.pending_review_count, 0);
    assert.equal(claim.syncResult.snapshots_written, 2);

    const accounts = await db.listAccounts({ activeOnly: true });
    assert.equal(accounts.length, 3);
    const providerAccounts = await db.listWealthProviderAccounts();
    assert.equal(providerAccounts.length, 2);
    for (const pa of providerAccounts) {
      assert.equal(pa.sync_status, 'linked');
      assert.ok(pa.canonical_account_id !== null);
      assert.notEqual(pa.canonical_account_id, existing.id);
    }
  });

  it('requires confirmMerge to move an already-linked provider account and merges transactionally', async () => {
    const { db, service } = makeService();

    const accountA = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fidelity Canonical A',
      account_last4: '1234',
      owner: 'user',
      tax_wrapper: 'taxable',
    });
    const accountB = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fidelity Duplicate B',
      account_last4: '',
      disambiguator: 'simplefin:sf-b',
      owner: 'user',
      tax_wrapper: 'taxable',
    });

    const conn = await db.createWealthConnection({
      provider: 'simplefin',
      label: 'SF',
      default_owner: 'user',
      encrypted_credentials: 'v1:placeholder',
    });
    const pa = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'sf-b',
      institution_name: 'Fidelity',
      account_name: 'Duplicate B',
      canonical_account_id: accountB.id,
      sync_status: 'linked',
      raw_balance_cents: 5_000_000,
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: accountB.id,
      snapshot_date: '2026-12-20',
      balance_cents: 4_900_000,
      source: 'simplefin',
    });
    await db.upsertWealthTransactions([
      {
        account_id: accountB.id,
        provider: 'simplefin',
        external_tx_id: 'tx-b1',
        posted_date: '2026-12-20',
        amount_cents: 10_000,
        description: 'Dividend B',
      },
    ]);

    // Rejects without confirmMerge
    await assert.rejects(
      () =>
        service.linkProviderAccount(pa.id, {
          action: 'link_existing',
          canonicalAccountId: accountA.id,
        }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 400,
    );

    // Succeeds with confirmMerge: true and deactivates Account B
    const merged = await service.linkProviderAccount(pa.id, {
      action: 'link_existing',
      canonicalAccountId: accountA.id,
      confirmMerge: true,
    });
    assert.equal(merged.providerAccount.canonical_account_id, accountA.id);
    assert.equal(merged.canonicalAccount?.id, accountA.id);

    const bAfter = await db.getAccount(accountB.id);
    assert.equal(bAfter?.is_active, false);
    assert.equal(bAfter?.include_in_net_worth, false);

    const aSnaps = await db.listWealthBalanceSnapshots({ accountIds: [accountA.id] });
    assert.equal(aSnaps.length, 1);
    assert.equal(aSnaps[0]!.balance_cents, 4_900_000);

    const aTxs = await db.listWealthTransactions({ accountIds: [accountA.id] });
    assert.equal(aTxs.totalCount, 1);
  });
});

describe('WealthSyncService normalization, overrides, quota, delete & transfer detection', () => {
  it('normalizes positive credit card liability balances to negative cents (Review Focus #3)', async () => {
    const { db, simpleFin, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-cc-1',
          org: { id: 'chase', name: 'Chase', domain: 'chase.com', url: '', sfinUrl: '' },
          name: 'Sapphire Reserve Credit Card',
          accountNumberLast4: '4321',
          accountTypeRaw: 'credit',
          balanceCents: 485_000, // positive debt magnitude "$4850.00"
        }),
      ],
    };

    await service.claimSimplefinToken({
      label: 'Chase Card',
      defaultOwner: 'joint',
      setupToken: 'dG9rZW4=',
    });

    const accounts = await db.listAccounts();
    assert.equal(accounts[0]!.account_kind, 'liability');
    assert.equal(accounts[0]!.tax_wrapper, 'credit_card');

    const snaps = await db.listWealthBalanceSnapshots({ accountIds: [accounts[0]!.id] });
    assert.equal(snaps[0]!.balance_cents, -485_000);
  });

  it('normalizes SimpleFIN cost basis and preserves manual holding & transaction edits on re-sync (Review Focus #5)', async () => {
    const nowDate = new Date('2026-12-28T16:00:00Z');
    const { db, simpleFin, service } = makeService({
      now: () => nowDate,
    });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-vgd',
          org: { id: 'vgd', name: 'Vanguard', domain: 'vanguard.com', url: '', sfinUrl: '' },
          name: 'Vanguard Taxable',
          accountNumberLast4: '2222',
          holdings: [
            {
              id: 'h-vti',
              symbol: 'VTI',
              description: 'Vanguard Total Stock',
              currency: 'USD',
              shares: '100',
              marketValueCents: 2_500_000,
              costBasisCents: 20_000, // per-share -> $20,000 total
              purchasePriceCents: null,
              createdUnix: null,
            },
            {
              id: 'h-outlier',
              symbol: 'SPY',
              description: 'SPDR S&P 500',
              currency: 'USD',
              shares: '100',
              marketValueCents: 2_500_000,
              costBasisCents: 2_000_000, // looks like total -> >85% loss if treated as per-share
              purchasePriceCents: null,
              createdUnix: null,
            },
          ],
          transactions: [
            {
              id: 'tx-user-edit',
              postedUnix: Math.floor(Date.parse('2026-12-26T00:00:00Z') / 1000),
              postedDate: '2026-12-26',
              transactedAtUnix: null,
              amountCents: -50_000,
              description: 'Wire out',
              payee: 'External Bank',
              memo: '',
              pending: false,
              extra: {},
            },
          ],
        }),
      ],
    };

    const claim = await service.claimSimplefinToken({
      label: 'Vanguard SF',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });

    const holdings = await db.listWealthHoldings();
    const vti = holdings.find((h) => h.symbol === 'VTI')!;
    const spy = holdings.find((h) => h.symbol === 'SPY')!;
    assert.equal(vti.cost_basis_total_cents, 2_000_000);
    assert.equal(vti.cost_basis_per_share_cents, 20_000);
    assert.equal(vti.cost_basis_needs_review, false);
    assert.equal(spy.cost_basis_needs_review, true);

    // User sets manual cost basis on SPY and edits tx tag/transfer flag
    await db.updateWealthHolding(spy.id, {
      cost_basis_mode: 'manual',
      cost_basis_total_cents: 2_000_000,
      cost_basis_per_share_cents: 20_000,
      cost_basis_needs_review: false,
    });
    const tx = (await db.listWealthTransactions()).transactions[0]!;
    await db.updateWealthTransaction(tx.id, {
      is_transfer: true,
      tag: 'house-downpayment',
      user_edited: true,
    });

    // Re-sync 20 minutes later with changed raw values
    nowDate.setMinutes(nowDate.getMinutes() + 20);
    simpleFin.fetchResult.accounts[0]!.holdings[1]!.costBasisCents = 999;
    await service.syncConnection(claim.connection.id, 'manual');

    const spyAfter = await db.getWealthHolding(spy.id);
    assert.equal(spyAfter?.cost_basis_mode, 'manual');
    assert.equal(spyAfter?.cost_basis_total_cents, 2_000_000);
    assert.equal(spyAfter?.cost_basis_needs_review, false);

    const txAfter = await db.getWealthTransaction(tx.id);
    assert.equal(txAfter?.is_transfer, true);
    assert.equal(txAfter?.tag, 'house-downpayment');
    assert.equal(txAfter?.user_edited, true);
  });

  it('recomputes cost basis on re-sync for explicit total and per_share modes while keeping those modes', async () => {
    const nowDate = new Date('2026-12-28T16:00:00Z');
    const { db, simpleFin, service } = makeService({
      now: () => nowDate,
    });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-modes',
          org: { id: 'fid', name: 'Fidelity', domain: 'fidelity.com', url: '', sfinUrl: '' },
          accountNumberLast4: '4444',
          holdings: [
            {
              id: 'h-total',
              symbol: 'VTI',
              description: 'Total Stock',
              currency: 'USD',
              shares: '10',
              marketValueCents: 250_000,
              costBasisCents: 200_000,
              purchasePriceCents: null,
              createdUnix: null,
            },
            {
              id: 'h-per-share',
              symbol: 'VXUS',
              description: 'Intl Stock',
              currency: 'USD',
              shares: '10',
              marketValueCents: 60_000,
              costBasisCents: 5_000,
              purchasePriceCents: null,
              createdUnix: null,
            },
          ],
        }),
      ],
    };

    const claim = await service.claimSimplefinToken({
      label: 'Modes SF',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });
    const holdings = await db.listWealthHoldings();
    const hTotal = holdings.find((h) => h.symbol === 'VTI')!;
    const hPerShare = holdings.find((h) => h.symbol === 'VXUS')!;

    await db.updateWealthHolding(hTotal.id, { cost_basis_mode: 'total' });
    await db.updateWealthHolding(hPerShare.id, { cost_basis_mode: 'per_share' });

    // Re-sync with updated share counts and raw cost basis values
    nowDate.setMinutes(nowDate.getMinutes() + 20);
    simpleFin.fetchResult.accounts[0]!.holdings[0]!.shares = '20';
    simpleFin.fetchResult.accounts[0]!.holdings[0]!.costBasisCents = 440_000;
    simpleFin.fetchResult.accounts[0]!.holdings[1]!.shares = '20';
    simpleFin.fetchResult.accounts[0]!.holdings[1]!.costBasisCents = 5_500;
    await service.syncConnection(claim.connection.id, 'manual');

    const totalAfter = await db.getWealthHolding(hTotal.id);
    assert.equal(totalAfter?.cost_basis_mode, 'total');
    assert.equal(totalAfter?.cost_basis_total_cents, 440_000);
    assert.equal(totalAfter?.cost_basis_per_share_cents, 22_000);
    assert.equal(totalAfter?.cost_basis_needs_review, false);

    const perShareAfter = await db.getWealthHolding(hPerShare.id);
    assert.equal(perShareAfter?.cost_basis_mode, 'per_share');
    assert.equal(perShareAfter?.cost_basis_per_share_cents, 5_500);
    assert.equal(perShareAfter?.cost_basis_total_cents, 110_000);
    assert.equal(perShareAfter?.cost_basis_needs_review, false);
  });

  it('enforces SimpleFIN 20/day UTC quota and 15-minute manual sync cooldown', async () => {
    const nowDate = new Date('2026-12-28T16:00:00Z');
    const { db, simpleFin, service } = makeService({
      now: () => nowDate,
    });

    simpleFin.fetchResult = { errors: ['Institution X needs re-auth'], accounts: [] };
    const claim = await service.claimSimplefinToken({
      label: 'Quota SF',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });
    assert.equal(claim.syncResult.status, 'partial');
    assert.equal(claim.syncResult.warnings.length, 1);

    // Within 15 minutes -> manual sync rejected with 429
    nowDate.setMinutes(nowDate.getMinutes() + 10);
    await assert.rejects(
      () => service.syncConnection(claim.connection.id, 'manual'),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 429,
    );

    // Simulate reaching daily limit on same UTC date -> both manual and scheduled rejected with 429
    nowDate.setMinutes(nowDate.getMinutes() + 20);
    await db.updateWealthConnectionSyncState(claim.connection.id, {
      requests_today_count: SIMPLEFIN_DAILY_REQUEST_LIMIT,
      requests_today_date: '2026-12-28',
    });
    await assert.rejects(
      () => service.syncConnection(claim.connection.id, 'manual'),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 429,
    );
    await assert.rejects(
      () => service.syncConnection(claim.connection.id, 'scheduled'),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 429,
    );

    // Next UTC day -> allowed again!
    nowDate.setUTCDate(nowDate.getUTCDate() + 1);
    simpleFin.fetchResult = { errors: [], accounts: [] };
    const nextDay = await service.syncConnection(claim.connection.id, 'manual');
    assert.equal(nextDay.status, 'success');
  });

  it('calls SnapTrade deleteUser upstream first, aborts on 502 unless forceLocalDelete, and preserves canonical history', async () => {
    const { db, snapTrade, service } = makeService();

    const stConn = await service.registerSnaptradeUser({
      label: 'ST Member',
      defaultOwner: 'user',
    });
    snapTrade.accounts = [makeSnapTradeAccount({ id: 'st-del-1', balanceCents: 10_000_000 })];
    snapTrade.balancesByAccount.set('st-del-1', [
      { currency: 'USD', cashCents: 0, buyingPowerCents: 0, totalCents: 10_000_000 },
    ]);
    await service.syncConnection(stConn.id, 'manual');

    const accBefore = (await db.listAccounts())[0]!;
    const snapsBefore = await db.listWealthBalanceSnapshots({ accountIds: [accBefore.id] });
    assert.equal(snapsBefore.length, 1);

    // Upstream delete fails -> throws 502 and preserves local connection
    snapTrade.deleteError = new SnapTradeUpstreamError('upstream down', 503);
    await assert.rejects(
      () => service.deleteConnection(stConn.id),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 502,
    );
    assert.ok(await db.getWealthConnection(stConn.id));

    // forceLocalDelete: true succeeds even when upstream fails, keeping canonical account & snapshots
    const forced = await service.deleteConnection(stConn.id, { forceLocalDelete: true });
    assert.equal(forced.deleted, true);
    assert.equal(forced.upstreamDeleted, false);
    assert.equal(await db.getWealthConnection(stConn.id), null);
    assert.ok(await db.getAccount(accBefore.id));
    assert.equal((await db.listWealthBalanceSnapshots({ accountIds: [accBefore.id] })).length, 1);
    assert.equal(snapTrade.deleteCalls.length, 2);

    // Also test 404 upstream (alreadyMissing) treated as success
    snapTrade.deleteError = null;
    snapTrade.deleteResult = { deleted: false, alreadyMissing: true };
    const stConn2 = await service.registerSnaptradeUser({
      label: 'ST Member 2',
      defaultOwner: 'spouse',
    });
    const deleted404 = await service.deleteConnection(stConn2.id);
    assert.equal(deleted404.deleted, true);
    assert.equal(deleted404.upstreamDeleted, true);
  });

  it('auto-detects SnapTrade Personal API keys on HTTP 400 code 1012, verifies credentials, syncs without userId/userSecret, and deletes locally', async () => {
    const { db, snapTrade, service } = makeService();
    const personalKeyErr = new SnapTradeUpstreamError(
      'SnapTrade upstream returned HTTP 400: {"detail":"Personal SnapTrade keys are provisioned with their user automatically at signup. Use the OAuth bearer flow to access the API; registerUser is not available for personal keys.","status_code":400,"code":"1012"}',
      400,
    );
    snapTrade.registerError = personalKeyErr;

    // If credential verification via listAccounts fails, do not persist an invalid connection
    snapTrade.listError = new SnapTradeUpstreamError('Invalid signature', 401);
    await assert.rejects(
      () => service.registerSnaptradeUser({ label: 'Personal ST', defaultOwner: 'user' }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 502,
    );
    assert.equal((await db.listWealthConnections()).length, 0);

    // When listAccounts succeeds, persist Personal connection with external_user_id === 'personal'
    snapTrade.listError = null;
    snapTrade.accounts = [makeSnapTradeAccount({ id: 'st-personal-1', balanceCents: 25_000_000 })];
    snapTrade.balancesByAccount.set('st-personal-1', [
      { currency: 'USD', cashCents: 100_000, buyingPowerCents: 100_000, totalCents: 25_000_000 },
    ]);
    snapTrade.positionsByAccount.set('st-personal-1', [
      {
        externalHoldingKey: 'sym-vti',
        symbol: 'VTI',
        securityName: 'Vanguard Total Stock Market ETF',
        assetType: 'etf',
        currency: 'USD',
        units: '100',
        priceCents: 249_00,
        marketValueCents: 24_900_000,
        averagePurchasePriceCents: 200_00,
        openPnlCents: 4_900_000,
      },
    ]);
    snapTrade.activitiesByAccount.set('st-personal-1', [
      {
        id: 'act-p-1',
        type: 'DIVIDEND',
        amountCents: 15_000,
        units: null,
        priceCents: null,
        feeCents: 0,
        currency: 'USD',
        symbol: 'VTI',
        description: 'VTI Dividend',
        tradeDate: '2026-12-20',
        settlementDate: '2026-12-21',
        postedDate: '2026-12-20',
        raw: {},
      },
    ]);

    const conn = await service.registerSnaptradeUser({
      label: 'Personal SnapTrade',
      defaultOwner: 'user',
    });
    assert.equal(conn.provider, 'snaptrade');
    assert.equal(conn.external_user_id, 'personal');

    // Portal URL omits userId and userSecret
    const portal = await service.createSnaptradePortalUrl(conn.id, {
      customRedirect: 'https://w2fu.example.com/settings/integrations',
    });
    assert.ok(portal.redirectUrl.startsWith('https://app.snaptrade.com/'));
    assert.equal(snapTrade.portalCalls.length, 1);
    assert.equal(snapTrade.portalCalls[0]!.userId, null);
    assert.equal(snapTrade.portalCalls[0]!.userSecret, null);

    // Sync omits userId and userSecret on all SnapTrade calls
    const syncRes = await service.syncConnection(conn.id, 'manual');
    assert.equal(syncRes.status, 'success');
    assert.equal(syncRes.accounts_synced, 1);
    assert.equal(syncRes.holdings_synced, 1);
    assert.equal(syncRes.transactions_synced, 1);

    const lastList = snapTrade.listCalls[snapTrade.listCalls.length - 1]!;
    assert.equal(lastList.userId, null);
    assert.equal(lastList.userSecret, null);
    assert.equal(snapTrade.balanceCalls[0]!.userId, null);
    assert.equal(snapTrade.balanceCalls[0]!.userSecret, null);
    assert.equal(snapTrade.positionCalls[0]!.userId, null);
    assert.equal(snapTrade.positionCalls[0]!.userSecret, null);
    assert.equal(snapTrade.activityCalls[0]!.userId, null);
    assert.equal(snapTrade.activityCalls[0]!.userSecret, null);

    // Delete removes local row without calling upstream deleteUser
    const deleted = await service.deleteConnection(conn.id);
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.upstreamDeleted, false);
    assert.equal(snapTrade.deleteCalls.length, 0);
    assert.equal(await db.getWealthConnection(conn.id), null);
  });

  it('normalizes institution via orgDomain/owner names, classifies negative card accounts, and auto-merges duplicate SimpleFIN+SnapTrade accounts on re-sync', async () => {
    const { db, simpleFin, snapTrade, service } = makeService();

    // Pure helper checks
    assert.equal(
      normalizeInstitutionKey('Fidelity Investments Sahil', { orgDomain: 'www.fidelity.com' }),
      'fidelity',
    );
    assert.equal(
      normalizeInstitutionKey('Chase Bank Sahil', { orgDomain: 'www.chase.com' }),
      'chase',
    );
    assert.equal(
      normalizeInstitutionKey('American Express Monali', { orgDomain: 'www.americanexpress.com' }),
      'amex',
    );
    assert.equal(
      normalizeInstitutionKey('Apple Card (Updated Monthly)', { orgDomain: 'card.apple.com' }),
      'apple card',
    );
    assert.equal(
      inferAccountClassification('Apple Card (Updated Monthly)', 'Sahil', '', -78415).accountKind,
      'liability',
    );
    assert.equal(
      inferAccountClassification(
        'Citibank Sahil',
        'Citi Custom Cash® Card-4838 (4838)',
        '',
        -145986,
      ).taxWrapper,
      'credit_card',
    );
    assert.equal(
      inferAccountClassification('Chase Bank Sahil', 'United Explorer (9882)', '', -1600)
        .taxWrapper,
      'credit_card',
    );

    // Simulate pre-existing duplicate canonical accounts from before last4+orgDomain fix:
    // Account A: PDF Fidelity (****7434) linked to SnapTrade
    // Account B: SimpleFIN "Fidelity Investments Sahil" / "Individual - TOD (7434)" with blank last4
    const pdfAcct = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Fidelity (****7434)',
      account_last4: '7434',
      owner: 'user',
      tax_wrapper: 'taxable',
      source_kind: 'document',
    });
    const dupSfAcct = await db.upsertAccount({
      institution: 'Fidelity Investments Sahil',
      account_label: 'Individual - TOD (7434)',
      account_last4: '',
      owner: 'user',
      tax_wrapper: 'taxable',
      source_kind: 'simplefin',
      disambiguator: 'simplefin:ACT-dup-7434',
    });

    const sfConn = (
      await service.claimSimplefinToken({
        label: 'SimpleFIN (Sahil)',
        defaultOwner: 'user',
        setupToken: 'valid-token',
      })
    ).connection;
    // Point existing SimpleFIN provider account at the duplicate account (pre-fix state)
    await db.upsertWealthProviderAccount({
      connection_id: sfConn.id,
      provider: 'simplefin',
      external_account_id: 'ACT-dup-7434',
      institution_name: 'Fidelity Investments Sahil',
      account_name: 'Individual - TOD (7434)',
      account_number_last4: '',
      canonical_account_id: dupSfAcct.id,
      sync_status: 'linked',
      raw_balance_cents: 3064,
    });

    const stConn = await service.registerSnaptradeUser({
      label: 'SnapTrade (Sahil)',
      defaultOwner: 'user',
    });
    snapTrade.accounts = [
      makeSnapTradeAccount({
        id: 'st-7434',
        institutionName: 'Fidelity',
        name: 'Individual - TOD',
        accountNumberLast4: '7434',
        balanceCents: 3064,
      }),
    ];
    snapTrade.balancesByAccount.set('st-7434', [
      { currency: 'USD', cashCents: 3064, buyingPowerCents: 3064, totalCents: 3064 },
    ]);
    await service.syncConnection(stConn.id, 'manual');

    // Now SimpleFIN re-syncs with extracted last4 "7434" and org.domain "www.fidelity.com"
    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'ACT-dup-7434',
          name: 'Individual - TOD (7434)',
          accountNumberLast4: '7434',
          org: {
            id: 'www.fidelity.com',
            name: 'Fidelity Investments Sahil',
            domain: 'www.fidelity.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: 3064,
          holdings: [],
          transactions: [],
        }),
      ],
    };
    const res = await service.syncConnection(sfConn.id, 'scheduled');
    assert.equal(res.status, 'success');

    // Duplicate SimpleFIN account should be merged into pdfAcct and deactivated
    const activeAccts = await db.listAccounts({ activeOnly: true });
    assert.equal(
      activeAccts.filter((a) => a.account_last4 === '7434').length,
      1,
      'Expected exactly one active canonical account for Fidelity 7434',
    );
    const deactivatedDup = await db.getAccount(dupSfAcct.id);
    assert.equal(deactivatedDup?.is_active, false);

    // Both SimpleFIN and SnapTrade provider accounts now point to pdfAcct
    const links = await db.listWealthProviderAccounts({ canonicalAccountId: pdfAcct.id });
    assert.deepEqual(links.map((l) => l.provider).sort(), ['simplefin', 'snaptrade']);
  });

  it('detects per-account individual owner from accountName/institutionName on a shared SimpleFIN/SnapTrade connection and respects manual overrides', async () => {
    const { db, simpleFin, snapTrade, service } = makeService();
    const baseSettings = await db.getHouseholdSettings();
    await db.saveHouseholdSettings({
      ...baseSettings,
      owners: {
        user: { display_name: 'Sahil Anguralla', keywords: [] },
        spouse: { display_name: 'Monali Samaddar', keywords: [] },
        joint: { display_name: 'Joint', keywords: ['joint'] },
      },
    });

    // Shared household SimpleFIN connection with default_owner = 'joint' containing both individuals
    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-monali-amex',
          name: 'Platinum Card® (1008)',
          accountNumberLast4: '1008',
          org: {
            id: 'www.americanexpress.com',
            name: 'American Express (Monali)',
            domain: 'www.americanexpress.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: -746954,
          holdings: [],
          transactions: [],
        }),
        makeSimpleFinAccount({
          id: 'sf-sahil-amex',
          name: 'Classic Green Card (3008)',
          accountNumberLast4: '3008',
          org: {
            id: 'www.americanexpress.com',
            name: 'American Express (Sahil)',
            domain: 'www.americanexpress.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: -3564,
          holdings: [],
          transactions: [],
        }),
        makeSimpleFinAccount({
          id: 'sf-joint-checking',
          name: 'Joint Checking (4444)',
          accountNumberLast4: '4444',
          org: {
            id: 'www.chase.com',
            name: 'Chase Bank (Sahil)',
            domain: 'www.chase.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: 500_000,
          holdings: [],
          transactions: [],
        }),
        makeSimpleFinAccount({
          id: 'sf-ambiguous-savings',
          name: 'High Yield Savings (5555)',
          accountNumberLast4: '5555',
          org: {
            id: 'www.ally.com',
            name: 'Ally Bank',
            domain: 'www.ally.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: 1_000_000,
          holdings: [],
          transactions: [],
        }),
      ],
    };

    const sfClaim = await service.claimSimplefinToken({
      label: 'Household SimpleFIN',
      defaultOwner: 'joint',
      setupToken: 'valid-token',
    });
    assert.equal(sfClaim.syncResult.status, 'success');

    const acctsAfterSf = await db.listAccounts({ activeOnly: true });
    assert.equal(acctsAfterSf.find((a) => a.account_last4 === '1008')?.owner, 'spouse');
    assert.equal(acctsAfterSf.find((a) => a.account_last4 === '3008')?.owner, 'user');
    assert.equal(acctsAfterSf.find((a) => a.account_last4 === '4444')?.owner, 'joint');
    assert.equal(acctsAfterSf.find((a) => a.account_last4 === '5555')?.owner, 'joint');

    // SnapTrade connection with default_owner = 'joint' containing named individual accounts
    const stConn = await service.registerSnaptradeUser({
      label: 'Household SnapTrade',
      defaultOwner: 'joint',
    });
    snapTrade.accounts = [
      makeSnapTradeAccount({
        id: 'st-monali-ira',
        institutionName: 'Fidelity',
        name: "Monali's Roth IRA",
        accountNumberLast4: '8888',
        balanceCents: 4_000_000,
      }),
    ];
    snapTrade.balancesByAccount.set('st-monali-ira', [
      { currency: 'USD', cashCents: 0, buyingPowerCents: 0, totalCents: 4_000_000 },
    ]);
    await service.syncConnection(stConn.id, 'manual');

    const monaliIra = (await db.listAccounts({ activeOnly: true })).find(
      (a) => a.account_last4 === '8888',
    );
    assert.equal(monaliIra?.owner, 'spouse');

    // Re-syncing a pre-existing account that had default_owner='joint' auto-updates owner unless owner_user_edited=true
    const sahilAmex = acctsAfterSf.find((a) => a.account_last4 === '3008')!;
    await db.updateAccount(sahilAmex.id, { owner: 'joint' });
    await service.syncConnection(sfClaim.connection.id, 'scheduled');
    assert.equal((await db.getAccount(sahilAmex.id))?.owner, 'user');

    // If user manually edited owner (marked owner_user_edited: true), re-sync preserves manual owner
    const sahilPa = (await db.listWealthProviderAccounts({ canonicalAccountId: sahilAmex.id }))[0]!;
    await db.updateAccount(sahilAmex.id, { owner: 'joint' });
    await db.upsertWealthProviderAccount({
      ...sahilPa,
      metadata_json: { ...(sahilPa.metadata_json ?? {}), owner_user_edited: true },
    });
    await service.syncConnection(sfClaim.connection.id, 'scheduled');
    assert.equal((await db.getAccount(sahilAmex.id))?.owner, 'joint');
  });

  it('reuses canonical accounts on disconnect/reconnect by external_account_id and cleans up orphaned or duplicate accounts on re-sync', async () => {
    const nowDate = new Date('2026-12-28T16:00:00Z');
    const { db, simpleFin, service } = makeService({ now: () => nowDate });
    const baseSettings = await db.getHouseholdSettings();
    await db.saveHouseholdSettings({
      ...baseSettings,
      owners: {
        user: { display_name: 'Sahil Anguralla', keywords: [] },
        spouse: { display_name: 'Monali Samaddar', keywords: [] },
        joint: { display_name: 'Joint', keywords: ['joint'] },
      },
    });

    // 1. Initial SimpleFIN connection creates Apple Card (no last4) and Chase Checking (9156)
    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'ACT-apple-1',
          name: 'Sahil',
          accountNumberLast4: '',
          org: {
            id: 'card.apple.com',
            name: 'Apple Card (Updated Monthly)',
            domain: 'card.apple.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: -78415,
          balanceDateUnix: Math.floor(Date.parse('2026-12-26T00:00:00Z') / 1000),
          holdings: [],
          transactions: [],
        }),
        makeSimpleFinAccount({
          id: 'ACT-chase-1',
          name: 'TOTAL CHECKING (9156)',
          accountNumberLast4: '9156',
          org: {
            id: 'www.chase.com',
            name: 'Chase Bank Sahil',
            domain: 'www.chase.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: 738579,
          balanceDateUnix: Math.floor(Date.parse('2026-12-26T00:00:00Z') / 1000),
          holdings: [],
          transactions: [],
        }),
      ],
    };
    const conn1 = (
      await service.claimSimplefinToken({
        label: 'SimpleFIN Old',
        defaultOwner: 'user',
        setupToken: 'tok-1',
      })
    ).connection;
    const initialAccts = await db.listAccounts({ activeOnly: true });
    assert.equal(initialAccts.length, 2);
    const origApple = initialAccts.find((a) => a.institution.includes('Apple Card'))!;
    const origChase = initialAccts.find((a) => a.account_last4 === '9156')!;

    // 2. Disconnect conn1 (cascades wealth_provider_accounts, preserves canonical accounts + snapshots)
    await service.deleteConnection(conn1.id);
    assert.equal((await db.listWealthProviderAccounts()).length, 0);

    // 3. Reconnect SimpleFIN as conn2 with default_owner='joint' -> must reuse origApple & origChase!
    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'ACT-apple-1',
          name: 'Sahil',
          accountNumberLast4: '',
          org: {
            id: 'card.apple.com',
            name: 'Apple Card (Updated Monthly)',
            domain: 'card.apple.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: -80000,
          balanceDateUnix: Math.floor(Date.parse('2026-12-28T00:00:00Z') / 1000),
          holdings: [],
          transactions: [],
        }),
        makeSimpleFinAccount({
          id: 'ACT-chase-1',
          name: 'TOTAL CHECKING (9156)',
          accountNumberLast4: '9156',
          org: {
            id: 'www.chase.com',
            name: 'Chase Bank Sahil',
            domain: 'www.chase.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: 750000,
          balanceDateUnix: Math.floor(Date.parse('2026-12-28T00:00:00Z') / 1000),
          holdings: [],
          transactions: [],
        }),
      ],
    };
    const conn2 = (
      await service.claimSimplefinToken({
        label: 'SimpleFIN Reconnected',
        defaultOwner: 'joint',
        setupToken: 'tok-2',
      })
    ).connection;

    const afterReconnect = await db.listAccounts({ activeOnly: true });
    assert.equal(
      afterReconnect.length,
      2,
      'Reconnect must reuse existing accounts without duplicating',
    );
    assert.deepEqual(
      afterReconnect.map((a) => a.id).sort((a, b) => a - b),
      [origApple.id, origChase.id].sort((a, b) => a - b),
    );
    // Both historical (Dec 26) and new (Dec 28) snapshots preserved on origApple
    assert.equal((await db.listWealthBalanceSnapshots({ accountIds: [origApple.id] })).length, 2);

    // 4. Simulate pre-existing orphaned + duplicate accounts (like a reconnect before this fix):
    //    - orphanApple (0 links, same disambiguator as origApple, has Dec 20 snapshot)
    //    - dupChase (linked to a second SimpleFIN external_account_id "ACT-chase-dup", same Chase + 9156)
    const orphanApple = await db.upsertAccount({
      institution: 'Apple Card (Updated Monthly)',
      account_label: 'Sahil',
      account_last4: '',
      owner: 'joint',
      tax_wrapper: 'credit_card',
      account_kind: 'liability',
      source_kind: 'simplefin',
      disambiguator: 'simplefin:ACT-apple-1',
    });
    await db.upsertWealthBalanceSnapshot({
      account_id: orphanApple.id,
      snapshot_date: '2026-12-20',
      balance_cents: -50000,
      source: 'simplefin',
    });

    const dupChase = await db.upsertAccount({
      institution: 'Chase Bank (Sahil)',
      account_label: 'TOTAL CHECKING (9156)',
      account_last4: '9156',
      owner: 'joint',
      tax_wrapper: 'taxable',
      account_kind: 'asset',
      source_kind: 'simplefin',
      disambiguator: 'simplefin:ACT-chase-dup',
    });
    await db.upsertWealthProviderAccount({
      connection_id: conn2.id,
      provider: 'simplefin',
      external_account_id: 'ACT-chase-dup',
      institution_name: 'Chase Bank (Sahil)',
      account_name: 'TOTAL CHECKING (9156)',
      account_number_last4: '9156',
      canonical_account_id: dupChase.id,
      sync_status: 'linked',
      raw_balance_cents: 750000,
    });

    // Re-sync conn2 with all three provider accounts -> orphanApple merges into origApple, dupChase merges into origChase
    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        ...simpleFin.fetchResult.accounts,
        makeSimpleFinAccount({
          id: 'ACT-chase-dup',
          name: 'TOTAL CHECKING (9156)',
          accountNumberLast4: '9156',
          org: {
            id: 'www.chase.com',
            name: 'Chase Bank (Sahil)',
            domain: 'www.chase.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: 750000,
          balanceDateUnix: Math.floor(Date.parse('2026-12-28T00:00:00Z') / 1000),
          holdings: [],
          transactions: [],
        }),
      ],
    };
    await service.syncConnection(conn2.id, 'scheduled');

    const finalActive = await db.listAccounts({ activeOnly: true });
    assert.equal(
      finalActive.length,
      2,
      'Expected orphaned and duplicate accounts to merge into 2 canonical accounts',
    );
    assert.equal((await db.getAccount(orphanApple.id))?.is_active, false);
    assert.equal((await db.getAccount(dupChase.id))?.is_active, false);
    // Dec 20 snapshot from orphanApple was preserved onto origApple!
    const appleSnaps = await db.listWealthBalanceSnapshots({ accountIds: [origApple.id] });
    assert.ok(appleSnaps.some((s) => s.snapshot_date === '2026-12-20'));
  });

  it('auto-detects opposite-sign equal transfers within ±2 days across accounts while respecting user_edited', async () => {
    const { db, simpleFin, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });

    const accA = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Chase Checking',
      account_last4: '1111',
      owner: 'joint',
      tax_wrapper: 'taxable',
    });
    await db.upsertWealthTransactions([
      {
        account_id: accA.id,
        provider: 'manual',
        external_tx_id: 'chase-out',
        posted_date: '2026-12-25',
        amount_cents: -250_000,
        payee: 'Fidelity',
        description: 'ACH debit',
      },
      {
        account_id: accA.id,
        provider: 'manual',
        external_tx_id: 'chase-locked',
        posted_date: '2026-12-25',
        amount_cents: -100_000,
        payee: 'Friend',
        description: 'Not a transfer',
      },
    ]);
    const lockedTx = (await db.listWealthTransactions()).transactions.find(
      (t) => t.external_tx_id === 'chase-locked',
    )!;
    await db.updateWealthTransaction(lockedTx.id, { is_transfer: false, user_edited: true });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-fid-xfer',
          accountNumberLast4: '2222',
          transactions: [
            {
              id: 'fid-in',
              postedUnix: Math.floor(Date.parse('2026-12-27T00:00:00Z') / 1000),
              postedDate: '2026-12-27',
              transactedAtUnix: null,
              amountCents: 250_000,
              description: 'ACH credit',
              payee: 'Chase',
              memo: '',
              pending: false,
              extra: {},
            },
            {
              id: 'fid-locked-pair',
              postedUnix: Math.floor(Date.parse('2026-12-26T00:00:00Z') / 1000),
              postedDate: '2026-12-26',
              transactedAtUnix: null,
              amountCents: 100_000,
              description: 'Reimbursement',
              payee: 'Friend',
              memo: '',
              pending: false,
              extra: {},
            },
            {
              id: 'fid-too-far',
              postedUnix: Math.floor(Date.parse('2026-12-20T00:00:00Z') / 1000),
              postedDate: '2026-12-20',
              transactedAtUnix: null,
              amountCents: 250_000,
              description: 'Old deposit',
              payee: 'Other',
              memo: '',
              pending: false,
              extra: {},
            },
          ],
        }),
      ],
    };

    await service.claimSimplefinToken({
      label: 'SF Xfer',
      defaultOwner: 'joint',
      setupToken: 'dG9rZW4=',
    });

    const allTxs = (await db.listWealthTransactions()).transactions;
    const chaseOut = allTxs.find((t) => t.external_tx_id === 'chase-out')!;
    const fidIn = allTxs.find((t) => t.external_tx_id === 'fid-in')!;
    const chaseLocked = allTxs.find((t) => t.external_tx_id === 'chase-locked')!;
    const fidTooFar = allTxs.find((t) => t.external_tx_id === 'fid-too-far')!;

    assert.equal(chaseOut.is_transfer, true);
    assert.equal(chaseOut.user_edited, false);
    assert.equal(fidIn.is_transfer, true);
    assert.equal(fidIn.user_edited, false);
    assert.equal(chaseLocked.is_transfer, false);
    assert.equal(chaseLocked.user_edited, true);
    assert.equal(fidTooFar.is_transfer, false);
  });

  it('pairs transfers against the winning provider source when an account has both SimpleFIN and SnapTrade', async () => {
    const { db, simpleFin, snapTrade, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });

    const checking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Chase Checking',
      account_last4: '1001',
      owner: 'joint',
      tax_wrapper: 'taxable',
    });
    await db.upsertWealthTransactions([
      {
        account_id: checking.id,
        provider: 'manual',
        external_tx_id: 'chase-xfer-out',
        posted_date: '2026-12-26',
        amount_cents: -500_000,
        payee: 'Fidelity',
        description: 'ACH debit',
      },
    ]);

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-fid-dual',
          accountNumberLast4: '1234',
          transactions: [
            {
              id: 'sf-shadow-in',
              postedUnix: Math.floor(Date.parse('2026-12-26T00:00:00Z') / 1000),
              postedDate: '2026-12-26',
              transactedAtUnix: null,
              amountCents: 500_000,
              description: 'ACH deposit',
              payee: 'Chase',
              memo: '',
              pending: false,
              extra: {},
            },
          ],
        }),
      ],
    };
    await service.claimSimplefinToken({
      label: 'SF Dual',
      defaultOwner: 'joint',
      setupToken: 'dG9rZW4=',
    });

    // Reset chase-xfer-out so SnapTrade sync runs transfer detection with both providers linked
    const chaseTx = (await db.listWealthTransactions({ accountIds: [checking.id] }))
      .transactions[0]!;
    await db.updateWealthTransaction(chaseTx.id, { is_transfer: false, user_edited: false });
    const sfTx = (await db.listWealthTransactions({ providers: ['simplefin'] })).transactions[0]!;
    await db.updateWealthTransaction(sfTx.id, { is_transfer: false, user_edited: false });

    snapTrade.accounts = [makeSnapTradeAccount({ id: 'st-fid-dual', accountNumberLast4: '1234' })];
    snapTrade.balancesByAccount.set('st-fid-dual', [
      { currency: 'USD', cashCents: 0, buyingPowerCents: 0, totalCents: 28_500_000 },
    ]);
    snapTrade.activitiesByAccount.set('st-fid-dual', [
      {
        id: 'st-winner-in',
        type: 'DEPOSIT',
        amountCents: 500_000,
        units: null,
        priceCents: null,
        feeCents: 0,
        currency: 'USD',
        symbol: '',
        description: 'ACH deposit',
        tradeDate: '2026-12-26',
        settlementDate: '2026-12-26',
        postedDate: '2026-12-26',
        raw: {},
      },
    ]);
    const stConn = await service.registerSnaptradeUser({ label: 'ST Dual', defaultOwner: 'joint' });
    await service.syncConnection(stConn.id, 'manual');

    const allTxs = (await db.listWealthTransactions()).transactions;
    const chaseAfter = allTxs.find((t) => t.external_tx_id === 'chase-xfer-out')!;
    const stWinner = allTxs.find((t) => t.external_tx_id === 'st-winner-in')!;
    const sfShadow = allTxs.find((t) => t.external_tx_id === 'sf-shadow-in')!;

    assert.equal(chaseAfter.is_transfer, true);
    assert.equal(stWinner.is_transfer, true);
    assert.equal(sfShadow.is_transfer, false);
  });

  it('fails closed with 503 when WEALTH_ENCRYPTION_KEY is missing or WEALTH_SYNC_ENABLED is false', async () => {
    const noKey = makeService({ encryptionKey: null });
    await assert.rejects(
      () =>
        noKey.service.claimSimplefinToken({
          label: 'SF',
          defaultOwner: 'user',
          setupToken: 'dG9rZW4=',
        }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 503,
    );
    await assert.rejects(
      () =>
        noKey.service.registerSnaptradeUser({
          label: 'ST',
          defaultOwner: 'user',
        }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 503,
    );

    const disabled = makeService({ wealthSyncEnabled: false });
    await assert.rejects(
      () =>
        disabled.service.claimSimplefinToken({
          label: 'SF',
          defaultOwner: 'user',
          setupToken: 'dG9rZW4=',
        }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 503,
    );
    await assert.rejects(
      () => disabled.service.syncAll({ trigger: 'manual' }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 503,
    );
  });

  it('maps SimpleFIN claim errors to 400/502 and serializes concurrent connection syncs', async () => {
    const { simpleFin, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });

    simpleFin.claimError = new SimpleFinValidationError('bad token');
    await assert.rejects(
      () =>
        service.claimSimplefinToken({
          label: 'Bad',
          defaultOwner: 'user',
          setupToken: 'bad',
        }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 400,
    );

    simpleFin.claimError = new SimpleFinUpstreamError('bridge down');
    await assert.rejects(
      () =>
        service.claimSimplefinToken({
          label: 'Down',
          defaultOwner: 'user',
          setupToken: 'dG9rZW4=',
        }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 502,
    );

    // Concurrency serialization: second scheduled sync waits for first to complete
    simpleFin.claimError = null;
    simpleFin.fetchResult = { errors: [], accounts: [] };
    const claim = await service.claimSimplefinToken({
      label: 'Lock Test',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });

    let active = 0;
    let maxConcurrent = 0;
    simpleFin.onFetch = async () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
    };

    const [r1, r2] = await Promise.all([
      service.syncConnection(claim.connection.id, 'scheduled'),
      service.syncConnection(claim.connection.id, 'scheduled'),
    ]);
    assert.equal(r1.status, 'success');
    assert.equal(r2.status, 'success');
    assert.equal(maxConcurrent, 1);
  });

  it('aborts background loop cleanly on AbortSignal', async () => {
    const { service } = makeService({
      simplefinSyncIntervalSeconds: 3600,
      snaptradeSyncIntervalSeconds: 3600,
    });
    const controller = new AbortController();
    const loopPromise = service.runBackgroundLoop(controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 15));
    controller.abort();
    await loopPromise;
  });

  it('supports create_new and ignore actions in linkProviderAccount and redacts secrets in sync errors', async () => {
    const nowDate = new Date('2026-12-28T16:00:00Z');
    const { db, simpleFin, snapTrade, service } = makeService({
      now: () => nowDate,
    });

    const stConn = await service.registerSnaptradeUser({
      label: 'ST Portal',
      defaultOwner: 'user',
    });
    const portal = await service.createSnaptradePortalUrl(stConn.id, {
      customRedirect: 'https://w2fu.example.com/settings/integrations',
    });
    assert.match(portal.redirectUrl, /snaptrade\.com/);

    // Prepare pending_review provider accounts for create_new & ignore
    const pending1 = await db.upsertWealthProviderAccount({
      connection_id: stConn.id,
      provider: 'snaptrade',
      external_account_id: 'st-sep-1',
      institution_name: 'Vanguard',
      account_name: 'Vanguard Separate',
      sync_status: 'pending_review',
      raw_balance_cents: 500_000,
    });
    const pending2 = await db.upsertWealthProviderAccount({
      connection_id: stConn.id,
      provider: 'snaptrade',
      external_account_id: 'st-ign-1',
      institution_name: 'Old Bank',
      account_name: 'Closed Checking',
      sync_status: 'pending_review',
      raw_balance_cents: 100,
    });

    const created = await service.linkProviderAccount(pending1.id, { action: 'create_new' });
    assert.equal(created.providerAccount.sync_status, 'linked');
    assert.ok(created.canonicalAccount);
    assert.equal(created.canonicalAccount?.disambiguator, 'snaptrade:st-sep-1');

    const ignored = await service.linkProviderAccount(pending2.id, { action: 'ignore' });
    assert.equal(ignored.providerAccount.sync_status, 'ignored');
    assert.equal(ignored.canonicalAccount, null);

    // Error redaction: leaked credentials in upstream error never persist unredacted
    simpleFin.claimResult = 'https://superuser:supersecretpass@bridge.simplefin.org/simplefin';
    simpleFin.fetchError = new SimpleFinUpstreamError(
      'Failed contacting https://superuser:supersecretpass@bridge.simplefin.org/simplefin/accounts',
    );
    const failedClaim = await service.claimSimplefinToken({
      label: 'Redaction SF',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });
    assert.equal(failedClaim.syncResult.status, 'error');
    assert.ok(!failedClaim.syncResult.errors[0]!.error.includes('supersecretpass'));
    assert.ok(!String(failedClaim.connection.last_error).includes('supersecretpass'));

    // syncAll continues past one failing/rate-limited connection to sync SnapTrade cleanly
    snapTrade.accounts = [];
    const allRes = await service.syncAll({ trigger: 'manual' });
    assert.equal(allRes.status, 'partial');
    assert.equal(allRes.errors.length, 1);
    assert.equal(allRes.runs.length, 2);
  });

  it('uses unique disambiguator in sync so CAD or post-deactivation accounts never collide with existing USD/inactive rows', async () => {
    const { db, simpleFin, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });

    const existingUsd = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Old USD Brokerage',
      account_last4: '1234',
      owner: 'user',
      tax_wrapper: 'taxable',
      currency: 'USD',
      is_active: true,
    });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-cad-1234',
          name: 'Canadian Brokerage',
          currency: 'CAD',
          accountNumberLast4: '1234',
          balanceCents: 5_000_000,
        }),
      ],
    };

    const claim = await service.claimSimplefinToken({
      label: 'SF Cross Currency',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });

    const afterCadAccounts = await db.listAccounts({ activeOnly: false });
    assert.equal(afterCadAccounts.length, 2);
    const cadAcc = afterCadAccounts.find((a) => a.currency === 'CAD');
    assert.ok(cadAcc);
    assert.notEqual(cadAcc.id, existingUsd.id);
    assert.equal(cadAcc.disambiguator, 'simplefin:sf-cad-1234');
    const usdStillIntact = await db.getAccount(existingUsd.id);
    assert.equal(usdStillIntact?.currency, 'USD');
    assert.equal(usdStillIntact?.account_label, 'Old USD Brokerage');

    // Deactivate the original USD account and sync a new USD account sharing (institution, last4, owner)
    await db.updateAccount(existingUsd.id, { is_active: false });
    const nowDate = new Date('2026-12-29T16:00:00Z');
    const nextSimpleFin = new FakeSimpleFinClient();
    const svc = new WealthSyncService({
      db,
      simpleFinClient: nextSimpleFin,
      encryptionKey: TEST_KEY_HEX,
      now: () => nowDate,
    });
    nextSimpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-usd-new-1234',
          name: 'New USD Brokerage',
          currency: 'USD',
          accountNumberLast4: '1234',
          balanceCents: 7_500_000,
        }),
      ],
    };
    const claim2 = await svc.claimSimplefinToken({
      label: 'SF Reactivate Check',
      defaultOwner: 'user',
      setupToken: 'dG9rZW4=',
    });
    assert.ok(claim.connection.id !== claim2.connection.id);

    const allAccounts = await db.listAccounts({ activeOnly: false });
    assert.equal(allAccounts.length, 3);
    const oldInactive = await db.getAccount(existingUsd.id);
    assert.equal(oldInactive?.is_active, false);
    const newUsd = allAccounts.find((a) => a.disambiguator === 'simplefin:sf-usd-new-1234');
    assert.ok(newUsd);
    assert.notEqual(newUsd.id, existingUsd.id);
    assert.equal(newUsd.is_active, true);
    assert.equal(newUsd.currency, 'USD');
  });

  it('rejects linking or merging a provider account into an inactive canonical account', async () => {
    const { db, service } = makeService();
    const conn = await service.registerSnaptradeUser({
      label: 'ST Link Check',
      defaultOwner: 'user',
    });
    const inactiveTarget = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Deactivated Target',
      account_last4: '9999',
      owner: 'user',
      tax_wrapper: 'taxable',
      is_active: false,
    });
    const activeSource = await db.upsertAccount({
      institution: 'Fidelity',
      account_label: 'Active Source',
      account_last4: '8888',
      owner: 'user',
      tax_wrapper: 'taxable',
      is_active: true,
    });
    const pendingPa = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'snaptrade',
      external_account_id: 'st-inactive-pending',
      institution_name: 'Fidelity',
      account_name: 'Pending Brokerage',
      sync_status: 'pending_review',
    });
    const linkedPa = await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'snaptrade',
      external_account_id: 'st-inactive-merge',
      institution_name: 'Fidelity',
      account_name: 'Linked Brokerage',
      canonical_account_id: activeSource.id,
      sync_status: 'linked',
    });

    await assert.rejects(
      () =>
        service.linkProviderAccount(pendingPa.id, {
          action: 'link_existing',
          canonicalAccountId: inactiveTarget.id,
        }),
      (err: unknown) =>
        err instanceof WealthSyncError && err.statusCode === 400 && /inactive/i.test(err.message),
    );
    await assert.rejects(
      () =>
        service.linkProviderAccount(linkedPa.id, {
          action: 'link_existing',
          canonicalAccountId: inactiveTarget.id,
          confirmMerge: true,
        }),
      (err: unknown) =>
        err instanceof WealthSyncError && err.statusCode === 400 && /inactive/i.test(err.message),
    );

    const paAfter = await db.getWealthProviderAccount(pendingPa.id);
    assert.equal(paAfter?.sync_status, 'pending_review');
    assert.equal(paAfter?.canonical_account_id, null);
    const linkedAfter = await db.getWealthProviderAccount(linkedPa.id);
    assert.equal(linkedAfter?.canonical_account_id, activeSource.id);
    assert.equal((await db.getAccount(activeSource.id))?.is_active, true);
  });

  it('preserves unavailable cost basis on SnapTrade re-sync even when averagePurchasePriceCents is present', async () => {
    const { db, snapTrade, service } = makeService({
      now: () => new Date('2026-12-28T16:00:00Z'),
    });
    const stConn = await service.registerSnaptradeUser({
      label: 'ST Unavailable Basis',
      defaultOwner: 'user',
    });
    snapTrade.accounts = [makeSnapTradeAccount({ id: 'st-unavail-1', accountNumberLast4: '5150' })];
    snapTrade.balancesByAccount.set('st-unavail-1', [
      { currency: 'USD', cashCents: 0, buyingPowerCents: 0, totalCents: 2_800_000 },
    ]);
    snapTrade.positionsByAccount.set('st-unavail-1', [
      {
        externalHoldingKey: 'st-vti-unavail',
        symbol: 'VTI',
        securityName: 'Vanguard Total Stock Market ETF',
        assetType: 'etf',
        currency: 'USD',
        units: '100',
        priceCents: 280_00,
        marketValueCents: 2_800_000,
        averagePurchasePriceCents: 210_00,
        openPnlCents: 700_000,
      },
    ]);

    await service.syncConnection(stConn.id, 'manual');
    const holding = (await db.listWealthHoldings())[0]!;
    assert.equal(holding.cost_basis_total_cents, 2_100_000);

    await db.updateWealthHolding(holding.id, {
      cost_basis_mode: 'unavailable',
      cost_basis_total_cents: null,
      cost_basis_per_share_cents: null,
      cost_basis_needs_review: false,
    });

    await service.syncConnection(stConn.id, 'manual');
    const afterResync = await db.getWealthHolding(holding.id);
    assert.equal(afterResync?.cost_basis_mode, 'unavailable');
    assert.equal(afterResync?.cost_basis_total_cents, null);
    assert.equal(afterResync?.cost_basis_per_share_cents, null);
    assert.equal(afterResync?.cost_basis_needs_review, false);
  });

  it('falls back to balances-only=1 on SimpleFIN timeout and preserves existing SimpleFIN holdings when omitted', async () => {
    let nowDate = new Date('2026-12-28T10:00:00Z');
    const { db, simpleFin, service } = makeService({
      now: () => nowDate,
      simplefinTimeoutMs: 90_000,
    });

    // 1. Initial successful sync stores account + holding
    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sf-big-1',
          name: 'Fidelity Brokerage (1234)',
          accountNumberLast4: '1234',
          balanceCents: 10_000_000,
          balanceDateUnix: Math.floor(Date.parse('2026-12-28T09:00:00Z') / 1000),
          holdings: [
            {
              id: 'h-vti',
              symbol: 'VTI',
              description: 'Vanguard Total Stock',
              currency: 'USD',
              shares: '100',
              marketValueCents: 10_000_000,
              costBasisCents: 8_000_000,
              purchasePriceCents: null,
              createdUnix: null,
            },
          ],
          transactions: [],
        }),
      ],
    };
    const claimed = await service.claimSimplefinToken({
      label: 'Big SimpleFIN',
      defaultOwner: 'user',
      setupToken: 'tok-big',
    });
    assert.equal((await db.listWealthHoldings()).length, 1);

    // 2. Next sync times out on full fetch; fallback balancesOnly=true succeeds with updated balance & empty holdings
    nowDate = new Date('2026-12-28T12:00:00Z');
    simpleFin.onFetch = async (opts) => {
      if (!opts?.balancesOnly) {
        throw new SimpleFinTimeoutError('SimpleFIN request timed out');
      }
      return {
        errors: [],
        accounts: [
          makeSimpleFinAccount({
            id: 'sf-big-1',
            name: 'Fidelity Brokerage (1234)',
            accountNumberLast4: '1234',
            balanceCents: 10_250_000,
            balanceDateUnix: Math.floor(Date.parse('2026-12-28T11:30:00Z') / 1000),
            holdings: [],
            transactions: [],
          }),
        ],
      };
    };

    const res = await service.syncConnection(claimed.connection.id, 'manual');
    assert.equal(res.status, 'partial');
    assert.ok(res.warnings.some((w) => /balances-only fallback/i.test(w)));
    assert.equal(simpleFin.fetchCalls.at(-1)?.opts?.balancesOnly, true);

    // Balance snapshot updated to $102,500 AND prior SimpleFIN holding preserved intact!
    const accts = await db.listAccounts({ activeOnly: true });
    const snaps = await db.listWealthBalanceSnapshots({ accountIds: [accts[0]!.id] });
    assert.equal(snaps.at(-1)?.balance_cents, 10_250_000);
    const holdings = await db.listWealthHoldings({ accountIds: [accts[0]!.id] });
    assert.equal(holdings.length, 1);
    assert.equal(holdings[0]?.symbol, 'VTI');

    // Quota incremented for both full attempt and fallback (1 + 2 = 3 total today)
    const connAfter = await db.getWealthConnection(claimed.connection.id);
    assert.equal(connAfter?.requests_today_count, 3);
  });

  it('does not exceed SimpleFIN daily quota during timeout fallback when at limit', async () => {
    const nowDate = new Date('2026-12-28T12:00:00Z');
    const { db, simpleFin, service } = makeService({ now: () => nowDate });
    const claimed = await service.claimSimplefinToken({
      label: 'Quota Edge',
      defaultOwner: 'user',
      setupToken: 'tok-q',
    });

    // Set requests_today_count to 19 (1 remaining -> full sync hits 20 -> no fallback call allowed)
    await db.updateWealthConnectionSyncState(claimed.connection.id, {
      requests_today_count: SIMPLEFIN_DAILY_REQUEST_LIMIT - 1,
      requests_today_date: '2026-12-28',
      last_synced_at: '2026-12-28T10:00:00Z',
    });
    const callsBefore = simpleFin.fetchCalls.length;
    simpleFin.onFetch = async () => {
      throw new SimpleFinTimeoutError('SimpleFIN request timed out');
    };

    const res = await service.syncConnection(claimed.connection.id, 'manual');
    assert.equal(res.status, 'error');
    assert.equal(simpleFin.fetchCalls.length, callsBefore + 1);
    assert.match(res.errors[0]?.error ?? '', /quota/i);
  });

  it('runs async sync jobs non-blockingly, deduplicates concurrent runs, and allows global sync when only SimpleFIN is in cooldown', async () => {
    const nowDate = new Date('2026-12-28T12:00:00Z');
    const { snapTrade, simpleFin, service } = makeService({ now: () => nowDate });

    // Claim SimpleFIN async -> returns running job immediately
    let releaseSf!: () => void;
    const sfGate = new Promise<void>((r) => {
      releaseSf = r;
    });
    simpleFin.onFetch = async () => {
      await sfGate;
    };
    const claimedAsync = await service.claimSimplefinTokenAsync({
      label: 'SF Async',
      defaultOwner: 'user',
      setupToken: 'tok-async',
    });
    assert.equal(claimedAsync.syncJob.status, 'running');
    assert.equal(service.getActiveSyncJobCount(), 1);

    // Duplicate startAsyncSync for same connection returns the same running job_id
    const dupJob = await service.startAsyncSync({ connectionId: claimedAsync.connection.id });
    assert.equal(dupJob.job_id, claimedAsync.syncJob.job_id);

    releaseSf();
    // Wait for async job completion
    for (let i = 0; i < 40; i += 1) {
      const st = service.getSyncJobStatus(claimedAsync.syncJob.job_id);
      if (st && st.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const doneJob = service.getSyncJobStatus(claimedAsync.syncJob.job_id);
    assert.equal(doneJob?.status, 'success');
    assert.equal(service.getActiveSyncJobCount(), 0);

    // SimpleFIN is now in 15-min cooldown: connection-specific async sync throws 429
    await assert.rejects(
      () => service.startAsyncSync({ connectionId: claimedAsync.connection.id }),
      (err: unknown) => err instanceof WealthSyncError && err.statusCode === 429,
    );

    // Add an active SnapTrade connection -> global startAsyncSync() should succeed (not 429!)
    await service.registerSnaptradeUser({ label: 'ST Active', defaultOwner: 'user' });
    snapTrade.accounts = [];
    const globalJob = await service.startAsyncSync();
    assert.equal(globalJob.connection_id, null);
    for (let i = 0; i < 40; i += 1) {
      const st = service.getSyncJobStatus(globalJob.job_id);
      if (st && st.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const globalDone = service.getSyncJobStatus(globalJob.job_id);
    assert.ok(globalDone && globalDone.status !== 'running');
  });

  it('categorizes Shareworks / Morgan Stanley at Work equity plans and unvested RSU accounts accurately without breaking SnapTrade/retail brokerages', async () => {
    assert.equal(normalizeInstitutionKey('Shareworks by Morgan Stanley'), 'shareworks');
    assert.equal(normalizeInstitutionKey('Morgan Stanley at Work'), 'shareworks');
    assert.equal(normalizeInstitutionKey('Solium Shareworks'), 'shareworks');
    assert.equal(
      normalizeInstitutionKey('Morgan Stanley', { orgDomain: 'atwork.morganstanley.com' }),
      'shareworks',
    );
    // Retail Morgan Stanley stays distinct
    assert.equal(normalizeInstitutionKey('Morgan Stanley'), 'morgan stanley');

    // 1. Pure unvested RSU account -> rsu_vesting, excluded from Net Worth by default
    const unvestedClass = inferAccountClassificationWithRsu(
      'Shareworks by Morgan Stanley',
      'Unvested RSUs (5610)',
      'investment',
      17_500_000,
      { availableBalanceCents: 0, provider: 'simplefin' },
    );
    assert.equal(unvestedClass.accountSubtype, 'rsu_vesting');
    assert.equal(unvestedClass.includeInNetWorth, false);
    assert.equal(unvestedClass.rsuBalanceMode, 'exclude_unvested');

    // 2. Bundled SimpleFIN Shareworks account (balance > available > 0) -> equity_plan + available_only
    const bundledClass = inferAccountClassificationWithRsu(
      'Morgan Stanley at Work',
      'Equity Awards (5610)',
      'investment',
      24_000_000,
      { availableBalanceCents: 6_500_000, provider: 'simplefin' },
    );
    assert.equal(bundledClass.accountSubtype, 'equity_plan');
    assert.equal(bundledClass.includeInNetWorth, true);
    assert.equal(bundledClass.rsuBalanceMode, 'available_only');

    // 3. SnapTrade ESPP / Stock Plan account with cash < total must NEVER auto-select available_only
    const snapClass = inferAccountClassificationWithRsu(
      'Fidelity',
      'Employee Stock Plan',
      'brokerage',
      24_000_000,
      { availableBalanceCents: 500_000, provider: 'snaptrade' },
    );
    assert.equal(snapClass.accountSubtype, 'equity_plan');
    assert.equal(snapClass.rsuBalanceMode, 'full_balance');

    // 4. Self-healing on re-sync updates previously miscategorized Shareworks account while respecting user edits
    const nowDate = new Date('2026-12-28T16:00:00Z');
    const { db, simpleFin, service } = makeService({ now: () => nowDate });
    const conn = (
      await service.claimSimplefinToken({
        label: 'SF Shareworks',
        defaultOwner: 'user',
        setupToken: 'tok-sw',
      })
    ).connection;

    // Seed a legacy miscategorized Shareworks account (subtype='general', include_in_net_worth=true)
    const legacyAcc = await db.upsertAccount({
      institution: 'Shareworks by Morgan Stanley',
      account_label: 'Unvested RSUs (5610)',
      account_last4: '5610',
      owner: 'user',
      tax_wrapper: 'taxable',
      account_subtype: 'general',
      rsu_balance_mode: 'full_balance',
      include_in_net_worth: true,
      source_kind: 'simplefin',
      disambiguator: 'simplefin:sw-unvested-1',
    });
    await db.upsertWealthProviderAccount({
      connection_id: conn.id,
      provider: 'simplefin',
      external_account_id: 'sw-unvested-1',
      institution_name: 'Shareworks by Morgan Stanley',
      account_name: 'Unvested RSUs (5610)',
      account_number_last4: '5610',
      canonical_account_id: legacyAcc.id,
      sync_status: 'linked',
    });

    simpleFin.fetchResult = {
      errors: [],
      accounts: [
        makeSimpleFinAccount({
          id: 'sw-unvested-1',
          name: 'Unvested RSUs (5610)',
          accountNumberLast4: '5610',
          org: {
            id: 'shareworks.solium.com',
            name: 'Shareworks by Morgan Stanley',
            domain: 'shareworks.solium.com',
            url: '',
            sfinUrl: '',
          },
          balanceCents: 17_500_000,
          availableBalanceCents: 0,
        }),
      ],
    };

    await service.syncConnection(conn.id, 'scheduled');
    const healed = await db.getAccount(legacyAcc.id);
    assert.equal(healed?.account_subtype, 'rsu_vesting');
    assert.equal(healed?.rsu_balance_mode, 'exclude_unvested');
    assert.equal(healed?.include_in_net_worth, false);

    // If user manually switches it back and stamps classification_user_edited, next sync preserves their choice
    await db.updateAccount(legacyAcc.id, {
      account_subtype: 'equity_plan',
      rsu_balance_mode: 'full_balance',
      include_in_net_worth: true,
    });
    const pa = (await db.listWealthProviderAccounts({ canonicalAccountId: legacyAcc.id }))[0]!;
    await db.upsertWealthProviderAccount({
      ...pa,
      metadata_json: { ...(pa.metadata_json ?? {}), classification_user_edited: true },
    });
    await service.syncConnection(conn.id, 'scheduled');
    const preserved = await db.getAccount(legacyAcc.id);
    assert.equal(preserved?.account_subtype, 'equity_plan');
    assert.equal(preserved?.rsu_balance_mode, 'full_balance');
    assert.equal(preserved?.include_in_net_worth, true);
  });
});
