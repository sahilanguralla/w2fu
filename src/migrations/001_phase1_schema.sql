-- w2fu Phase 1 + Phase 2-Ready PostgreSQL Schema
-- Idempotent DDL intended to be executed by schema owner (never by runtime w2fu_app role).

CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_token TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS accounts (
    id BIGSERIAL PRIMARY KEY,
    institution TEXT NOT NULL,
    account_label TEXT NOT NULL,
    account_last4 TEXT NOT NULL DEFAULT '',
    owner TEXT NOT NULL DEFAULT 'joint' CHECK (owner IN ('user', 'spouse', 'joint')),
    tax_wrapper TEXT NOT NULL CHECK (
        tax_wrapper IN ('taxable', 'hsa', 'tax_deferred_401k_ira', 'roth', '529')
    ),
    assumptions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS documents (
    id UUID PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    nextcloud_path TEXT UNIQUE,
    nextcloud_etag TEXT,
    original_filename TEXT NOT NULL,
    cache_filename TEXT NOT NULL UNIQUE,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    tax_year INTEGER CHECK (tax_year IS NULL OR (tax_year >= 2000 AND tax_year <= 2099)),
    folder_path TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL CHECK (source IN ('nextcloud', 'ui_upload')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (
        status IN ('active', 'archived_missing_in_nextcloud')
    ),
    extraction_status TEXT NOT NULL DEFAULT 'pending' CHECK (
        extraction_status IN ('pending', 'extracted', 'scanned_no_text', 'encrypted_pdf', 'error')
    ),
    page_count INTEGER NOT NULL DEFAULT 0 CHECK (page_count >= 0),
    text_char_count INTEGER NOT NULL DEFAULT 0 CHECK (text_char_count >= 0),
    extraction_error TEXT,
    account_id BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
    last_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_documents_tax_year ON documents(tax_year);
CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
CREATE INDEX IF NOT EXISTS idx_documents_nextcloud_path ON documents(nextcloud_path);

CREATE TABLE IF NOT EXISTS document_pages (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page_number INTEGER NOT NULL CHECK (page_number >= 1),
    raw_text TEXT NOT NULL DEFAULT '',
    tables_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (document_id, page_number)
);

CREATE INDEX IF NOT EXISTS idx_document_pages_document_id ON document_pages(document_id);

CREATE TABLE IF NOT EXISTS sync_runs (
    id BIGSERIAL PRIMARY KEY,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'success', 'error')),
    stats_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    error_message TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS line_items (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    account_id BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
    tax_year INTEGER NOT NULL CHECK (tax_year >= 2000 AND tax_year <= 2099),
    page_number INTEGER CHECK (page_number IS NULL OR page_number >= 1),
    category TEXT NOT NULL,
    label TEXT NOT NULL,
    raw_line TEXT,
    amount_cents BIGINT NOT NULL,
    jurisdiction TEXT NOT NULL DEFAULT 'all',
    taxable_fed BOOLEAN NOT NULL DEFAULT TRUE,
    taxable_ca BOOLEAN NOT NULL DEFAULT TRUE,
    taxable_ny BOOLEAN NOT NULL DEFAULT FALSE,
    parser_tier TEXT NOT NULL DEFAULT 'tier1',
    confidence_status TEXT NOT NULL DEFAULT 'confirmed' CHECK (
        confidence_status IN ('confirmed', 'needs_confirmation', 'overridden', 'excluded')
    ),
    explanation TEXT,
    statement_date DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_line_items_document_id ON line_items(document_id);
CREATE INDEX IF NOT EXISTS idx_line_items_tax_year ON line_items(tax_year);

CREATE TABLE IF NOT EXISTS tax_configs (
    id BIGSERIAL PRIMARY KEY,
    tax_year INTEGER NOT NULL UNIQUE CHECK (tax_year >= 2000 AND tax_year <= 2099),
    config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rsu_grants (
    id BIGSERIAL PRIMARY KEY,
    grant_label TEXT NOT NULL UNIQUE,
    ticker TEXT NOT NULL DEFAULT '',
    assumed_share_price_cents BIGINT,
    ny_allocation_pct NUMERIC(6, 4) NOT NULL DEFAULT 0,
    ca_allocation_pct NUMERIC(6, 4) NOT NULL DEFAULT 100,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rsu_vests (
    id BIGSERIAL PRIMARY KEY,
    grant_id BIGINT NOT NULL REFERENCES rsu_grants(id) ON DELETE CASCADE,
    vest_date DATE NOT NULL,
    shares NUMERIC(14, 4) NOT NULL CHECK (shares >= 0),
    status TEXT NOT NULL DEFAULT 'projected' CHECK (status IN ('vested', 'projected')),
    actual_fmv_cents BIGINT,
    actual_gross_cents BIGINT,
    reconciled_document_id UUID REFERENCES documents(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS estimated_payments (
    id BIGSERIAL PRIMARY KEY,
    tax_year INTEGER NOT NULL CHECK (tax_year >= 2000 AND tax_year <= 2099),
    jurisdiction TEXT NOT NULL CHECK (jurisdiction IN ('federal', 'california', 'new_york')),
    payment_date DATE NOT NULL,
    amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0),
    quarter INTEGER CHECK (quarter IS NULL OR (quarter >= 1 AND quarter <= 4)),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
