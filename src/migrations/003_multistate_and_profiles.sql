-- Phase 3: Multi-state support and configurable household settings

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS state_code TEXT;

CREATE INDEX IF NOT EXISTS idx_line_items_state_code
    ON line_items (state_code) WHERE state_code IS NOT NULL;

ALTER TABLE rsu_grants
    ADD COLUMN IF NOT EXISTS state_allocations_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE prior_year_returns
    ADD COLUMN IF NOT EXISTS state_returns_json JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'estimated_payments_jurisdiction_check'
          AND conrelid = 'estimated_payments'::regclass
    ) THEN
        ALTER TABLE estimated_payments
            DROP CONSTRAINT estimated_payments_jurisdiction_check;
    END IF;
    ALTER TABLE estimated_payments
        ADD CONSTRAINT estimated_payments_jurisdiction_check
        CHECK (jurisdiction ~ '^(federal|california|new_york|[A-Z]{2})$');
END $$;
