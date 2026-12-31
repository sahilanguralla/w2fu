import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { REQUIRED_SCHEMA_TABLES } from '../src/db.js';
import { listMigrationFiles } from '../src/db-migrate.js';
import {
  ActualBudgetClient,
  ActualBudgetValidationError,
  resolveActualCacheDir,
  validateActualServerUrl,
  type ActualBudgetClientLike,
  type ActualBudgetRulesSnapshot,
} from '../src/spends/actual-budget-client.js';
import {
  buildCategorizationEngine,
  compileSafeRuleRegex,
  extractMccFromMetadata,
  isSafeRuleRegex,
  mapMccToCanonicalBucket,
} from '../src/spends/categorization-engine.js';
import { filterSpendingWindow } from '../src/spends/spending-filter.js';
import { SpendsService } from '../src/spends/spends-service.js';
import { FakeDatabase } from './helpers/fake-db.js';

const TEST_KEY_HEX = randomBytes(32).toString('hex');

describe('Spends Migration 008 & Schema Readiness', () => {
  it('discovers idempotent 008_spends_and_actual_rules.sql with all 4 tables, 12 built-ins, and wealth_transactions columns', () => {
    const files = listMigrationFiles();
    const m008 = files.find((f) => f.name === '008_spends_and_actual_rules.sql');
    assert.ok(m008, 'Expected 008_spends_and_actual_rules.sql to exist');

    const sql = readFileSync(m008.fullPath, 'utf8');
    for (const table of [
      'actual_budget_connections',
      'spend_categories',
      'actual_budget_payees',
      'spend_categorization_rules',
    ]) {
      assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\b`, 'i'));
      assert.ok(REQUIRED_SCHEMA_TABLES.includes(table), `REQUIRED_SCHEMA_TABLES missing ${table}`);
    }

    assert.match(sql, /ON CONFLICT DO NOTHING/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS\s+spend_category_id\b/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS\s+spend_category_source\b/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS\s+spend_category_locked\b/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS\s+normalized_payee\b/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS\s+mcc_code\b/i);
    assert.match(sql, /wealth_transactions_spend_category_source_check/i);
    assert.match(sql, /idx_wealth_transactions_spend_category/i);
  });
});

describe('Shared Spending Filter — Boundary ±5-Day Transfer Buffer & Refund Netting', () => {
  it('excludes a day-1 checking debit matched to a credit-card payment credit 3 days before startDate', async () => {
    const db = new FakeDatabase();
    const checking = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Chase Checking',
      owner: 'joint',
      tax_wrapper: 'taxable',
      account_subtype: 'checking',
      disambiguator: 'sf:chk-1',
    });
    const card = await db.upsertAccount({
      institution: 'Chase',
      account_label: 'Sapphire Reserve',
      owner: 'joint',
      tax_wrapper: 'credit_card',
      account_subtype: 'credit_card',
      account_kind: 'liability',
      disambiguator: 'sf:cc-1',
    });

    // Period window: 2026-11-01 to 2026-11-30
    // Checking debit on 2026-11-01 with generic label (not matching CC regex!) paired with
    // CC positive credit 3 days earlier (2026-10-29) outside the period window.
    await db.upsertWealthTransactions([
      {
        account_id: card.id,
        provider: 'simplefin',
        external_tx_id: 'cc-pmt-credit-oct29',
        posted_date: '2026-10-29',
        amount_cents: 150_000,
        payee: 'ACH Credit 9912',
        description: 'Received Funds',
        tx_type: 'other',
        is_transfer: false,
      },
      {
        account_id: checking.id,
        provider: 'simplefin',
        external_tx_id: 'chk-debit-nov01',
        posted_date: '2026-11-01',
        amount_cents: -150_000,
        payee: 'ACH Debit 9912',
        description: 'Monthly Settlement',
        tx_type: 'expense',
        is_transfer: false,
      },
      {
        account_id: card.id,
        provider: 'simplefin',
        external_tx_id: 'cc-grocery-nov05',
        posted_date: '2026-11-05',
        amount_cents: -25_000,
        payee: 'Trader Joes #123',
        description: 'Groceries',
        tx_type: 'expense',
        is_transfer: false,
      },
      {
        account_id: card.id,
        provider: 'simplefin',
        external_tx_id: 'cc-refund-nov10',
        posted_date: '2026-11-10',
        amount_cents: 5_000,
        payee: 'Nordstrom Return',
        description: 'Merchandise Return Credit',
        tx_type: 'other',
        is_transfer: false,
      },
    ]);

    const res = await filterSpendingWindow({
      db,
      owner: 'overall',
      includeHalfJoint: false,
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });

    assert.equal(res.transactionCount, 1);
    assert.equal(res.excludedCount, 1);
    assert.equal(res.qualifyingOutflows[0]!.tx.external_tx_id, 'cc-grocery-nov05');
    assert.equal(res.grossSpendCents, 25_000);
    assert.equal(res.refundOffsetCents, 5_000);
    assert.equal(res.totalSpendCents, 20_000);
    assert.equal(res.totalSpendCents, Math.max(0, res.grossSpendCents - res.refundOffsetCents));
  });
});

describe('Actual Budget URL Validation, Cache Containment & Read-Only Lifecycle', () => {
  it('enforces HTTPS by default, rejects credentials/metadata IPs, and respects allowHttp & allowedHosts', () => {
    assert.equal(
      validateActualServerUrl('https://actual.example.com/'),
      'https://actual.example.com',
    );
    assert.throws(
      () => validateActualServerUrl('http://actual.local:5006'),
      ActualBudgetValidationError,
    );
    assert.equal(
      validateActualServerUrl('http://actual.local:5006/', { allowHttp: true }),
      'http://actual.local:5006',
    );
    assert.throws(
      () => validateActualServerUrl('https://user:pass@actual.example.com'),
      ActualBudgetValidationError,
    );
    assert.throws(
      () => validateActualServerUrl('https://169.254.169.254/latest/meta-data'),
      ActualBudgetValidationError,
    );
    assert.throws(
      () => validateActualServerUrl('http://169.254.10.20:5006', { allowHttp: true }),
      ActualBudgetValidationError,
    );
    assert.throws(
      () =>
        validateActualServerUrl('https://evil.example.com', {
          allowedHosts: ['actual.example.com'],
        }),
      ActualBudgetValidationError,
    );
    assert.equal(
      validateActualServerUrl('https://actual.example.com:5006', {
        allowedHosts: ['actual.example.com:5006'],
      }),
      'https://actual.example.com:5006',
    );
  });

  it('contains cache directories strictly inside <cacheDir>/actual-budget/<id>', () => {
    const base = '/tmp/w2fu-cache-test';
    const resolved = resolveActualCacheDir(base, 42);
    assert.equal(resolved, path.resolve(base, 'actual-budget', '42'));
    assert.throws(() => resolveActualCacheDir(base, 0), ActualBudgetValidationError);
    assert.throws(() => resolveActualCacheDir(base, -1), ActualBudgetValidationError);
  });

  it('runs read-only Actual lifecycle (init -> downloadBudget -> get* -> shutdown) and excludes transfer payees', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'w2fu-actual-client-'));
    const calls: string[] = [];
    try {
      const client = new ActualBudgetClient({
        cacheDir: tmp,
        allowHttp: false,
        loadApiModule: async () => ({
          async init() {
            calls.push('init');
          },
          async downloadBudget(syncId) {
            calls.push(`downloadBudget:${syncId}`);
          },
          async getCategoryGroups() {
            calls.push('getCategoryGroups');
            return [{ id: 'grp-1', name: 'Everyday', is_income: false, hidden: false }];
          },
          async getCategories() {
            calls.push('getCategories');
            return [
              {
                id: 'cat-1',
                name: 'Food & Dining',
                group_id: 'grp-1',
                is_income: false,
                hidden: false,
              },
            ];
          },
          async getPayees() {
            calls.push('getPayees');
            return [
              { id: 'p-1', name: 'Blue Bottle Coffee', transfer_acct: null },
              { id: 'p-xfer', name: 'Transfer: Checking', transfer_acct: 'acct-1' },
            ];
          },
          async getRules() {
            calls.push('getRules');
            return [
              {
                id: 'r-1',
                stage: 'pre',
                conditionsOp: 'and',
                conditions: [{ field: 'imported_payee', op: 'contains', value: 'BLUE BOTTLE' }],
                actions: [{ op: 'set', field: 'payee', value: 'p-1' }],
              },
            ];
          },
          async shutdown() {
            calls.push('shutdown');
          },
        }),
      });

      const snap = await client.fetchRulesSnapshot({
        connectionId: 7,
        serverUrl: 'https://actual.example.com',
        serverPassword: 'super-secret-actual-password',
        budgetSyncId: 'sync-id-123',
      });

      assert.equal(calls[0], 'init');
      assert.equal(calls[1], 'downloadBudget:sync-id-123');
      assert.equal(calls[calls.length - 1], 'shutdown');
      assert.equal(snap.categories.length, 1);
      assert.equal(snap.categories[0]!.group_name, 'Everyday');
      assert.equal(snap.payees.length, 1);
      assert.equal(snap.payees[0]!.id, 'p-1');
      assert.equal(snap.rules.length, 1);
      assert.equal(snap.rules[0]!.stage, 'pre');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Categorization Engine — Precedence, Actual 3-Stage Rules, ReDoS Guard, MCC & Keywords', () => {
  it('blocks ReDoS-prone nested quantifier regexes and oversized patterns without hanging', () => {
    assert.equal(isSafeRuleRegex('(a+)+$'), false);
    assert.equal(isSafeRuleRegex('(a*)*b'), false);
    assert.equal(isSafeRuleRegex('(\\w+)+'), false);
    assert.equal(isSafeRuleRegex('(foo|fo)+$'), false);
    assert.equal(isSafeRuleRegex('a'.repeat(121)), false);
    assert.equal(compileSafeRuleRegex('(a+)+$'), null);

    // Safe regexes compile cleanly
    assert.equal(isSafeRuleRegex('^TRADER JOE.?S'), true);
    const re = compileSafeRuleRegex('^TRADER JOE.?S');
    assert.ok(re);
    assert.equal(re.test("TRADER JOE'S #104"), true);
  });

  it('extracts MCC from multiple SimpleFIN metadata shapes and maps ISO 18245 codes', () => {
    assert.equal(extractMccFromMetadata({ mcc: '5411' }), '5411');
    assert.equal(extractMccFromMetadata({ merchant_category_code: 5812 }), '5812');
    assert.equal(extractMccFromMetadata({ merchant: { mcc: '4511' } }), '4511');
    assert.equal(mapMccToCanonicalBucket('5411'), 'Groceries');
    assert.equal(mapMccToCanonicalBucket('5812'), 'Dining & Coffee');
    assert.equal(mapMccToCanonicalBucket('3050'), 'Travel');
    assert.equal(mapMccToCanonicalBucket('8011'), 'Healthcare');
  });

  it('applies exact precedence: Manual Lock > Custom Rule > Actual pre/main/post > MCC > Keyword > None and resolves to Actual categories when synced', async () => {
    const db = new FakeDatabase();
    const conn = await db.upsertActualBudgetConnection({
      label: 'Actual',
      server_url: 'https://actual.example.com',
      budget_sync_id: 'sync-1',
      has_encryption_password: false,
      encrypted_credentials: 'stub',
    });

    await db.syncActualBudgetSnapshot(conn.id, {
      categories: [
        {
          external_id: 'act-cat-coffee',
          name: 'Coffee & Cafes',
          group_name: 'Food',
          is_income: false,
          is_hidden: false,
          sort_order: 10,
        },
        {
          external_id: 'act-cat-groceries',
          name: 'Groceries',
          group_name: 'Food',
          is_income: false,
          is_hidden: false,
          sort_order: 20,
        },
        {
          external_id: 'act-cat-travel',
          name: 'Travel',
          group_name: 'Fun',
          is_income: false,
          is_hidden: false,
          sort_order: 30,
        },
      ],
      payees: [{ external_id: 'act-payee-bb', name: 'Blue Bottle Coffee', transfer_acct: null }],
      rules: [
        // Stage 1 (pre): normalize imported_payee -> Actual payee UUID
        {
          external_id: 'act-rule-pre',
          stage: 'pre',
          conditions_op: 'and',
          conditions_json: [{ field: 'imported_payee', op: 'contains', value: 'SQ *BLUE BOTTLE' }],
          actions_json: [{ op: 'set', field: 'payee', value: 'act-payee-bb' }],
          target_category_external_id: null,
          priority: 10,
        },
        // Stage 2 (main): match resolved payee UUID -> set category
        {
          external_id: 'act-rule-main',
          stage: 'main',
          conditions_op: 'and',
          conditions_json: [{ field: 'payee', op: 'is', value: 'act-payee-bb' }],
          actions_json: [{ op: 'set', field: 'category', value: 'act-cat-coffee' }],
          target_category_external_id: 'act-cat-coffee',
          priority: 20,
        },
        // Malicious ReDoS rule that must be safely ignored without hanging
        {
          external_id: 'act-rule-redos',
          stage: 'main',
          conditions_op: 'and',
          conditions_json: [{ field: 'imported_payee', op: 'matches', value: '(a+)+$' }],
          actions_json: [{ op: 'set', field: 'category', value: 'act-cat-travel' }],
          target_category_external_id: 'act-cat-travel',
          priority: 25,
        },
      ],
    });

    const categories = await db.listSpendCategories({ includeHidden: true, includeIncome: true });
    const actualCoffee = categories.find((c) => c.external_id === 'act-cat-coffee')!;
    const actualGroceries = categories.find((c) => c.external_id === 'act-cat-groceries')!;
    const actualTravel = categories.find((c) => c.external_id === 'act-cat-travel')!;
    const builtinShopping = categories.find(
      (c) => c.source === 'builtin' && c.name === 'Shopping',
    )!;

    // Create a local custom rule that takes priority over Actual rules
    await db.createSpendCategorizationRule({
      source: 'custom',
      conditions_json: [
        { field: 'payee_or_description', op: 'contains', value: 'SQ *BLUE BOTTLE MERCH' },
      ],
      target_category_id: builtinShopping.id,
      priority: 10,
    });

    const rules = await db.listSpendCategorizationRules({ enabledOnly: true });
    const payees = await db.listActualBudgetPayees();
    const engine = buildCategorizationEngine({ categories, rules, payees });

    const baseTx = {
      id: 1,
      account_id: 1,
      provider: 'simplefin' as const,
      external_tx_id: 'tx-1',
      posted_date: '2026-12-01',
      transacted_at: null,
      amount_cents: -850,
      currency: 'USD',
      payee: '',
      description: '',
      tx_type: 'expense' as const,
      is_pending: false,
      is_transfer: false,
      user_edited: false,
      tag: '',
      raw_metadata_json: {},
      spend_category_id: null,
      spend_category_source: 'none' as const,
      spend_category_locked: false,
      normalized_payee: '',
      mcc_code: '',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    };

    // 1. Locked manual category stays untouched
    const lockedRes = engine.categorize({
      ...baseTx,
      payee: 'SQ *BLUE BOTTLE',
      spend_category_id: actualTravel.id,
      spend_category_source: 'manual',
      spend_category_locked: true,
    });
    assert.equal(lockedRes.skippedLocked, true);
    assert.equal(lockedRes.categoryId, actualTravel.id);

    // 2. Local custom rule wins over Actual rule
    const customRes = engine.categorize({
      ...baseTx,
      payee: 'SQ *BLUE BOTTLE MERCH',
    });
    assert.equal(customRes.source, 'custom_rule');
    assert.equal(customRes.categoryId, builtinShopping.id);

    // 3. Actual pre -> main rule resolves payee UUID and sets Actual category + normalized_payee
    const actualRes = engine.categorize({
      ...baseTx,
      payee: 'SQ *BLUE BOTTLE SF',
    });
    assert.equal(actualRes.source, 'actual_rule');
    assert.equal(actualRes.categoryId, actualCoffee.id);
    assert.equal(actualRes.normalizedPayee, 'Blue Bottle Coffee');

    // 4. ReDoS payload completes instantaneously and does not match malicious rule
    const startMs = Date.now();
    const redosRes = engine.categorize({
      ...baseTx,
      payee: `${'a'.repeat(40)}!`,
    });
    assert.ok(Date.now() - startMs < 200, 'ReDoS guard should prevent backtracking');
    assert.equal(redosRes.categoryId, null);
    assert.equal(redosRes.source, 'none');

    // 5. SimpleFIN MCC resolves to matching active Actual category first (Unified taxonomy)
    const mccRes = engine.categorize({
      ...baseTx,
      payee: 'LOCAL CORNER MARKET',
      raw_metadata_json: { mcc: '5411' },
    });
    assert.equal(mccRes.source, 'mcc');
    assert.equal(mccRes.mccCode, '5411');
    assert.equal(mccRes.categoryId, actualGroceries.id);

    // 6. Keyword fallback resolves to matching active Actual category first
    const kwRes = engine.categorize({
      ...baseTx,
      payee: 'DELTA AIR LINES',
    });
    assert.equal(kwRes.source, 'keyword');
    assert.equal(kwRes.categoryId, actualTravel.id);
  });
});

describe('Locked-Override Preservation on Actual Sync Category Removal & Disconnect', () => {
  it('promotes Actual categories referenced by locked manual transactions to custom instead of deleting them', async () => {
    const db = new FakeDatabase();
    const card = await db.upsertAccount({
      institution: 'Amex',
      account_label: 'Amex Gold',
      owner: 'user',
      tax_wrapper: 'credit_card',
      account_subtype: 'credit_card',
      account_kind: 'liability',
      disambiguator: 'sf:amex-1',
    });
    const [txLocked, txUnlocked] = await db.upsertWealthTransactions([
      {
        account_id: card.id,
        provider: 'simplefin',
        external_tx_id: 'tx-locked-1',
        posted_date: '2026-12-10',
        amount_cents: -4500,
        payee: 'Specialty Roaster',
        description: 'Coffee beans',
        tx_type: 'expense',
      },
      {
        account_id: card.id,
        provider: 'simplefin',
        external_tx_id: 'tx-unlocked-1',
        posted_date: '2026-12-11',
        amount_cents: -12000,
        payee: 'Whole Foods Market',
        description: 'Groceries',
        tx_type: 'expense',
      },
    ]);

    let currentSnapshot: ActualBudgetRulesSnapshot = {
      categoryGroups: [{ id: 'g1', name: 'Lifestyle', is_income: false, hidden: false }],
      categories: [
        {
          id: 'cat-artisan',
          name: 'Artisan Coffee',
          group_id: 'g1',
          group_name: 'Lifestyle',
          is_income: false,
          hidden: false,
        },
        {
          id: 'cat-food',
          name: 'Organic Groceries',
          group_id: 'g1',
          group_name: 'Lifestyle',
          is_income: false,
          hidden: false,
        },
      ],
      payees: [],
      rules: [
        {
          id: 'r-wf',
          stage: 'main',
          conditions_op: 'and',
          conditions: [{ field: 'imported_payee', op: 'contains', value: 'Whole Foods' }],
          actions: [{ op: 'set', field: 'category', value: 'cat-food' }],
        },
      ],
    };

    const mockClient: ActualBudgetClientLike = {
      validateServerUrl: (u) => validateActualServerUrl(u),
      fetchRulesSnapshot: async () => currentSnapshot,
    };

    const svc = new SpendsService({
      db,
      cacheDir: tmpdir(),
      encryptionKey: TEST_KEY_HEX,
      actualBudgetClient: mockClient,
      now: () => new Date('2026-12-20T12:00:00Z'),
    });

    await svc.saveActualConfig({
      label: 'Household Actual',
      serverUrl: 'https://actual.example.com',
      serverPassword: 'actual-password-123',
      budgetSyncId: 'sync-abc',
    });
    const sync1 = await svc.syncActualRules();
    assert.equal(sync1.categories_synced, 2);

    const catsAfterSync1 = await db.listSpendCategories();
    const artisanCat = catsAfterSync1.find((c) => c.external_id === 'cat-artisan')!;
    const foodCat = catsAfterSync1.find((c) => c.external_id === 'cat-food')!;
    assert.ok(artisanCat);
    assert.ok(foodCat);

    // Manually lock txLocked to `Artisan Coffee`
    await svc.updateTransactionCategory(txLocked!.id, { categoryId: artisanCat.id });
    const unlockedAfterSync1 = await db.getWealthTransaction(txUnlocked!.id);
    assert.equal(unlockedAfterSync1?.spend_category_id, foodCat.id);
    assert.equal(unlockedAfterSync1?.spend_category_source, 'actual_rule');

    // Now Actual removes `cat-artisan` on next sync!
    currentSnapshot = {
      ...currentSnapshot,
      categories: currentSnapshot.categories.filter((c) => c.id !== 'cat-artisan'),
    };
    const sync2 = await svc.syncActualRules();
    assert.equal(sync2.promoted_locked_categories_count, 1);

    const promotedArtisan = await db.getSpendCategory(artisanCat.id);
    assert.ok(promotedArtisan, 'Locked category must survive Actual removal');
    assert.equal(promotedArtisan.source, 'custom');
    assert.equal(promotedArtisan.external_id, null);
    assert.equal(promotedArtisan.connection_id, null);

    const lockedTxAfterSync2 = await db.getWealthTransaction(txLocked!.id);
    assert.equal(lockedTxAfterSync2?.spend_category_id, artisanCat.id);
    assert.equal(lockedTxAfterSync2?.spend_category_locked, true);

    // Now disconnect Actual completely: unreferenced `cat-food` is deleted and unlocked tx re-categorizes to built-in Groceries via keyword!
    const delRes = await svc.deleteActualConnection();
    assert.equal(delRes.deleted, true);
    assert.equal(await db.getSpendCategory(foodCat.id), null);
    assert.ok(await db.getSpendCategory(artisanCat.id));

    const unlockedAfterDisconnect = await db.getWealthTransaction(txUnlocked!.id);
    assert.ok(unlockedAfterDisconnect);
    assert.equal(unlockedAfterDisconnect.spend_category_source, 'keyword');
    assert.ok(
      unlockedAfterDisconnect.spend_category_id !== null &&
        unlockedAfterDisconnect.spend_category_id !== undefined,
    );
    const assignedCat = await db.getSpendCategory(unlockedAfterDisconnect.spend_category_id);
    assert.equal(assignedCat?.name, 'Groceries');
    assert.equal(assignedCat?.source, 'builtin');
  });
});
