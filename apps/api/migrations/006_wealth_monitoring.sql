-- Total Wealth Monitoring Schema Migration
-- Idempotent DDL intended to be executed ONLY by schema owner / superuser (never by runtime w2fu_app role).

-- 1. Extend accounts table (new wrappers, kind, subtype, disambiguator, source priority, currency)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_tax_wrapper_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts DROP CONSTRAINT accounts_tax_wrapper_check;
    END IF;
END $$;

ALTER TABLE accounts
    ADD CONSTRAINT accounts_tax_wrapper_check CHECK (
        tax_wrapper IN (
            'taxable',
            'hsa',
            'tax_deferred_401k_ira',
            'roth',
            '529',
            'credit_card',
            'real_estate',
            'loan_mortgage',
            'other_asset',
            'other_liability'
        )
    );

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS account_kind TEXT NOT NULL DEFAULT 'asset';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_account_kind_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts
            ADD CONSTRAINT accounts_account_kind_check CHECK (
                account_kind IN ('asset', 'liability')
            );
    END IF;
END $$;

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS account_subtype TEXT NOT NULL DEFAULT 'general';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_account_subtype_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts
            ADD CONSTRAINT accounts_account_subtype_check CHECK (
                account_subtype IN (
                    'checking',
                    'savings',
                    'money_market',
                    'brokerage',
                    'retirement',
                    'hsa',
                    '529',
                    'credit_card',
                    'mortgage',
                    'loan',
                    'real_estate',
                    'general'
                )
            );
    END IF;
END $$;

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS disambiguator TEXT NOT NULL DEFAULT '';

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'document';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_source_kind_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts
            ADD CONSTRAINT accounts_source_kind_check CHECK (
                source_kind IN ('document', 'simplefin', 'snaptrade', 'manual')
            );
    END IF;
END $$;

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS include_in_net_worth BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD';

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS balance_source_priority TEXT NOT NULL DEFAULT 'snaptrade_first';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_balance_source_priority_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts
            ADD CONSTRAINT accounts_balance_source_priority_check CHECK (
                balance_source_priority IN ('snaptrade_first', 'simplefin_first', 'manual_only')
            );
    END IF;
END $$;

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS holdings_source_priority TEXT NOT NULL DEFAULT 'snaptrade_first';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_holdings_source_priority_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts
            ADD CONSTRAINT accounts_holdings_source_priority_check CHECK (
                holdings_source_priority IN ('snaptrade_first', 'simplefin_first', 'manual_only')
            );
    END IF;
END $$;

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS transactions_source_priority TEXT NOT NULL DEFAULT 'snaptrade_first';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_transactions_source_priority_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts
            ADD CONSTRAINT accounts_transactions_source_priority_check CHECK (
                transactions_source_priority IN ('snaptrade_first', 'simplefin_first', 'manual_only')
            );
    END IF;
END $$;

-- Backfill account_kind and account_subtype defaults for pre-existing rows
UPDATE accounts
SET account_kind = 'liability'
WHERE tax_wrapper IN ('credit_card', 'loan_mortgage', 'other_liability')
  AND account_kind <> 'liability';

UPDATE accounts
SET account_subtype = 'credit_card'
WHERE tax_wrapper = 'credit_card'
  AND account_subtype = 'general';

UPDATE accounts
SET account_subtype = 'hsa'
WHERE tax_wrapper = 'hsa'
  AND account_subtype = 'general';

UPDATE accounts
SET account_subtype = '529'
WHERE tax_wrapper = '529'
  AND account_subtype = 'general';

UPDATE accounts
SET account_subtype = 'retirement'
WHERE tax_wrapper IN ('tax_deferred_401k_ira', 'roth')
  AND account_subtype = 'general';

UPDATE accounts
SET account_subtype = 'real_estate'
WHERE tax_wrapper = 'real_estate'
  AND account_subtype = 'general';

UPDATE accounts
SET account_subtype = 'loan'
WHERE tax_wrapper = 'loan_mortgage'
  AND account_subtype = 'general';

-- Replace 4-column identity index with 5-column index including disambiguator
DROP INDEX IF EXISTS idx_accounts_identity;
CREATE UNIQUE INDEX idx_accounts_identity
    ON accounts (lower(institution), account_last4, owner, plan_number, disambiguator);

-- 2. Wealth tables

CREATE TABLE IF NOT EXISTS wealth_connections (
    id BIGSERIAL PRIMARY KEY,
    provider TEXT NOT NULL CHECK (provider IN ('simplefin', 'snaptrade')),
    label TEXT NOT NULL,
    default_owner TEXT NOT NULL DEFAULT 'joint' CHECK (default_owner IN ('user', 'spouse', 'joint')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'error', 'disabled')),
    external_user_id TEXT,
    encrypted_credentials TEXT NOT NULL,
    last_synced_at TIMESTAMPTZ,
    last_error TEXT,
    requests_today_count INTEGER NOT NULL DEFAULT 0 CHECK (requests_today_count >= 0),
    requests_today_date DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wealth_provider_accounts (
    id BIGSERIAL PRIMARY KEY,
    connection_id BIGINT NOT NULL REFERENCES wealth_connections(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('simplefin', 'snaptrade')),
    external_account_id TEXT NOT NULL,
    institution_name TEXT NOT NULL DEFAULT '',
    account_name TEXT NOT NULL DEFAULT '',
    account_number_last4 TEXT NOT NULL DEFAULT '',
    account_type_raw TEXT NOT NULL DEFAULT '',
    currency TEXT NOT NULL DEFAULT 'USD',
    canonical_account_id BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
    sync_status TEXT NOT NULL DEFAULT 'linked' CHECK (sync_status IN ('linked', 'ignored', 'pending_review')),
    raw_balance_cents BIGINT,
    available_balance_cents BIGINT,
    balance_as_of TIMESTAMPTZ,
    last_synced_at TIMESTAMPTZ,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (connection_id, external_account_id)
);
CREATE INDEX IF NOT EXISTS idx_wealth_provider_accounts_canonical
    ON wealth_provider_accounts (canonical_account_id);

CREATE TABLE IF NOT EXISTS wealth_balance_snapshots (
    id BIGSERIAL PRIMARY KEY,
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    snapshot_date DATE NOT NULL,
    balance_cents BIGINT NOT NULL,
    available_balance_cents BIGINT,
    source TEXT NOT NULL CHECK (source IN ('simplefin', 'snaptrade', 'manual')),
    captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (account_id, snapshot_date)
);
CREATE INDEX IF NOT EXISTS idx_wealth_balance_snapshots_date
    ON wealth_balance_snapshots (snapshot_date DESC);

CREATE TABLE IF NOT EXISTS wealth_holdings (
    id BIGSERIAL PRIMARY KEY,
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('snaptrade', 'simplefin', 'manual')),
    external_holding_key TEXT NOT NULL,
    symbol TEXT NOT NULL DEFAULT '',
    security_name TEXT NOT NULL DEFAULT '',
    asset_type TEXT NOT NULL DEFAULT 'equity',
    currency TEXT NOT NULL DEFAULT 'USD',
    shares NUMERIC(18, 6) NOT NULL DEFAULT 0,
    market_price_cents BIGINT,
    market_value_cents BIGINT NOT NULL DEFAULT 0,
    raw_cost_basis_cents BIGINT,
    cost_basis_total_cents BIGINT,
    cost_basis_per_share_cents BIGINT,
    cost_basis_mode TEXT NOT NULL DEFAULT 'auto' CHECK (
        cost_basis_mode IN ('auto', 'per_share', 'total', 'manual', 'unavailable')
    ),
    cost_basis_needs_review BOOLEAN NOT NULL DEFAULT FALSE,
    as_of TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (account_id, source, external_holding_key)
);
CREATE INDEX IF NOT EXISTS idx_wealth_holdings_account
    ON wealth_holdings (account_id);

CREATE TABLE IF NOT EXISTS wealth_holding_snapshots (
    id BIGSERIAL PRIMARY KEY,
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    snapshot_date DATE NOT NULL,
    holding_key TEXT NOT NULL,
    symbol TEXT NOT NULL DEFAULT '',
    shares NUMERIC(18, 6) NOT NULL DEFAULT 0,
    market_value_cents BIGINT NOT NULL DEFAULT 0,
    cost_basis_total_cents BIGINT,
    UNIQUE (account_id, snapshot_date, holding_key)
);
CREATE INDEX IF NOT EXISTS idx_wealth_holding_snapshots_date
    ON wealth_holding_snapshots (snapshot_date DESC);

CREATE TABLE IF NOT EXISTS wealth_transactions (
    id BIGSERIAL PRIMARY KEY,
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('simplefin', 'snaptrade', 'manual')),
    external_tx_id TEXT NOT NULL,
    posted_date DATE NOT NULL,
    transacted_at TIMESTAMPTZ,
    amount_cents BIGINT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD',
    payee TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    tx_type TEXT NOT NULL DEFAULT 'other' CHECK (
        tx_type IN ('income', 'expense', 'dividend', 'interest', 'trade', 'tax', 'transfer', 'other')
    ),
    is_pending BOOLEAN NOT NULL DEFAULT FALSE,
    is_transfer BOOLEAN NOT NULL DEFAULT FALSE,
    user_edited BOOLEAN NOT NULL DEFAULT FALSE,
    tag TEXT NOT NULL DEFAULT '',
    raw_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (account_id, provider, external_tx_id)
);
CREATE INDEX IF NOT EXISTS idx_wealth_transactions_posted_date
    ON wealth_transactions (posted_date DESC);
CREATE INDEX IF NOT EXISTS idx_wealth_transactions_account_date
    ON wealth_transactions (account_id, posted_date DESC);

CREATE TABLE IF NOT EXISTS wealth_sync_runs (
    id BIGSERIAL PRIMARY KEY,
    connection_id BIGINT REFERENCES wealth_connections(id) ON DELETE SET NULL,
    provider TEXT NOT NULL CHECK (provider IN ('simplefin', 'snaptrade', 'all')),
    trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'success', 'partial', 'error')),
    stats_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    error_message TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
);
