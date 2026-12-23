-- Phase 4: Duplicate document archiving status and canonical lineage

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
        status IN ('active', 'archived_missing_in_nextcloud', 'archived_duplicate')
    );

ALTER TABLE documents
    ADD COLUMN IF NOT EXISTS duplicate_of_document_id UUID REFERENCES documents(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_documents_duplicate_of
    ON documents (duplicate_of_document_id) WHERE duplicate_of_document_id IS NOT NULL;
