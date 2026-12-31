-- Migration 008: Spends categorization, Actual Budget read-only rules sync, and MCC/payee metadata
-- Idempotent DDL executed by db-migrate.ts (schema owner). Runtime role remains DML-only.

CREATE TABLE IF NOT EXISTS actual_budget_connections (
    id BIGSERIAL PRIMARY KEY,
    label TEXT NOT NULL DEFAULT 'Actual Budget',
    server_url TEXT NOT NULL,
    budget_sync_id TEXT NOT NULL,
    has_encryption_password BOOLEAN NOT NULL DEFAULT FALSE,
    encrypted_credentials TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'error', 'disabled')),
    last_synced_at TIMESTAMPTZ,
    last_error TEXT,
    categories_synced_count INTEGER NOT NULL DEFAULT 0 CHECK (categories_synced_count >= 0),
    rules_synced_count INTEGER NOT NULL DEFAULT 0 CHECK (rules_synced_count >= 0),
    payees_synced_count INTEGER NOT NULL DEFAULT 0 CHECK (payees_synced_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS spend_categories (
    id BIGSERIAL PRIMARY KEY,
    connection_id BIGINT REFERENCES actual_budget_connections(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    group_name TEXT NOT NULL DEFAULT 'General',
    color TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'builtin' CHECK (source IN ('builtin', 'actual', 'custom')),
    external_id TEXT,
    is_income BOOLEAN NOT NULL DEFAULT FALSE,
    is_hidden BOOLEAN NOT NULL DEFAULT FALSE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_spend_categories_source_ext
    ON spend_categories (source, external_id)
    WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_spend_categories_builtin_name
    ON spend_categories (source, lower(group_name), lower(name))
    WHERE external_id IS NULL;

INSERT INTO spend_categories (name, group_name, color, source, is_income, is_hidden, sort_order)
VALUES
    ('Groceries', 'Everyday', '#0f766e', 'builtin', FALSE, FALSE, 10),
    ('Dining & Coffee', 'Everyday', '#d97706', 'builtin', FALSE, FALSE, 20),
    ('Housing & Utilities', 'Fixed', '#2563eb', 'builtin', FALSE, FALSE, 30),
    ('Transit & Gas', 'Transport', '#7c3aed', 'builtin', FALSE, FALSE, 40),
    ('Travel', 'Lifestyle', '#0891b2', 'builtin', FALSE, FALSE, 50),
    ('Shopping', 'Lifestyle', '#db2777', 'builtin', FALSE, FALSE, 60),
    ('Subscriptions & Software', 'Fixed', '#4f46e5', 'builtin', FALSE, FALSE, 70),
    ('Healthcare', 'Health', '#dc2626', 'builtin', FALSE, FALSE, 80),
    ('Entertainment', 'Lifestyle', '#ea580c', 'builtin', FALSE, FALSE, 90),
    ('Personal & Services', 'Everyday', '#059669', 'builtin', FALSE, FALSE, 100),
    ('Education', 'Growth', '#0284c7', 'builtin', FALSE, FALSE, 110),
    ('Other', 'General', '#64748b', 'builtin', FALSE, FALSE, 120)
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS actual_budget_payees (
    id BIGSERIAL PRIMARY KEY,
    connection_id BIGINT NOT NULL REFERENCES actual_budget_connections(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,
    name TEXT NOT NULL,
    transfer_acct TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (connection_id, external_id)
);

CREATE TABLE IF NOT EXISTS spend_categorization_rules (
    id BIGSERIAL PRIMARY KEY,
    connection_id BIGINT REFERENCES actual_budget_connections(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('custom', 'actual')),
    external_id TEXT,
    stage TEXT NOT NULL DEFAULT 'main' CHECK (stage IN ('pre', 'main', 'post')),
    conditions_op TEXT NOT NULL DEFAULT 'and' CHECK (conditions_op IN ('and', 'or')),
    conditions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    actions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    target_category_id BIGINT REFERENCES spend_categories(id) ON DELETE SET NULL,
    priority INTEGER NOT NULL DEFAULT 100,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_spend_rules_source_ext
    ON spend_categorization_rules (connection_id, source, external_id)
    WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_spend_rules_source_stage
    ON spend_categorization_rules (source, stage, priority);

ALTER TABLE wealth_transactions
    ADD COLUMN IF NOT EXISTS spend_category_id BIGINT REFERENCES spend_categories(id) ON DELETE SET NULL;

ALTER TABLE wealth_transactions
    ADD COLUMN IF NOT EXISTS spend_category_source TEXT NOT NULL DEFAULT 'none';

ALTER TABLE wealth_transactions
    ADD COLUMN IF NOT EXISTS spend_category_locked BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE wealth_transactions
    ADD COLUMN IF NOT EXISTS normalized_payee TEXT NOT NULL DEFAULT '';

ALTER TABLE wealth_transactions
    ADD COLUMN IF NOT EXISTS mcc_code TEXT NOT NULL DEFAULT '';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'wealth_transactions_spend_category_source_check'
          AND conrelid = 'wealth_transactions'::regclass
    ) THEN
        ALTER TABLE wealth_transactions
            ADD CONSTRAINT wealth_transactions_spend_category_source_check CHECK (
                spend_category_source IN ('none', 'manual', 'custom_rule', 'actual_rule', 'mcc', 'keyword')
            );
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_wealth_transactions_spend_category
    ON wealth_transactions (spend_category_id);
