-- Equity Plan & RSU Vesting Account Subtypes + RSU Balance Mode
-- Idempotent DDL intended to be executed ONLY by schema owner / superuser (never by runtime w2fu_app role).

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_account_subtype_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts DROP CONSTRAINT accounts_account_subtype_check;
    END IF;
END $$;

ALTER TABLE accounts
    ADD CONSTRAINT accounts_account_subtype_check CHECK (
        account_subtype IN (
            'checking',
            'savings',
            'money_market',
            'brokerage',
            'equity_plan',
            'rsu_vesting',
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

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS rsu_balance_mode TEXT NOT NULL DEFAULT 'full_balance';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_rsu_balance_mode_check'
          AND conrelid = 'accounts'::regclass
    ) THEN
        ALTER TABLE accounts
            ADD CONSTRAINT accounts_rsu_balance_mode_check CHECK (
                rsu_balance_mode IN ('full_balance', 'available_only', 'exclude_unvested')
            );
    END IF;
END $$;
