from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import logging
import os
from pathlib import Path
import re
from typing import Any

from src.config import normalize_nextcloud_path
from src.nextcloud_client import (
    NextcloudConflictError,
    NextcloudError,
    RemotePdfEntry,
    _sanitize_error_text,
)
from src.pdf_inspector import (
    PdfInspectionResult,
    PdfValidationError,
    SafePdfCache,
    inspect_pdf_bytes,
    validate_pdf_bytes,
)

logger = logging.getLogger(__name__)

_SAFE_STEM_RE = re.compile(r"[^A-Za-z0-9._-]+")
_COMPLETED_EXTRACTION_STATUSES = frozenset(
    {"extracted", "scanned_no_text", "encrypted_pdf"}
)


def _sanitize_upload_filename(raw_base: str, sha256: str) -> str:
    """Sanitize an uploaded PDF basename while preserving a safe .pdf suffix."""
    stem = Path(raw_base).stem
    safe_stem = _SAFE_STEM_RE.sub("_", stem).strip("._-")
    if not safe_stem:
        safe_stem = f"upload_{sha256[:12]}"
    return f"{safe_stem[:120]}.pdf"


class SyncService:
    """Orchestrates Nextcloud WebDAV sync, UI PDF uploads, and PDF re-extraction."""

    def __init__(
        self,
        db: Any,
        nextcloud_client: Any,
        pdf_cache: SafePdfCache,
        nextcloud_app_password_for_redaction: str = "",
        parse_service: Any = None,
        auto_filer: Any = None,
        auto_file_on_sync: bool = False,
    ) -> None:
        self.db = db
        self.nextcloud_client = nextcloud_client
        self.pdf_cache = pdf_cache
        self._app_password = nextcloud_app_password_for_redaction or ""
        self.parse_service = parse_service
        self.auto_filer = auto_filer
        self.auto_file_on_sync = bool(auto_file_on_sync)
        self._sync_lock = asyncio.Lock()

    async def _auto_parse_document(
        self,
        doc_id: str,
        fallback_tax_year: int | None,
    ) -> tuple[bool, int | None]:
        if self.parse_service is None:
            return False, fallback_tax_year
        try:
            res = await self.parse_service.parse_document(doc_id, reconcile_year=False)
            summary = res.get("parse_result_summary") if isinstance(res, dict) else None
            resolved_year = (
                summary.get("tax_year")
                if isinstance(summary, dict) and summary.get("tax_year") is not None
                else fallback_tax_year
            )
            return True, resolved_year
        except Exception as exc:
            logger.warning(
                "Non-fatal auto-parse failed for document %s: %s",
                doc_id,
                self._sanitize(f"{type(exc).__name__}: {exc}"),
            )
            return False, fallback_tax_year

    def _sanitize(self, message: str) -> str:
        username = getattr(self.nextcloud_client, "username", "")
        return _sanitize_error_text(
            message,
            app_password=self._app_password,
            username=username if isinstance(username, str) else "",
        )

    def _build_remote_full_path(self, relative_subpath: str) -> str:
        raw_tax_path = getattr(self.nextcloud_client, "tax_path", "/")
        tax_path = normalize_nextcloud_path(
            raw_tax_path if isinstance(raw_tax_path, str) and raw_tax_path.strip() else "/"
        )
        if tax_path == "/":
            return f"/{relative_subpath}"
        return f"{tax_path}/{relative_subpath}"

    def _cache_file_exists(self, cache_filename: str | None) -> bool:
        if not cache_filename:
            return False
        try:
            return self.pdf_cache.resolve_path(cache_filename).is_file()
        except (OSError, ValueError):
            return False

    def _resolve_cache_filename(
        self,
        existing_doc: dict[str, Any] | None,
        data: bytes,
    ) -> str:
        if existing_doc is not None:
            existing_name = existing_doc.get("cache_filename")
            if self._cache_file_exists(existing_name):
                return str(existing_name)
        return self.pdf_cache.store(data)

    def _save_inspection(
        self,
        doc_id: str,
        inspection: PdfInspectionResult,
    ) -> str | None:
        err_msg = (
            self._sanitize(inspection.error_message)
            if inspection.error_message
            else None
        )
        self.db.save_extraction(
            doc_id,
            inspection.pages,
            inspection.extraction_status,
            inspection.page_count,
            inspection.text_char_count,
            error_message=err_msg,
        )
        return err_msg

    def _upsert_and_save_inspection(
        self,
        *,
        sha256: str,
        nextcloud_path: str,
        nextcloud_etag: str,
        original_filename: str,
        cache_filename: str,
        tax_year: int | None,
        folder_path: str,
        source: str,
        inspection: PdfInspectionResult,
    ) -> dict[str, Any]:
        doc = self.db.upsert_document(
            {
                "sha256": sha256,
                "nextcloud_path": nextcloud_path,
                "nextcloud_etag": nextcloud_etag,
                "original_filename": original_filename,
                "cache_filename": cache_filename,
                "size_bytes": inspection.size_bytes,
                "tax_year": tax_year,
                "folder_path": folder_path,
                "source": source,
                "status": "active",
                "extraction_status": "pending",
                "page_count": 0,
                "text_char_count": 0,
                "extraction_error": None,
                "last_synced_at": datetime.now(timezone.utc),
            }
        )
        self._save_inspection(doc["id"], inspection)
        return self.db.get_document(doc["id"]) or doc

    async def _process_remote_entry(
        self,
        entry: RemotePdfEntry,
        stats: dict[str, int],
        *,
        parsed_doc_ids: list[str] | None = None,
        affected_years: set[int] | None = None,
    ) -> None:
        existing_by_path = await asyncio.to_thread(
            self.db.get_document_by_nextcloud_path, entry.full_path
        )
        if (
            existing_by_path is not None
            and existing_by_path.get("status") == "active"
            and bool(entry.etag)
            and existing_by_path.get("nextcloud_etag") == entry.etag
        ):
            stats["unchanged"] += 1
            return

        raw_bytes = await self.nextcloud_client.download_pdf(entry.full_path)
        sha256 = await asyncio.to_thread(validate_pdf_bytes, raw_bytes, entry.filename)

        existing_by_sha = await asyncio.to_thread(self.db.get_document_by_sha256, sha256)
        cache_filename = await asyncio.to_thread(
            self._resolve_cache_filename, existing_by_sha, raw_bytes
        )

        if existing_by_sha is not None:
            needs_extraction = (
                existing_by_sha.get("extraction_status")
                not in _COMPLETED_EXTRACTION_STATUSES
            )
            inspection = (
                await asyncio.to_thread(inspect_pdf_bytes, raw_bytes, entry.filename)
                if needs_extraction
                else None
            )
            doc = await asyncio.to_thread(
                self.db.upsert_document,
                {
                    "sha256": sha256,
                    "nextcloud_path": entry.full_path,
                    "nextcloud_etag": entry.etag,
                    "original_filename": entry.filename,
                    "cache_filename": cache_filename,
                    "size_bytes": len(raw_bytes),
                    "tax_year": entry.tax_year,
                    "folder_path": entry.folder_path,
                    "source": existing_by_sha.get("source") or "nextcloud",
                    "status": "active",
                    "extraction_status": (
                        "pending"
                        if inspection is not None
                        else existing_by_sha.get("extraction_status", "pending")
                    ),
                    "page_count": (
                        0
                        if inspection is not None
                        else existing_by_sha.get("page_count", 0)
                    ),
                    "text_char_count": (
                        0
                        if inspection is not None
                        else existing_by_sha.get("text_char_count", 0)
                    ),
                    "extraction_error": (
                        None
                        if inspection is not None
                        else existing_by_sha.get("extraction_error")
                    ),
                    "last_synced_at": datetime.now(timezone.utc),
                },
            )
            if inspection is not None:
                await asyncio.to_thread(self._save_inspection, doc["id"], inspection)
                if inspection.extraction_status == "error":
                    stats["errors"] += 1
            if self.parse_service is not None and (
                inspection is not None or doc.get("parse_status") == "pending"
            ):
                parsed_ok, resolved_yr = await self._auto_parse_document(
                    doc["id"], doc.get("tax_year")
                )
                if parsed_ok:
                    if parsed_doc_ids is not None:
                        parsed_doc_ids.append(doc["id"])
                    if affected_years is not None and resolved_yr is not None:
                        affected_years.add(resolved_yr)
            stats["deduplicated"] += 1
            stats["updated"] += 1
            return

        inspection = await asyncio.to_thread(inspect_pdf_bytes, raw_bytes, entry.filename)
        doc = await asyncio.to_thread(
            self._upsert_and_save_inspection,
            sha256=sha256,
            nextcloud_path=entry.full_path,
            nextcloud_etag=entry.etag,
            original_filename=entry.filename,
            cache_filename=cache_filename,
            tax_year=entry.tax_year,
            folder_path=entry.folder_path,
            source="nextcloud",
            inspection=inspection,
        )
        if inspection.extraction_status == "error":
            stats["errors"] += 1
        if self.parse_service is not None:
            parsed_ok, resolved_yr = await self._auto_parse_document(
                doc["id"], doc.get("tax_year")
            )
            if parsed_ok:
                if parsed_doc_ids is not None:
                    parsed_doc_ids.append(doc["id"])
                if affected_years is not None and resolved_yr is not None:
                    affected_years.add(resolved_yr)
        if existing_by_path is not None:
            stats["updated"] += 1
        else:
            stats["added"] += 1

    async def sync_from_nextcloud(self, trigger: str = "manual") -> dict[str, Any]:
        """Synchronize PDFs from Nextcloud under an exclusive lock."""
        async with self._sync_lock:
            run_id = await asyncio.to_thread(self.db.create_sync_run, trigger)
            stats: dict[str, int] = {
                "discovered": 0,
                "added": 0,
                "updated": 0,
                "unchanged": 0,
                "deduplicated": 0,
                "archived": 0,
                "errors": 0,
            }

            try:
                entries = await self.nextcloud_client.list_pdfs()
            except Exception as exc:
                sanitized_error = self._sanitize(f"{type(exc).__name__}: {exc}")
                await asyncio.to_thread(
                    self.db.finish_sync_run,
                    run_id,
                    "error",
                    stats,
                    error_message=sanitized_error,
                )
                return {
                    "run_id": run_id,
                    "status": "error",
                    "error": sanitized_error,
                    **stats,
                }

            stats["discovered"] = len(entries)
            present_paths = {entry.full_path for entry in entries}
            parsed_doc_ids: list[str] = []
            affected_years: set[int] = set()

            for entry in entries:
                try:
                    await self._process_remote_entry(
                        entry,
                        stats,
                        parsed_doc_ids=parsed_doc_ids,
                        affected_years=affected_years,
                    )
                except Exception as exc:
                    stats["errors"] += 1
                    logger.warning(
                        "Failed syncing Nextcloud PDF %s: %s",
                        entry.full_path,
                        self._sanitize(f"{type(exc).__name__}: {exc}"),
                    )

            stats["archived"] = await asyncio.to_thread(
                self.db.mark_missing_documents, present_paths
            )

            if self.parse_service is not None:
                for yr in sorted(affected_years):
                    try:
                        await self.parse_service.reconcile_year(yr)
                    except Exception as exc:
                        logger.warning(
                            "Non-fatal reconciliation failed for tax year %s: %s",
                            yr,
                            self._sanitize(f"{type(exc).__name__}: {exc}"),
                        )

            if self.auto_filer is not None and self.auto_file_on_sync and parsed_doc_ids:
                try:
                    await self.auto_filer.apply_moves(parsed_doc_ids, initiated_by="sync")
                except Exception as exc:
                    logger.warning(
                        "Non-fatal auto-file failed during sync: %s",
                        self._sanitize(f"{type(exc).__name__}: {exc}"),
                    )

            await asyncio.to_thread(self.db.finish_sync_run, run_id, "success", stats)
            return {
                "run_id": run_id,
                "status": "success",
                **stats,
            }

    async def upload_from_ui(
        self,
        filename: str,
        data: bytes,
        tax_year: int,
    ) -> dict[str, Any]:
        """Validate, deduplicate, upload append-only to Nextcloud, cache, and index a PDF."""
        if (
            isinstance(tax_year, bool)
            or not isinstance(tax_year, int)
            or not (2000 <= tax_year <= 2099)
        ):
            raise ValueError("tax_year must be an integer between 2000 and 2099")

        raw_base = (
            os.path.basename(filename.replace("\\", "/")).strip()
            if isinstance(filename, str)
            else ""
        )
        sha256 = await asyncio.to_thread(validate_pdf_bytes, data, raw_base)
        raw_bytes = bytes(data) if isinstance(data, bytearray) else data
        safe_filename = _sanitize_upload_filename(raw_base, sha256)

        existing = await asyncio.to_thread(self.db.get_document_by_sha256, sha256)
        if existing is not None and existing.get("status") == "active":
            return {**existing, "duplicate": True}

        inspection = await asyncio.to_thread(inspect_pdf_bytes, raw_bytes, safe_filename)
        if inspection.extraction_status == "error":
            raise PdfValidationError("Invalid or corrupt PDF structure")

        stem = (
            safe_filename[:-4]
            if safe_filename.lower().endswith(".pdf")
            else safe_filename
        )
        relative_subpath = f"{tax_year}/uploads/{safe_filename}"
        candidate_full_path = self._build_remote_full_path(relative_subpath)
        occupying = await asyncio.to_thread(
            self.db.get_document_by_nextcloud_path, candidate_full_path
        )
        if (
            occupying is not None
            and occupying.get("status") == "active"
            and occupying.get("sha256") != sha256
        ):
            relative_subpath = f"{tax_year}/uploads/{stem}_{sha256[:8]}.pdf"

        try:
            remote_entry = await self.nextcloud_client.upload_pdf(
                relative_subpath,
                raw_bytes,
                if_none_match=True,
            )
        except NextcloudConflictError as exc:
            disambiguated_subpath = f"{tax_year}/uploads/{stem}_{sha256[:8]}.pdf"
            if disambiguated_subpath == relative_subpath:
                raise NextcloudConflictError(self._sanitize(str(exc))) from exc
            try:
                remote_entry = await self.nextcloud_client.upload_pdf(
                    disambiguated_subpath,
                    raw_bytes,
                    if_none_match=True,
                )
            except NextcloudError as exc2:
                if isinstance(exc2, NextcloudConflictError):
                    raise NextcloudConflictError(self._sanitize(str(exc2))) from exc2
                raise NextcloudError(self._sanitize(str(exc2))) from exc2
        except NextcloudError as exc:
            raise NextcloudError(self._sanitize(str(exc))) from exc

        cache_filename = await asyncio.to_thread(
            self._resolve_cache_filename, existing, raw_bytes
        )
        doc = await asyncio.to_thread(
            self._upsert_and_save_inspection,
            sha256=sha256,
            nextcloud_path=remote_entry.full_path,
            nextcloud_etag=remote_entry.etag,
            original_filename=remote_entry.filename,
            cache_filename=cache_filename,
            tax_year=tax_year,
            folder_path=remote_entry.folder_path,
            source="ui_upload",
            inspection=inspection,
        )
        if self.parse_service is not None:
            parsed_ok, resolved_yr = await self._auto_parse_document(
                doc["id"], doc.get("tax_year") or tax_year
            )
            if parsed_ok and resolved_yr is not None:
                try:
                    await self.parse_service.reconcile_year(resolved_yr)
                except Exception as exc:
                    logger.warning(
                        "Non-fatal reconciliation failed after upload for tax year %s: %s",
                        resolved_yr,
                        self._sanitize(f"{type(exc).__name__}: {exc}"),
                    )
            doc = await asyncio.to_thread(self.db.get_document, doc["id"]) or doc

        if self.auto_filer is not None and self.auto_file_on_sync:
            try:
                await self.auto_filer.apply_moves([doc["id"]], initiated_by="upload")
                doc = await asyncio.to_thread(self.db.get_document, doc["id"]) or doc
            except Exception as exc:
                logger.warning(
                    "Non-fatal auto-file failed after upload: %s",
                    self._sanitize(f"{type(exc).__name__}: {exc}"),
                )

        return {**doc, "duplicate": False}

    def reextract_document(self, doc_id: str) -> dict[str, Any]:
        """Re-read a cached PDF from disk, re-run extraction, and update Postgres."""
        doc = self.db.get_document(doc_id)
        if doc is None:
            raise LookupError(f"Document not found: {doc_id}")

        raw_bytes = self.pdf_cache.read(doc["cache_filename"])
        inspection = inspect_pdf_bytes(raw_bytes, doc["original_filename"])
        self._save_inspection(doc["id"], inspection)
        updated = self.db.get_document(doc["id"])
        assert updated is not None
        return updated

    async def run_background_loop(
        self,
        interval_seconds: int,
        stop_event: asyncio.Event,
    ) -> None:
        """Periodically run scheduled Nextcloud syncs until stop_event is set."""
        if isinstance(interval_seconds, bool) or interval_seconds <= 0:
            raise ValueError("interval_seconds must be a positive integer")

        while not stop_event.is_set():
            try:
                await self.sync_from_nextcloud(trigger="scheduled")
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(
                    "Background Nextcloud sync error: %s",
                    self._sanitize(f"{type(exc).__name__}: {exc}"),
                )

            try:
                await asyncio.wait_for(stop_event.wait(), timeout=interval_seconds)
            except asyncio.TimeoutError:
                continue
