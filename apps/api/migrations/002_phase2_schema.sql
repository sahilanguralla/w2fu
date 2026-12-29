-- w2fu Phase 2 PostgreSQL Schema Migration
-- Idempotent DDL intended to be executed ONLY by schema owner / superuser (never by runtime w2fu_app role).

-- 1. Extend accounts table (credit_card wrapper, plan_number, active flag, identity index)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'accounts_tax_wrapper_check'
          AND conrelid = 'accounts'::regclass
          AND pg_get_constraintdef(oid) LIKE '%credit_card%'
    ) THEN
        IF EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = 'accounts_tax_wrapper_check'
              AND conrelid = 'accounts'::regclass
        ) THEN
            ALTER TABLE accounts DROP CONSTRAINT accounts_tax_wrapper_check;
        END IF;

        ALTER TABLE accounts
            ADD CONSTRAINT accounts_tax_wrapper_check CHECK (
                tax_wrapper IN ('taxable', 'hsa', 'tax_deferred_401k_ira', 'roth', '529', 'credit_card')
            );
    END IF;
END $$;

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS plan_number TEXT NOT NULL DEFAULT '';

ALTER TABLE accounts
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_identity
    ON accounts (lower(institution), account_last4, owner, plan_number);

-- 2. Extend documents table with Phase 2 classification & parse metadata
ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS doc_owner TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'documents_doc_owner_check'
          AND conrelid = 'documents'::regclass
    ) THEN
        ALTER TABLE documents
            ADD CONSTRAINT documents_doc_owner_check CHECK (
                doc_owner IS NULL OR doc_owner IN ('user', 'spouse', 'joint')
            );
    END IF;
END $$;

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS doc_category TEXT;

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS institution TEXT;

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS parser_name TEXT;

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS parser_version TEXT;

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS parse_status TEXT NOT NULL DEFAULT 'pending';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'documents_parse_status_check'
          AND conrelid = 'documents'::regclass
    ) THEN
        ALTER TABLE documents
            ADD CONSTRAINT documents_parse_status_check CHECK (
                parse_status IN ('pending', 'parsed', 'needs_confirmation', 'unmatched', 'unreadable_scan', 'error')
            );
    END IF;
END $$;

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS parse_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS parsed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_documents_parse_status ON documents(parse_status);
CREATE INDEX IF NOT EXISTS idx_documents_doc_category ON documents(doc_category);

-- 3. Extend line_items table with owner, FICA, scope, reconciliation & override provenance
ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS owner TEXT NOT NULL DEFAULT 'joint';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'line_items_owner_check'
          AND conrelid = 'line_items'::regclass
    ) THEN
        ALTER TABLE line_items
            ADD CONSTRAINT line_items_owner_check CHECK (
                owner IN ('user', 'spouse', 'joint')
            );
    END IF;
END $$;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS taxable_fica BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS amount_scope TEXT NOT NULL DEFAULT 'period';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'line_items_amount_scope_check'
          AND conrelid = 'line_items'::regclass
    ) THEN
        ALTER TABLE line_items
            ADD CONSTRAINT line_items_amount_scope_check CHECK (
                amount_scope IN ('period', 'ytd', 'annual', 'informational')
            );
    END IF;
END $$;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS pay_period_start DATE;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS pay_period_end DATE;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS reconciliation_status TEXT NOT NULL DEFAULT 'active';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'line_items_reconciliation_status_check'
          AND conrelid = 'line_items'::regclass
    ) THEN
        ALTER TABLE line_items
            ADD CONSTRAINT line_items_reconciliation_status_check CHECK (
                reconciliation_status IN (
                    'active',
                    'superseded_by_w2',
                    'superseded_by_1099',
                    'superseded_by_newer_ytd',
                    'matched_rsu_dedup',
                    'excluded_wrapper',
                    'excluded_user'
                )
            );
    END IF;
END $$;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS reconciliation_note TEXT;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS source_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS original_amount_cents BIGINT;

ALTER TABLE line_items
    ADD COLUMN IF NOT EXISTS original_category TEXT;

CREATE INDEX IF NOT EXISTS idx_line_items_year_recon
    ON line_items (tax_year, reconciliation_status);

CREATE INDEX IF NOT EXISTS idx_line_items_doc_page
    ON line_items (document_id, page_number);

-- 4. Extend rsu_grants & rsu_vests
ALTER TABLE rsu_grants
    ALTER COLUMN ny_allocation_pct TYPE NUMERIC(7, 4),
    ALTER COLUMN ca_allocation_pct TYPE NUMERIC(7, 4);

ALTER TABLE rsu_grants
    ADD COLUMN IF NOT EXISTS owner TEXT NOT NULL DEFAULT 'user';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'rsu_grants_owner_check'
          AND conrelid = 'rsu_grants'::regclass
    ) THEN
        ALTER TABLE rsu_grants
            ADD CONSTRAINT rsu_grants_owner_check CHECK (owner IN ('user', 'spouse'));
    END IF;
END $$;

ALTER TABLE rsu_grants
    ADD COLUMN IF NOT EXISTS employer TEXT NOT NULL DEFAULT '';

ALTER TABLE rsu_grants
    ADD COLUMN IF NOT EXISTS ny_workdays INTEGER CHECK (ny_workdays IS NULL OR ny_workdays >= 0);

ALTER TABLE rsu_grants
    ADD COLUMN IF NOT EXISTS total_workdays INTEGER CHECK (total_workdays IS NULL OR total_workdays > 0);

ALTER TABLE rsu_grants
    ADD COLUMN IF NOT EXISTS grant_date DATE;

ALTER TABLE rsu_vests
    ADD COLUMN IF NOT EXISTS tax_shares_sold NUMERIC(14, 4);

ALTER TABLE rsu_vests
    ADD COLUMN IF NOT EXISTS net_shares NUMERIC(14, 4);

ALTER TABLE rsu_vests
    ADD COLUMN IF NOT EXISTS sale_price_cents BIGINT;

ALTER TABLE rsu_vests
    ADD COLUMN IF NOT EXISTS total_taxes_cents BIGINT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'rsu_vests_grant_id_vest_date_key'
          AND conrelid = 'rsu_vests'::regclass
    ) THEN
        ALTER TABLE rsu_vests
            ADD CONSTRAINT rsu_vests_grant_id_vest_date_key UNIQUE (grant_id, vest_date);
    END IF;
END $$;

-- 5. Phase 2 new tables
CREATE TABLE IF NOT EXISTS label_mappings (
    id BIGSERIAL PRIMARY KEY,
    institution TEXT NOT NULL,
    raw_label TEXT NOT NULL,
    mapped_category TEXT NOT NULL,
    taxable_fed BOOLEAN NOT NULL,
    taxable_ca BOOLEAN NOT NULL,
    taxable_ny BOOLEAN NOT NULL,
    taxable_fica BOOLEAN NOT NULL DEFAULT FALSE,
    explanation TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (institution, raw_label)
);

CREATE TABLE IF NOT EXISTS line_item_overrides_audit (
    id BIGSERIAL PRIMARY KEY,
    line_item_id BIGINT NOT NULL REFERENCES line_items(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    before_json JSONB NOT NULL,
    after_json JSONB NOT NULL,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_line_item_overrides_audit_item_id
    ON line_item_overrides_audit(line_item_id);

CREATE TABLE IF NOT EXISTS nextcloud_move_log (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    from_path TEXT NOT NULL,
    to_path TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'moved' CHECK (status IN ('moved', 'undone')),
    undone_at TIMESTAMPTZ,
    initiated_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nextcloud_move_log_doc_id
    ON nextcloud_move_log(document_id);

CREATE TABLE IF NOT EXISTS prior_year_returns (
    tax_year INTEGER PRIMARY KEY CHECK (tax_year >= 2000 AND tax_year <= 2099),
    filing_status TEXT NOT NULL DEFAULT 'mfj',
    fed_agi_cents BIGINT NOT NULL DEFAULT 0,
    fed_total_tax_cents BIGINT NOT NULL DEFAULT 0,
    ca_agi_cents BIGINT NOT NULL DEFAULT 0,
    ca_total_tax_cents BIGINT NOT NULL DEFAULT 0,
    ny_agi_cents BIGINT NOT NULL DEFAULT 0,
    ny_total_tax_cents BIGINT NOT NULL DEFAULT 0,
    fed_cap_loss_carryforward_cents BIGINT NOT NULL DEFAULT 0,
    ca_cap_loss_carryforward_cents BIGINT NOT NULL DEFAULT 0,
    source_document_id UUID REFERENCES documents(id) ON DELETE SET NULL,
    confirmed BOOLEAN NOT NULL DEFAULT FALSE,
    notes TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
