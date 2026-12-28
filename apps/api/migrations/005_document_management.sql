-- Phase 5: User-initiated document archiving and persisted ignored missing periods
-- Idempotent DDL intended to be executed ONLY by schema owner / superuser (never by runtime w2fu_app role).

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'documents_status_check'
          AND conrelid = 'documents'::regclass
    ) THEN
        ALTER TABLE documents DROP CONSTRAINT documents_status_check;
    END IF;
END $$;

ALTER TABLE documents
    ADD CONSTRAINT documents_status_check CHECK (
        status IN (
            'active',
            'archived_missing_in_nextcloud',
            'archived_duplicate',
            'archived_user'
        )
    );

CREATE TABLE IF NOT EXISTS ignored_missing_periods (
    id BIGSERIAL PRIMARY KEY,
    series_key TEXT NOT NULL,
    tax_year INTEGER NOT NULL CHECK (tax_year >= 2000 AND tax_year <= 2099),
    period_key TEXT NOT NULL,
    reason TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (series_key, tax_year, period_key)
);

CREATE INDEX IF NOT EXISTS idx_ignored_missing_periods_year
    ON ignored_missing_periods (tax_year);
