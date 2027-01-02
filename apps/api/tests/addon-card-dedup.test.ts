import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AccountRecord, WealthTransactionRecord } from '@w2fu/shared';
import { filterSpendingWindow } from '../src/spends/spending-filter.js';
import {
  matchAddonTransactions,
  reconcileAddonCardDuplicates,
} from '../src/wealth/addon-card-dedup.js';
import { FakeDatabase } from './helpers/fake-db.js';

function tx(
  id: number,
  amount_cents: number,
  posted_date = '2026-12-30',
  description = 'Coffee shop',
): WealthTransactionRecord {
  return {
    id,
    account_id: id < 100 ? 1 : 2,
    provider: 'simplefin',
    external_tx_id: String(id),
    posted_date,
    transacted_at: null,
    amount_cents,
    currency: 'USD',
    payee: description,
    description,
    tx_type: 'expense',
    is_pending: false,
    is_transfer: false,
    user_edited: false,
    tag: '',
    raw_metadata_json: {},
    created_at: '',
    updated_at: '',
  };
}

describe('add-on card matching', () => {
  it('matches charges and refunds with posting lag and preserves one-to-one assignments', () => {
    const result = matchAddonTransactions(
      [tx(1, -1250), tx(2, -1250), tx(3, 500, '2026-12-31', 'Refund store')],
      [tx(101, -1250, '2026-12-29'), tx(102, 500, '2026-12-30', 'Refund store')],
    );
    assert.equal(result.size, 2);
    assert.equal([...result.values()].filter((id) => id === 101).length, 1);
    assert.equal(result.get(3), 102);
  });

  it('rejects distant dates, empty descriptions and explicit overrides', () => {
    const overridden = tx(1, -1250);
    overridden.addon_dedup_overridden = true;
    assert.equal(matchAddonTransactions([overridden], [tx(101, -1250)]).size, 0);
    assert.equal(matchAddonTransactions([tx(2, -1250)], [tx(102, -1250, '2026-12-26')]).size, 0);
    assert.equal(
      matchAddonTransactions([tx(3, -1250, '2026-12-30', '')], [tx(103, -1250, '2026-12-30', '')])
        .size,
      0,
    );
  });
});

describe('linked card reconciliation', () => {
  it('keeps the add-on charge in spending while suppressing the primary copy, then restores it on unlink', async () => {
    const db = new FakeDatabase();
    const account = (
      id: number,
      parent_account_id: number | null,
      owner: 'user' | 'spouse',
    ): AccountRecord => ({
      id,
      parent_account_id,
      institution: 'Amex',
      account_label: id === 1 ? 'Platinum' : 'Additional Platinum',
      account_last4: String(id),
      owner,
      tax_wrapper: 'credit_card',
      account_subtype: 'credit_card',
      plan_number: '',
      is_active: true,
      assumptions_json: {},
      include_in_net_worth: id === 1,
      currency: 'USD',
      transactions_source_priority: 'simplefin_first',
      created_at: '',
      updated_at: '',
    });
    db.accounts.set(1, account(1, null, 'spouse'));
    db.accounts.set(2, account(2, 1, 'user'));
    const rows = await db.upsertWealthTransactions([
      {
        account_id: 1,
        provider: 'simplefin',
        external_tx_id: 'primary',
        posted_date: '2026-12-30',
        amount_cents: -1250,
        payee: 'Coffee shop',
        description: 'Coffee shop',
      },
      {
        account_id: 2,
        provider: 'simplefin',
        external_tx_id: 'addon',
        posted_date: '2026-12-30',
        amount_cents: -1250,
        payee: 'Coffee shop',
        description: 'Coffee shop',
      },
    ]);
    await reconcileAddonCardDuplicates(db, 1);
    assert.equal((await db.getWealthTransaction(rows[0]!.id))?.duplicate_of_tx_id, rows[1]!.id);
    const spend = await filterSpendingWindow({
      db,
      owner: 'overall',
      includeHalfJoint: false,
      startDate: '2026-12-01',
      endDate: '2026-12-31',
    });
    assert.equal(spend.totalSpendCents, 1250);
    await db.updateWealthTransaction(rows[0]!.id, { ignore_addon_duplicate: false });
    await reconcileAddonCardDuplicates(db, 1);
    assert.equal((await db.getWealthTransaction(rows[0]!.id))?.duplicate_of_tx_id, null);
    await db.updateWealthTransaction(rows[0]!.id, { ignore_addon_duplicate: true });
    await reconcileAddonCardDuplicates(db, 1);
    assert.equal((await db.getWealthTransaction(rows[0]!.id))?.duplicate_of_tx_id, rows[1]!.id);
    await db.updateAccount(2, { parent_account_id: null });
    await reconcileAddonCardDuplicates(db, 1);
    assert.equal((await db.getWealthTransaction(rows[0]!.id))?.duplicate_of_tx_id, null);
  });
});
