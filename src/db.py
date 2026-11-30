from __future__ import annotations

from contextlib import AbstractContextManager
from datetime import datetime
from pathlib import Path
import threading
from typing import Any
import uuid

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool


MIGRATIONS_DIR = Path(__file__).resolve().parent / "migrations"
PHASE1_SCHEMA_PATH = MIGRATIONS_DIR / "001_phase1_schema.sql"


def _parse_uuid(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        return str(uuid.UUID(value))
    except (ValueError, TypeError):
        return None


def _normalize_doc_row(row: dict[str, Any] | None) -> dict[str, Any] | None:
    if row is None:
        return None
    normalized = dict(row)
    if normalized.get("id") is not None:
        normalized["id"] = str(normalized["id"])
    return normalized


def _normalize_page_row(row: dict[str, Any]) -> dict[str, Any]:
    normalized = dict(row)
    if normalized.get("document_id") is not None:
        normalized["document_id"] = str(normalized["document_id"])
    return normalized


def _strip_nul(text: str) -> str:
    return text.replace("\x00", "")


def _strip_nul_json(value: Any) -> Any:
    if isinstance(value, str):
        return _strip_nul(value)
    if isinstance(value, list):
        return [_strip_nul_json(item) for item in value]
    if isinstance(value, tuple):
        return [_strip_nul_json(item) for item in value]
    if isinstance(value, dict):
        return {
            (_strip_nul(k) if isinstance(k, str) else k): _strip_nul_json(v)
            for k, v in value.items()
        }
    return value


class Database:
    """Parameterized PostgreSQL repository for w2fu."""

    def __init__(
        self,
        dsn: str,
        *,
        min_size: int = 1,
        max_size: int = 10,
    ) -> None:
        self._dsn = dsn
        self._min_size = min_size
        self._max_size = max_size
        self._pool_lock = threading.Lock()
        self._pool: ConnectionPool[psycopg.Connection[dict[str, Any]]] | None = None

    def _ensure_pool(self) -> ConnectionPool[psycopg.Connection[dict[str, Any]]]:
        with self._pool_lock:
            if self._pool is None:
                pool = ConnectionPool(
                    self._dsn,
                    min_size=self._min_size,
                    max_size=self._max_size,
                    open=False,
                    kwargs={"row_factory": dict_row},
                    check=ConnectionPool.check_connection,
                )
                pool.open(wait=False)
                self._pool = pool
            return self._pool

    def open(self, *, wait: bool = False) -> None:
        """Lazily initialize and open the thread-safe PostgreSQL connection pool."""
        pool = self._ensure_pool()
        if wait:
            pool.wait()

    def close(self) -> None:
        """Close the PostgreSQL connection pool cleanly (reentrant on subsequent queries)."""
        with self._pool_lock:
            pool = self._pool
            self._pool = None
        if pool is not None:
            pool.close()

    def _connect(self) -> AbstractContextManager[psycopg.Connection[dict[str, Any]]]:
        return self._ensure_pool().connection()

    def init_schema(self) -> None:
        """Apply all idempotent schema migrations in sorted order (admin/migration use)."""
        with self._connect() as conn:
            for migration_path in sorted(MIGRATIONS_DIR.glob("*.sql")):
                conn.execute(migration_path.read_text(encoding="utf-8"))

    def ensure_admin_user(self, username: str, password_hash: str) -> dict[str, Any]:
        """Insert the initial admin user if absent and return the user record."""
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO users (username, password_hash, role, is_active)
                VALUES (%s, %s, 'admin', TRUE)
                ON CONFLICT (username) DO NOTHING
                """,
                (username, password_hash),
            )
            cur.execute(
                """
                SELECT id, username, role, is_active, created_at, updated_at
                FROM users
                WHERE username = %s
                """,
                (username,),
            )
            row = cur.fetchone()
            assert row is not None
            return dict(row)

    def get_user_by_username(self, username: str) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, username, password_hash, role, is_active, created_at, updated_at
                FROM users
                WHERE username = %s
                """,
                (username,),
            )
            row = cur.fetchone()
            return dict(row) if row is not None else None

    def create_session(
        self,
        user_id: int,
        token_hash: str,
        csrf_token: str,
        expires_at: datetime,
    ) -> dict[str, Any]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO sessions (user_id, token_hash, csrf_token, expires_at)
                VALUES (%s, %s, %s, %s)
                RETURNING id, user_id, token_hash, csrf_token, expires_at, created_at
                """,
                (user_id, token_hash, csrf_token, expires_at),
            )
            row = cur.fetchone()
            assert row is not None
            return dict(row)

    def get_session_by_token_hash(self, token_hash: str) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT s.id, s.user_id, u.username, u.role, s.token_hash, s.csrf_token,
                       s.expires_at, s.created_at
                FROM sessions s
                JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = %s
                  AND s.expires_at > NOW()
                  AND u.is_active = TRUE
                """,
                (token_hash,),
            )
            row = cur.fetchone()
            return dict(row) if row is not None else None

    def delete_user_sessions(self, user_id: int) -> None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("DELETE FROM sessions WHERE user_id = %s", (user_id,))

    def upsert_document(self, doc: dict[str, Any]) -> dict[str, Any]:
        """Insert or deduplicate a document by SHA-256, updating path/year on move."""
        raw_id = doc.get("id")
        if raw_id is None:
            doc_id = str(uuid.uuid4())
        else:
            parsed_id = _parse_uuid(raw_id)
            if parsed_id is None:
                raise ValueError("Invalid document UUID")
            doc_id = parsed_id

        sha256 = str(doc["sha256"])
        nextcloud_path = doc.get("nextcloud_path")
        nextcloud_etag = doc.get("nextcloud_etag")
        original_filename = str(doc["original_filename"])
        cache_filename = str(doc["cache_filename"])
        size_bytes = int(doc["size_bytes"])
        tax_year = doc.get("tax_year")
        folder_path = str(doc.get("folder_path") or "")
        source = str(doc["source"])
        status = str(doc.get("status") or "active")
        extraction_status = str(doc.get("extraction_status") or "pending")
        page_count = int(doc.get("page_count") or 0)
        text_char_count = int(doc.get("text_char_count") or 0)
        extraction_error = doc.get("extraction_error")
        if isinstance(extraction_error, str):
            extraction_error = _strip_nul(extraction_error)
        account_id = doc.get("account_id")
        last_synced_at = doc.get("last_synced_at")

        with self._connect() as conn, conn.cursor() as cur:
            if nextcloud_path is not None:
                # If another document previously held this path, free the unique path
                cur.execute(
                    """
                    UPDATE documents
                    SET nextcloud_path = NULL,
                        status = 'archived_missing_in_nextcloud',
                        updated_at = NOW()
                    WHERE nextcloud_path = %s AND sha256 <> %s
                    """,
                    (nextcloud_path, sha256),
                )

            cur.execute(
                """
                INSERT INTO documents (
                    id, sha256, nextcloud_path, nextcloud_etag, original_filename,
                    cache_filename, size_bytes, tax_year, folder_path, source,
                    status, extraction_status, page_count, text_char_count,
                    extraction_error, account_id, last_synced_at
                )
                VALUES (
                    %s::uuid, %s, %s, %s, %s,
                    %s, %s, %s, %s, %s,
                    %s, %s, %s, %s,
                    %s, %s, %s
                )
                ON CONFLICT (sha256) DO UPDATE SET
                    nextcloud_path = COALESCE(EXCLUDED.nextcloud_path, documents.nextcloud_path),
                    nextcloud_etag = COALESCE(EXCLUDED.nextcloud_etag, documents.nextcloud_etag),
                    original_filename = EXCLUDED.original_filename,
                    cache_filename = EXCLUDED.cache_filename,
                    tax_year = COALESCE(EXCLUDED.tax_year, documents.tax_year),
                    folder_path = EXCLUDED.folder_path,
                    status = EXCLUDED.status,
                    last_synced_at = COALESCE(EXCLUDED.last_synced_at, documents.last_synced_at),
                    updated_at = NOW()
                RETURNING *
                """,
                (
                    doc_id,
                    sha256,
                    nextcloud_path,
                    nextcloud_etag,
                    original_filename,
                    cache_filename,
                    size_bytes,
                    tax_year,
                    folder_path,
                    source,
                    status,
                    extraction_status,
                    page_count,
                    text_char_count,
                    extraction_error,
                    account_id,
                    last_synced_at,
                ),
            )
            row = cur.fetchone()
            normalized = _normalize_doc_row(row)
            assert normalized is not None
            return normalized

    def get_document(self, doc_id: str) -> dict[str, Any] | None:
        parsed_id = _parse_uuid(doc_id)
        if parsed_id is None:
            return None
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM documents WHERE id = %s::uuid", (parsed_id,))
            return _normalize_doc_row(cur.fetchone())

    def get_document_by_sha256(self, sha256: str) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM documents WHERE sha256 = %s", (sha256,))
            return _normalize_doc_row(cur.fetchone())

    def get_document_by_nextcloud_path(self, nextcloud_path: str) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM documents WHERE nextcloud_path = %s", (nextcloud_path,))
            return _normalize_doc_row(cur.fetchone())

    def list_documents(
        self,
        tax_year: int | None = None,
        status: str | None = None,
        include_archived: bool = False,
    ) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT *
                FROM documents
                WHERE (%s::integer IS NULL OR tax_year = %s::integer)
                  AND (
                    (%s::text IS NOT NULL AND status = %s::text)
                    OR (%s::text IS NULL AND (%s::boolean = TRUE OR status = 'active'))
                  )
                ORDER BY tax_year DESC NULLS LAST, folder_path ASC, original_filename ASC
                """,
                (tax_year, tax_year, status, status, status, include_archived),
            )
            return [_normalize_doc_row(row) for row in cur.fetchall() if row is not None]

    def mark_missing_documents(self, present_paths: set[str]) -> int:
        """Archive active Nextcloud-tracked documents absent from present_paths."""
        with self._connect() as conn, conn.cursor() as cur:
            if not present_paths:
                cur.execute(
                    """
                    UPDATE documents
                    SET status = 'archived_missing_in_nextcloud',
                        updated_at = NOW()
                    WHERE status = 'active'
                      AND nextcloud_path IS NOT NULL
                    """
                )
            else:
                cur.execute(
                    """
                    UPDATE documents
                    SET status = 'archived_missing_in_nextcloud',
                        updated_at = NOW()
                    WHERE status = 'active'
                      AND nextcloud_path IS NOT NULL
                      AND NOT (nextcloud_path = ANY(%s))
                    """,
                    (list(present_paths),),
                )
            return cur.rowcount

    def save_extraction(
        self,
        doc_id: str,
        pages: list[dict[str, Any]],
        extraction_status: str,
        page_count: int,
        text_char_count: int,
        error_message: str | None = None,
    ) -> None:
        parsed_id = _parse_uuid(doc_id)
        if parsed_id is None:
            raise ValueError("Invalid document UUID")
        clean_error = (
            _strip_nul(error_message) if isinstance(error_message, str) else error_message
        )
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                UPDATE documents
                SET extraction_status = %s,
                    page_count = %s,
                    text_char_count = %s,
                    extraction_error = %s,
                    updated_at = NOW()
                WHERE id = %s::uuid
                """,
                (extraction_status, page_count, text_char_count, clean_error, parsed_id),
            )
            if cur.rowcount == 0:
                raise LookupError(f"Document not found: {parsed_id}")

            cur.execute("DELETE FROM document_pages WHERE document_id = %s::uuid", (parsed_id,))
            for page in pages:
                tables = page.get("tables_json", page.get("tables", []))
                clean_text = _strip_nul(str(page.get("raw_text") or ""))
                clean_tables = _strip_nul_json(tables)
                cur.execute(
                    """
                    INSERT INTO document_pages (document_id, page_number, raw_text, tables_json)
                    VALUES (%s::uuid, %s, %s, %s)
                    """,
                    (
                        parsed_id,
                        int(page["page_number"]),
                        clean_text,
                        Jsonb(clean_tables),
                    ),
                )

    def get_document_pages(self, doc_id: str) -> list[dict[str, Any]]:
        parsed_id = _parse_uuid(doc_id)
        if parsed_id is None:
            return []
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, document_id, page_number, raw_text, tables_json, created_at
                FROM document_pages
                WHERE document_id = %s::uuid
                ORDER BY page_number ASC
                """,
                (parsed_id,),
            )
            return [_normalize_page_row(row) for row in cur.fetchall()]

    def update_document_tax_year(self, doc_id: str, tax_year: int | None) -> bool:
        parsed_id = _parse_uuid(doc_id)
        if parsed_id is None:
            return False
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                UPDATE documents
                SET tax_year = %s,
                    updated_at = NOW()
                WHERE id = %s::uuid
                """,
                (tax_year, parsed_id),
            )
            return cur.rowcount > 0

    def create_sync_run(self, trigger: str) -> int:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO sync_runs (trigger, status)
                VALUES (%s, 'running')
                RETURNING id
                """,
                (trigger,),
            )
            row = cur.fetchone()
            assert row is not None
            return int(row["id"])

    def finish_sync_run(
        self,
        run_id: int,
        status: str,
        stats: dict[str, Any],
        error_message: str | None = None,
    ) -> None:
        clean_error = (
            _strip_nul(error_message) if isinstance(error_message, str) else error_message
        )
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                UPDATE sync_runs
                SET status = %s,
                    stats_json = %s,
                    error_message = %s,
                    finished_at = NOW()
                WHERE id = %s
                """,
                (status, Jsonb(stats), clean_error, run_id),
            )

    def get_latest_sync_run(self) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, trigger, status, stats_json, error_message, started_at, finished_at
                FROM sync_runs
                ORDER BY id DESC
                LIMIT 1
                """
            )
            row = cur.fetchone()
            return dict(row) if row is not None else None

    # --- Phase 2: Accounts ---

    def list_accounts(self, *, active_only: bool = False) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT *
                FROM accounts
                WHERE (%s::boolean = FALSE OR is_active = TRUE)
                ORDER BY owner ASC, institution ASC, account_last4 ASC, id ASC
                """,
                (active_only,),
            )
            return [dict(row) for row in cur.fetchall()]

    def get_account(self, account_id: int) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM accounts WHERE id = %s", (int(account_id),))
            row = cur.fetchone()
            return dict(row) if row is not None else None

    def upsert_account(
        self,
        *,
        institution: str,
        account_label: str,
        account_last4: str = "",
        owner: str = "joint",
        tax_wrapper: str = "taxable",
        plan_number: str = "",
        assumptions_json: dict[str, Any] | None = None,
        is_active: bool = True,
    ) -> dict[str, Any]:
        clean_inst = _strip_nul(institution.strip())
        clean_label = _strip_nul(account_label.strip())
        clean_last4 = _strip_nul(account_last4.strip())
        clean_plan = _strip_nul(plan_number.strip())
        clean_assumptions = _strip_nul_json(assumptions_json or {})
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT *
                FROM accounts
                WHERE lower(institution) = lower(%s)
                  AND account_last4 = %s
                  AND owner = %s
                  AND plan_number = %s
                """,
                (clean_inst, clean_last4, owner, clean_plan),
            )
            existing = cur.fetchone()
            if existing is not None:
                return dict(existing)
            cur.execute(
                """
                INSERT INTO accounts (
                    institution, account_label, account_last4, owner,
                    tax_wrapper, plan_number, assumptions_json, is_active
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                RETURNING *
                """,
                (
                    clean_inst,
                    clean_label,
                    clean_last4,
                    owner,
                    tax_wrapper,
                    clean_plan,
                    Jsonb(clean_assumptions),
                    bool(is_active),
                ),
            )
            row = cur.fetchone()
            assert row is not None
            return dict(row)

    def update_account(
        self,
        account_id: int,
        *,
        account_label: str | None = None,
        owner: str | None = None,
        tax_wrapper: str | None = None,
        assumptions_json: dict[str, Any] | None = None,
        is_active: bool | None = None,
    ) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM accounts WHERE id = %s", (int(account_id),))
            existing = cur.fetchone()
            if existing is None:
                return None
            cur.execute(
                """
                UPDATE accounts
                SET account_label = %s,
                    owner = %s,
                    tax_wrapper = %s,
                    assumptions_json = %s,
                    is_active = %s,
                    updated_at = NOW()
                WHERE id = %s
                RETURNING *
                """,
                (
                    _strip_nul(account_label.strip()) if account_label is not None else existing["account_label"],
                    owner if owner is not None else existing["owner"],
                    tax_wrapper if tax_wrapper is not None else existing["tax_wrapper"],
                    Jsonb(_strip_nul_json(assumptions_json))
                    if assumptions_json is not None
                    else Jsonb(existing["assumptions_json"] or {}),
                    bool(is_active) if is_active is not None else existing["is_active"],
                    int(account_id),
                ),
            )
            row = cur.fetchone()
            return dict(row) if row is not None else None

    # --- Phase 2: Document Parse & Line Items ---

    def save_document_parse(
        self,
        doc_id: str,
        *,
        doc_owner: str | None,
        doc_category: str | None,
        institution: str | None,
        parser_name: str,
        parser_version: str,
        parse_status: str,
        parse_metadata_json: dict[str, Any],
        account_id: int | None = None,
        tax_year: int | None = None,
    ) -> dict[str, Any] | None:
        parsed_id = _parse_uuid(doc_id)
        if parsed_id is None:
            raise ValueError("Invalid document UUID")
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                UPDATE documents
                SET doc_owner = %s,
                    doc_category = %s,
                    institution = %s,
                    parser_name = %s,
                    parser_version = %s,
                    parse_status = %s,
                    parse_metadata_json = %s,
                    account_id = COALESCE(%s, account_id),
                    tax_year = COALESCE(%s, tax_year),
                    parsed_at = NOW(),
                    updated_at = NOW()
                WHERE id = %s::uuid
                RETURNING *
                """,
                (
                    doc_owner,
                    doc_category,
                    _strip_nul(institution) if isinstance(institution, str) else institution,
                    parser_name,
                    parser_version,
                    parse_status,
                    Jsonb(_strip_nul_json(parse_metadata_json)),
                    account_id,
                    tax_year,
                    parsed_id,
                ),
            )
            return _normalize_doc_row(cur.fetchone())

    def replace_document_line_items(
        self,
        doc_id: str,
        items: list[dict[str, Any]],
        *,
        preserve_overridden: bool = True,
    ) -> list[dict[str, Any]]:
        parsed_id = _parse_uuid(doc_id)
        if parsed_id is None:
            raise ValueError("Invalid document UUID")
        with self._connect() as conn, conn.cursor() as cur:
            if preserve_overridden:
                cur.execute(
                    """
                    DELETE FROM line_items
                    WHERE document_id = %s::uuid
                      AND confidence_status <> 'overridden'
                    """,
                    (parsed_id,),
                )
            else:
                cur.execute(
                    "DELETE FROM line_items WHERE document_id = %s::uuid",
                    (parsed_id,),
                )

            inserted: list[dict[str, Any]] = []
            for item in items:
                cur.execute(
                    """
                    INSERT INTO line_items (
                        document_id, account_id, tax_year, page_number, category, label,
                        raw_line, amount_cents, owner, jurisdiction, state_code, taxable_fed, taxable_ca,
                        taxable_ny, taxable_fica, amount_scope, pay_period_start, pay_period_end,
                        parser_tier, confidence_status, reconciliation_status, reconciliation_note,
                        explanation, statement_date, source_metadata_json
                    )
                    VALUES (
                        %s::uuid, %s, %s, %s, %s, %s,
                        %s, %s, %s, %s, %s, %s, %s,
                        %s, %s, %s, %s, %s,
                        %s, %s, %s, %s,
                        %s, %s, %s
                    )
                    RETURNING *
                    """,
                    (
                        parsed_id,
                        item.get("account_id"),
                        int(item["tax_year"]),
                        item.get("page_number"),
                        _strip_nul(str(item["category"])),
                        _strip_nul(str(item["label"])),
                        _strip_nul(str(item["raw_line"])) if item.get("raw_line") is not None else None,
                        int(item["amount_cents"]),
                        str(item.get("owner") or "joint"),
                        str(item.get("jurisdiction") or "all"),
                        _strip_nul(str(item["state_code"])) if item.get("state_code") is not None else None,
                        bool(item.get("taxable_fed", True)),
                        bool(item.get("taxable_ca", True)),
                        bool(item.get("taxable_ny", False)),
                        bool(item.get("taxable_fica", False)),
                        str(item.get("amount_scope") or "period"),
                        item.get("pay_period_start"),
                        item.get("pay_period_end"),
                        str(item.get("parser_tier") or "tier1"),
                        str(item.get("confidence_status") or "confirmed"),
                        str(item.get("reconciliation_status") or "active"),
                        _strip_nul(str(item["reconciliation_note"]))
                        if item.get("reconciliation_note") is not None
                        else None,
                        _strip_nul(str(item["explanation"]))
                        if item.get("explanation") is not None
                        else None,
                        item.get("statement_date"),
                        Jsonb(_strip_nul_json(item.get("source_metadata_json") or {})),
                    ),
                )
                row = cur.fetchone()
                if row is not None:
                    inserted.append(_normalize_page_row(row))
            return inserted

    def list_line_items(
        self,
        *,
        tax_year: int | None = None,
        document_id: str | None = None,
        active_docs_only: bool = True,
    ) -> list[dict[str, Any]]:
        parsed_doc_id = _parse_uuid(document_id) if document_id is not None else None
        if document_id is not None and parsed_doc_id is None:
            return []
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT li.*
                FROM line_items li
                JOIN documents d ON d.id = li.document_id
                WHERE (%s::integer IS NULL OR li.tax_year = %s::integer)
                  AND (%s::uuid IS NULL OR li.document_id = %s::uuid)
                  AND (%s::boolean = FALSE OR d.status = 'active')
                ORDER BY li.tax_year DESC, li.document_id ASC, li.page_number ASC NULLS LAST, li.id ASC
                """,
                (tax_year, tax_year, parsed_doc_id, parsed_doc_id, active_docs_only),
            )
            return [_normalize_page_row(row) for row in cur.fetchall()]

    def get_line_item(self, item_id: int) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM line_items WHERE id = %s", (int(item_id),))
            row = cur.fetchone()
            return _normalize_page_row(row) if row is not None else None

    def update_line_item_reconciliation(
        self,
        updates: dict[int, tuple[str, str]],
    ) -> int:
        if not updates:
            return 0
        updated = 0
        with self._connect() as conn, conn.cursor() as cur:
            for item_id, (recon_status, note) in updates.items():
                cur.execute(
                    """
                    UPDATE line_items
                    SET reconciliation_status = %s,
                        reconciliation_note = %s,
                        updated_at = NOW()
                    WHERE id = %s
                      AND confidence_status <> 'excluded'
                      AND reconciliation_status <> 'excluded_user'
                    """,
                    (recon_status, _strip_nul(note) if note is not None else None, int(item_id)),
                )
                updated += cur.rowcount
        return updated

    def override_line_item(
        self,
        item_id: int,
        *,
        user_id: int | None,
        amount_cents: int | None = None,
        category: str | None = None,
        taxable_fed: bool | None = None,
        taxable_ca: bool | None = None,
        taxable_ny: bool | None = None,
        taxable_fica: bool | None = None,
        exclude: bool | None = None,
        reason: str = "",
    ) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM line_items WHERE id = %s", (int(item_id),))
            before = cur.fetchone()
            if before is None:
                return None

            before_snapshot = {
                "amount_cents": before["amount_cents"],
                "category": before["category"],
                "taxable_fed": before["taxable_fed"],
                "taxable_ca": before["taxable_ca"],
                "taxable_ny": before["taxable_ny"],
                "taxable_fica": before["taxable_fica"],
                "confidence_status": before["confidence_status"],
                "reconciliation_status": before["reconciliation_status"],
            }

            new_amount = int(amount_cents) if amount_cents is not None else before["amount_cents"]
            new_category = _strip_nul(category.strip()) if category is not None else before["category"]
            new_fed = bool(taxable_fed) if taxable_fed is not None else before["taxable_fed"]
            new_ca = bool(taxable_ca) if taxable_ca is not None else before["taxable_ca"]
            new_ny = bool(taxable_ny) if taxable_ny is not None else before["taxable_ny"]
            new_fica = bool(taxable_fica) if taxable_fica is not None else before["taxable_fica"]
            if exclude is True:
                new_conf = "excluded"
                new_recon = "excluded_user"
                action = "exclude"
            elif exclude is False:
                new_conf = "overridden"
                new_recon = "active"
                action = "restore"
            else:
                new_conf = "overridden"
                new_recon = (
                    "active" if before["reconciliation_status"] == "excluded_user" else before["reconciliation_status"]
                )
                action = "override"

            orig_amount = (
                before["original_amount_cents"]
                if before["original_amount_cents"] is not None
                else before["amount_cents"]
            )
            orig_cat = (
                before["original_category"]
                if before["original_category"] is not None
                else before["category"]
            )

            cur.execute(
                """
                UPDATE line_items
                SET amount_cents = %s,
                    category = %s,
                    taxable_fed = %s,
                    taxable_ca = %s,
                    taxable_ny = %s,
                    taxable_fica = %s,
                    confidence_status = %s,
                    reconciliation_status = %s,
                    original_amount_cents = %s,
                    original_category = %s,
                    updated_at = NOW()
                WHERE id = %s
                RETURNING *
                """,
                (
                    new_amount,
                    new_category,
                    new_fed,
                    new_ca,
                    new_ny,
                    new_fica,
                    new_conf,
                    new_recon,
                    orig_amount,
                    orig_cat,
                    int(item_id),
                ),
            )
            after = cur.fetchone()
            assert after is not None
            after_snapshot = {
                "amount_cents": after["amount_cents"],
                "category": after["category"],
                "taxable_fed": after["taxable_fed"],
                "taxable_ca": after["taxable_ca"],
                "taxable_ny": after["taxable_ny"],
                "taxable_fica": after["taxable_fica"],
                "confidence_status": after["confidence_status"],
                "reconciliation_status": after["reconciliation_status"],
            }
            cur.execute(
                """
                INSERT INTO line_item_overrides_audit (
                    line_item_id, user_id, action, before_json, after_json, reason
                )
                VALUES (%s, %s, %s, %s, %s, %s)
                """,
                (
                    int(item_id),
                    user_id,
                    action,
                    Jsonb(before_snapshot),
                    Jsonb(after_snapshot),
                    _strip_nul(reason.strip()) if reason else None,
                ),
            )
            return _normalize_page_row(after)

    def confirm_line_item(self, item_id: int, *, user_id: int | None) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM line_items WHERE id = %s", (int(item_id),))
            before = cur.fetchone()
            if before is None:
                return None
            cur.execute(
                """
                UPDATE line_items
                SET confidence_status = 'confirmed',
                    updated_at = NOW()
                WHERE id = %s
                RETURNING *
                """,
                (int(item_id),),
            )
            after = cur.fetchone()
            assert after is not None
            cur.execute(
                """
                INSERT INTO line_item_overrides_audit (
                    line_item_id, user_id, action, before_json, after_json, reason
                )
                VALUES (%s, %s, 'confirm', %s, %s, %s)
                """,
                (
                    int(item_id),
                    user_id,
                    Jsonb({"confidence_status": before["confidence_status"]}),
                    Jsonb({"confidence_status": "confirmed"}),
                    "User confirmed Tier 2 extracted item",
                ),
            )
            return _normalize_page_row(after)

    def list_line_item_audit(self, item_id: int) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT a.*, u.username
                FROM line_item_overrides_audit a
                LEFT JOIN users u ON u.id = a.user_id
                WHERE a.line_item_id = %s
                ORDER BY a.id DESC
                """,
                (int(item_id),),
            )
            return [dict(row) for row in cur.fetchall()]

    # --- Phase 2: Label Mappings ---

    def list_label_mappings(self, institution: str | None = None) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT *
                FROM label_mappings
                WHERE (%s::text IS NULL OR lower(institution) = lower(%s::text))
                ORDER BY institution ASC, raw_label ASC
                """,
                (institution, institution),
            )
            return [dict(row) for row in cur.fetchall()]

    def upsert_label_mapping(
        self,
        *,
        institution: str,
        raw_label: str,
        mapped_category: str,
        taxable_fed: bool,
        taxable_ca: bool,
        taxable_ny: bool,
        taxable_fica: bool = False,
        explanation: str = "",
    ) -> dict[str, Any]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO label_mappings (
                    institution, raw_label, mapped_category,
                    taxable_fed, taxable_ca, taxable_ny, taxable_fica, explanation
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (institution, raw_label) DO UPDATE SET
                    mapped_category = EXCLUDED.mapped_category,
                    taxable_fed = EXCLUDED.taxable_fed,
                    taxable_ca = EXCLUDED.taxable_ca,
                    taxable_ny = EXCLUDED.taxable_ny,
                    taxable_fica = EXCLUDED.taxable_fica,
                    explanation = EXCLUDED.explanation,
                    updated_at = NOW()
                RETURNING *
                """,
                (
                    _strip_nul(institution.strip()),
                    _strip_nul(raw_label.strip()),
                    _strip_nul(mapped_category.strip()),
                    bool(taxable_fed),
                    bool(taxable_ca),
                    bool(taxable_ny),
                    bool(taxable_fica),
                    _strip_nul(explanation.strip()) if explanation else None,
                ),
            )
            row = cur.fetchone()
            assert row is not None
            return dict(row)

    # --- Phase 2: Nextcloud Move Log ---

    def record_move_log(
        self,
        *,
        document_id: str,
        from_path: str,
        to_path: str,
        reason: str,
        initiated_by: str,
    ) -> dict[str, Any]:
        parsed_id = _parse_uuid(document_id)
        if parsed_id is None:
            raise ValueError("Invalid document UUID")
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO nextcloud_move_log (
                    document_id, from_path, to_path, reason, status, initiated_by
                )
                VALUES (%s::uuid, %s, %s, %s, 'moved', %s)
                RETURNING *
                """,
                (
                    parsed_id,
                    _strip_nul(from_path),
                    _strip_nul(to_path),
                    _strip_nul(reason),
                    _strip_nul(initiated_by),
                ),
            )
            row = cur.fetchone()
            assert row is not None
            return _normalize_page_row(row)

    def list_move_logs(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT m.*, d.original_filename
                FROM nextcloud_move_log m
                LEFT JOIN documents d ON d.id = m.document_id
                ORDER BY m.id DESC
                LIMIT %s
                """,
                (max(1, min(int(limit), 500)),),
            )
            return [_normalize_page_row(row) for row in cur.fetchall()]

    def get_move_log(self, move_id: int) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM nextcloud_move_log WHERE id = %s", (int(move_id),))
            row = cur.fetchone()
            return _normalize_page_row(row) if row is not None else None

    def mark_move_undone(self, move_id: int) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                UPDATE nextcloud_move_log
                SET status = 'undone',
                    undone_at = NOW()
                WHERE id = %s
                RETURNING *
                """,
                (int(move_id),),
            )
            row = cur.fetchone()
            return _normalize_page_row(row) if row is not None else None

    def update_document_path_after_move(
        self,
        doc_id: str,
        *,
        nextcloud_path: str,
        folder_path: str,
        original_filename: str,
        tax_year: int | None,
        nextcloud_etag: str | None = None,
    ) -> dict[str, Any] | None:
        parsed_id = _parse_uuid(doc_id)
        if parsed_id is None:
            raise ValueError("Invalid document UUID")
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                UPDATE documents
                SET nextcloud_path = %s,
                    folder_path = %s,
                    original_filename = %s,
                    tax_year = COALESCE(%s, tax_year),
                    nextcloud_etag = COALESCE(%s, nextcloud_etag),
                    updated_at = NOW()
                WHERE id = %s::uuid
                RETURNING *
                """,
                (
                    _strip_nul(nextcloud_path),
                    _strip_nul(folder_path),
                    _strip_nul(original_filename),
                    tax_year,
                    nextcloud_etag,
                    parsed_id,
                ),
            )
            return _normalize_doc_row(cur.fetchone())

    # --- Phase 2: Tax Configs & Prior-Year Returns ---

    def get_tax_config(self, tax_year: int) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM tax_configs WHERE tax_year = %s", (int(tax_year),))
            row = cur.fetchone()
            return dict(row) if row is not None else None

    def upsert_tax_config(self, tax_year: int, config_json: dict[str, Any]) -> dict[str, Any]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO tax_configs (tax_year, config_json)
                VALUES (%s, %s)
                ON CONFLICT (tax_year) DO UPDATE SET
                    config_json = EXCLUDED.config_json,
                    updated_at = NOW()
                RETURNING *
                """,
                (int(tax_year), Jsonb(_strip_nul_json(config_json))),
            )
            row = cur.fetchone()
            assert row is not None
            return dict(row)

    def get_prior_year_return(self, tax_year: int) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM prior_year_returns WHERE tax_year = %s", (int(tax_year),))
            row = cur.fetchone()
            if row is None:
                return None
            out = dict(row)
            if out.get("source_document_id") is not None:
                out["source_document_id"] = str(out["source_document_id"])
            return out

    def upsert_prior_year_return(self, tax_year: int, data: dict[str, Any]) -> dict[str, Any]:
        source_doc_id = _parse_uuid(data["source_document_id"]) if data.get("source_document_id") else None
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO prior_year_returns (
                    tax_year, filing_status, fed_agi_cents, fed_total_tax_cents,
                    ca_agi_cents, ca_total_tax_cents, ny_agi_cents, ny_total_tax_cents,
                    fed_cap_loss_carryforward_cents, ca_cap_loss_carryforward_cents,
                    state_returns_json, source_document_id, confirmed, notes
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::uuid, %s, %s)
                ON CONFLICT (tax_year) DO UPDATE SET
                    filing_status = EXCLUDED.filing_status,
                    fed_agi_cents = EXCLUDED.fed_agi_cents,
                    fed_total_tax_cents = EXCLUDED.fed_total_tax_cents,
                    ca_agi_cents = EXCLUDED.ca_agi_cents,
                    ca_total_tax_cents = EXCLUDED.ca_total_tax_cents,
                    ny_agi_cents = EXCLUDED.ny_agi_cents,
                    ny_total_tax_cents = EXCLUDED.ny_total_tax_cents,
                    fed_cap_loss_carryforward_cents = EXCLUDED.fed_cap_loss_carryforward_cents,
                    ca_cap_loss_carryforward_cents = EXCLUDED.ca_cap_loss_carryforward_cents,
                    state_returns_json = EXCLUDED.state_returns_json,
                    source_document_id = COALESCE(EXCLUDED.source_document_id, prior_year_returns.source_document_id),
                    confirmed = EXCLUDED.confirmed,
                    notes = EXCLUDED.notes,
                    updated_at = NOW()
                RETURNING *
                """,
                (
                    int(tax_year),
                    str(data.get("filing_status") or "mfj"),
                    int(data.get("fed_agi_cents") or 0),
                    int(data.get("fed_total_tax_cents") or 0),
                    int(data.get("ca_agi_cents") or 0),
                    int(data.get("ca_total_tax_cents") or 0),
                    int(data.get("ny_agi_cents") or 0),
                    int(data.get("ny_total_tax_cents") or 0),
                    int(data.get("fed_cap_loss_carryforward_cents") or 0),
                    int(data.get("ca_cap_loss_carryforward_cents") or 0),
                    Jsonb(_strip_nul_json(data.get("state_returns_json") or {})),
                    source_doc_id,
                    bool(data.get("confirmed", False)),
                    _strip_nul(str(data["notes"])) if data.get("notes") is not None else None,
                ),
            )
            row = cur.fetchone()
            assert row is not None
            out = dict(row)
            if out.get("source_document_id") is not None:
                out["source_document_id"] = str(out["source_document_id"])
            return out

    # --- Phase 2: RSU Grants, Vests & Estimated Payments ---

    def list_rsu_grants(self) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM rsu_grants ORDER BY grant_label ASC")
            return [dict(row) for row in cur.fetchall()]

    def get_rsu_grant(self, grant_id: int) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM rsu_grants WHERE id = %s", (int(grant_id),))
            row = cur.fetchone()
            return dict(row) if row is not None else None

    def upsert_rsu_grant(self, data: dict[str, Any]) -> dict[str, Any]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO rsu_grants (
                    grant_label, ticker, assumed_share_price_cents,
                    ny_allocation_pct, ca_allocation_pct, state_allocations_json,
                    owner, employer, ny_workdays, total_workdays, grant_date, notes
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (grant_label) DO UPDATE SET
                    ticker = CASE WHEN EXCLUDED.ticker <> '' THEN EXCLUDED.ticker ELSE rsu_grants.ticker END,
                    assumed_share_price_cents = COALESCE(EXCLUDED.assumed_share_price_cents, rsu_grants.assumed_share_price_cents),
                    ny_allocation_pct = EXCLUDED.ny_allocation_pct,
                    ca_allocation_pct = EXCLUDED.ca_allocation_pct,
                    state_allocations_json = CASE
                        WHEN EXCLUDED.state_allocations_json <> '{}'::jsonb THEN EXCLUDED.state_allocations_json
                        ELSE rsu_grants.state_allocations_json
                    END,
                    owner = EXCLUDED.owner,
                    employer = CASE WHEN EXCLUDED.employer <> '' THEN EXCLUDED.employer ELSE rsu_grants.employer END,
                    ny_workdays = COALESCE(EXCLUDED.ny_workdays, rsu_grants.ny_workdays),
                    total_workdays = COALESCE(EXCLUDED.total_workdays, rsu_grants.total_workdays),
                    grant_date = COALESCE(EXCLUDED.grant_date, rsu_grants.grant_date),
                    notes = COALESCE(EXCLUDED.notes, rsu_grants.notes),
                    updated_at = NOW()
                RETURNING *
                """,
                (
                    _strip_nul(str(data["grant_label"]).strip()),
                    _strip_nul(str(data.get("ticker") or "")).strip(),
                    data.get("assumed_share_price_cents"),
                    data.get("ny_allocation_pct", 0),
                    data.get("ca_allocation_pct", 100),
                    Jsonb(_strip_nul_json(data.get("state_allocations_json") or {})),
                    str(data.get("owner") or "user"),
                    _strip_nul(str(data.get("employer") or "")).strip(),
                    data.get("ny_workdays"),
                    data.get("total_workdays"),
                    data.get("grant_date"),
                    _strip_nul(str(data["notes"])) if data.get("notes") is not None else None,
                ),
            )
            row = cur.fetchone()
            assert row is not None
            return dict(row)

    def update_rsu_grant(self, grant_id: int, data: dict[str, Any]) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM rsu_grants WHERE id = %s", (int(grant_id),))
            existing = cur.fetchone()
            if existing is None:
                return None
            cur.execute(
                """
                UPDATE rsu_grants
                SET grant_label = %s,
                    owner = %s,
                    employer = %s,
                    ticker = %s,
                    assumed_share_price_cents = %s,
                    ny_allocation_pct = %s,
                    ca_allocation_pct = %s,
                    state_allocations_json = %s,
                    ny_workdays = %s,
                    total_workdays = %s,
                    grant_date = %s,
                    notes = %s,
                    updated_at = NOW()
                WHERE id = %s
                RETURNING *
                """,
                (
                    _strip_nul(str(data["grant_label"]).strip()) if data.get("grant_label") else existing["grant_label"],
                    str(data["owner"]) if data.get("owner") in ("user", "spouse") else existing["owner"],
                    _strip_nul(str(data["employer"]).strip()) if data.get("employer") is not None else existing["employer"],
                    _strip_nul(str(data["ticker"])) if "ticker" in data else existing["ticker"],
                    data.get("assumed_share_price_cents", existing["assumed_share_price_cents"]),
                    data.get("ny_allocation_pct", existing["ny_allocation_pct"]),
                    data.get("ca_allocation_pct", existing["ca_allocation_pct"]),
                    Jsonb(_strip_nul_json(data["state_allocations_json"]))
                    if "state_allocations_json" in data and isinstance(data["state_allocations_json"], dict)
                    else existing.get("state_allocations_json") or {},
                    data.get("ny_workdays", existing["ny_workdays"]),
                    data.get("total_workdays", existing["total_workdays"]),
                    data.get("grant_date", existing["grant_date"]),
                    _strip_nul(str(data["notes"])) if data.get("notes") is not None else existing["notes"],
                    int(grant_id),
                ),
            )
            row = cur.fetchone()
            return dict(row) if row is not None else None

    def list_rsu_vests(self, grant_id: int | None = None) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT *
                FROM rsu_vests
                WHERE (%s::bigint IS NULL OR grant_id = %s::bigint)
                ORDER BY vest_date ASC, id ASC
                """,
                (grant_id, grant_id),
            )
            out: list[dict[str, Any]] = []
            for row in cur.fetchall():
                item = dict(row)
                if item.get("reconciled_document_id") is not None:
                    item["reconciled_document_id"] = str(item["reconciled_document_id"])
                out.append(item)
            return out

    def upsert_rsu_vest(self, data: dict[str, Any]) -> dict[str, Any]:
        doc_id = (
            _parse_uuid(data["reconciled_document_id"])
            if data.get("reconciled_document_id")
            else None
        )
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO rsu_vests (
                    grant_id, vest_date, shares, status, actual_fmv_cents,
                    actual_gross_cents, tax_shares_sold, net_shares,
                    sale_price_cents, total_taxes_cents, reconciled_document_id
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::uuid)
                ON CONFLICT (grant_id, vest_date) DO UPDATE SET
                    shares = EXCLUDED.shares,
                    status = EXCLUDED.status,
                    actual_fmv_cents = COALESCE(EXCLUDED.actual_fmv_cents, rsu_vests.actual_fmv_cents),
                    actual_gross_cents = COALESCE(EXCLUDED.actual_gross_cents, rsu_vests.actual_gross_cents),
                    tax_shares_sold = COALESCE(EXCLUDED.tax_shares_sold, rsu_vests.tax_shares_sold),
                    net_shares = COALESCE(EXCLUDED.net_shares, rsu_vests.net_shares),
                    sale_price_cents = COALESCE(EXCLUDED.sale_price_cents, rsu_vests.sale_price_cents),
                    total_taxes_cents = COALESCE(EXCLUDED.total_taxes_cents, rsu_vests.total_taxes_cents),
                    reconciled_document_id = COALESCE(EXCLUDED.reconciled_document_id, rsu_vests.reconciled_document_id),
                    updated_at = NOW()
                RETURNING *
                """,
                (
                    int(data["grant_id"]),
                    data["vest_date"],
                    data["shares"],
                    str(data.get("status") or "projected"),
                    data.get("actual_fmv_cents"),
                    data.get("actual_gross_cents"),
                    data.get("tax_shares_sold"),
                    data.get("net_shares"),
                    data.get("sale_price_cents"),
                    data.get("total_taxes_cents"),
                    doc_id,
                ),
            )
            row = cur.fetchone()
            assert row is not None
            item = dict(row)
            if item.get("reconciled_document_id") is not None:
                item["reconciled_document_id"] = str(item["reconciled_document_id"])
            return item

    def update_rsu_vest(self, vest_id: int, data: dict[str, Any]) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT * FROM rsu_vests WHERE id = %s", (int(vest_id),))
            existing = cur.fetchone()
            if existing is None:
                return None
            doc_id = (
                _parse_uuid(data["reconciled_document_id"])
                if data.get("reconciled_document_id")
                else existing["reconciled_document_id"]
            )
            cur.execute(
                """
                UPDATE rsu_vests
                SET vest_date = %s,
                    shares = %s,
                    status = %s,
                    actual_fmv_cents = %s,
                    actual_gross_cents = %s,
                    tax_shares_sold = %s,
                    net_shares = %s,
                    sale_price_cents = %s,
                    total_taxes_cents = %s,
                    reconciled_document_id = %s,
                    updated_at = NOW()
                WHERE id = %s
                RETURNING *
                """,
                (
                    data.get("vest_date", existing["vest_date"]),
                    data.get("shares", existing["shares"]),
                    data.get("status", existing["status"]),
                    data.get("actual_fmv_cents", existing["actual_fmv_cents"]),
                    data.get("actual_gross_cents", existing["actual_gross_cents"]),
                    data.get("tax_shares_sold", existing["tax_shares_sold"]),
                    data.get("net_shares", existing["net_shares"]),
                    data.get("sale_price_cents", existing["sale_price_cents"]),
                    data.get("total_taxes_cents", existing["total_taxes_cents"]),
                    doc_id,
                    int(vest_id),
                ),
            )
            row = cur.fetchone()
            if row is None:
                return None
            item = dict(row)
            if item.get("reconciled_document_id") is not None:
                item["reconciled_document_id"] = str(item["reconciled_document_id"])
            return item

    def delete_rsu_vest(self, vest_id: int) -> bool:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("DELETE FROM rsu_vests WHERE id = %s", (int(vest_id),))
            return cur.rowcount > 0

    def list_estimated_payments(self, tax_year: int) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT *
                FROM estimated_payments
                WHERE tax_year = %s
                ORDER BY payment_date ASC, id ASC
                """,
                (int(tax_year),),
            )
            return [dict(row) for row in cur.fetchall()]

    def create_estimated_payment(
        self,
        *,
        tax_year: int,
        jurisdiction: str,
        payment_date: Any,
        amount_cents: int,
        quarter: int | None = None,
        notes: str | None = None,
    ) -> dict[str, Any]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO estimated_payments (
                    tax_year, jurisdiction, payment_date, amount_cents, quarter, notes
                )
                VALUES (%s, %s, %s, %s, %s, %s)
                RETURNING *
                """,
                (
                    int(tax_year),
                    str(jurisdiction),
                    payment_date,
                    int(amount_cents),
                    quarter,
                    _strip_nul(notes) if notes is not None else None,
                ),
            )
            row = cur.fetchone()
            assert row is not None
            return dict(row)

    def delete_estimated_payment(self, payment_id: int) -> bool:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("DELETE FROM estimated_payments WHERE id = %s", (int(payment_id),))
            return cur.rowcount > 0

    def get_app_setting(self, key: str) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT value_json FROM app_settings WHERE key = %s", (str(key),))
            row = cur.fetchone()
            if row is None:
                return None
            val = row.get("value_json")
            return dict(val) if isinstance(val, dict) else None

    def upsert_app_setting(self, key: str, value_json: dict[str, Any]) -> dict[str, Any]:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO app_settings (key, value_json)
                VALUES (%s, %s)
                ON CONFLICT (key) DO UPDATE SET
                    value_json = EXCLUDED.value_json,
                    updated_at = NOW()
                RETURNING *
                """,
                (_strip_nul(str(key)), Jsonb(_strip_nul_json(value_json))),
            )
            row = cur.fetchone()
            assert row is not None
            val = row.get("value_json")
            return dict(val) if isinstance(val, dict) else {}

    def get_household_settings(self) -> dict[str, Any]:
        from src.state_registry import HOUSEHOLD_SETTINGS_KEY, normalize_household_settings

        raw = self.get_app_setting(HOUSEHOLD_SETTINGS_KEY)
        return normalize_household_settings(raw)

    def save_household_settings(self, payload: dict[str, Any]) -> dict[str, Any]:
        from src.state_registry import HOUSEHOLD_SETTINGS_KEY, validate_household_settings_payload

        normalized = validate_household_settings_payload(payload)
        saved = self.upsert_app_setting(HOUSEHOLD_SETTINGS_KEY, normalized)
        return normalize_household_settings(saved)

