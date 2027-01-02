ALTER TABLE accounts ADD COLUMN IF NOT EXISTS parent_account_id BIGINT REFERENCES accounts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_accounts_parent_account_id ON accounts(parent_account_id) WHERE parent_account_id IS NOT NULL;
ALTER TABLE wealth_transactions ADD COLUMN IF NOT EXISTS duplicate_of_tx_id BIGINT REFERENCES wealth_transactions(id) ON DELETE SET NULL;
ALTER TABLE wealth_transactions ADD COLUMN IF NOT EXISTS addon_dedup_overridden BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_wealth_transactions_unique_duplicate_of ON wealth_transactions(duplicate_of_tx_id) WHERE duplicate_of_tx_id IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounts_parent_account_not_self_check') THEN
    ALTER TABLE accounts ADD CONSTRAINT accounts_parent_account_not_self_check CHECK (parent_account_id IS NULL OR parent_account_id <> id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wealth_transactions_duplicate_not_self_check') THEN
    ALTER TABLE wealth_transactions ADD CONSTRAINT wealth_transactions_duplicate_not_self_check CHECK (duplicate_of_tx_id IS NULL OR duplicate_of_tx_id <> id);
  END IF;
END $$;
