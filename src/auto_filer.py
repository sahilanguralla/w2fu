from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

from src.config import normalize_nextcloud_path
from src.nextcloud_client import NextcloudConflictError, RemotePdfEntry, infer_tax_year_from_path
from src.state_registry import DEFAULT_HOUSEHOLD_SETTINGS, get_owner_display_map

logger = logging.getLogger(__name__)

OWNER_FOLDERS: dict[str, str] = get_owner_display_map(DEFAULT_HOUSEHOLD_SETTINGS)

CATEGORY_FOLDERS: dict[str, str] = {
    "payslip": "Payslips",
    "rsu_statement": "RSU - Shareworks",
    "bank_statement": "Bank",
    "brokerage_statement": "Brokerage",
    "retirement_401k": "Brokerage",
    "retirement_ira": "Brokerage",
    "roth": "Brokerage",
    "plan_529": "Brokerage",
    "credit_card": "Credit Cards",
    "form_1099_int": "1099s",
    "form_1099_div": "1099s",
    "form_1099_b": "1099s",
    "form_1099_consolidated": "1099s",
    "w2": "W-2",
    "tax_return": "Tax Returns",
}

_LOW_CONFIDENCE_THRESHOLD = 0.65
_COLLISION_SUFFIX_RE = re.compile(r"^(.*)\s+\((\d+)\)$")


def _sanitize_filename(raw_name: str | None, fallback: str = "document.pdf") -> str:
    raw = (raw_name or "").replace("\\", "/").split("/")[-1].replace("\x00", "").strip()
    raw = raw.replace("..", "")
    if not raw or raw in (".", ".."):
        raw = fallback
    if not raw.lower().endswith(".pdf"):
        raw = f"{raw}.pdf"
    return raw


def _valid_tax_year(val: Any) -> int | None:
    if isinstance(val, int) and not isinstance(val, bool) and 2000 <= val <= 2099:
        return val
    return None


class AutoFiler:
    """Deterministic Nextcloud auto-filer with dry-run preview, collision safety, and undo."""

    def __init__(self, db: Any, nextcloud_client: Any) -> None:
        self.db = db
        self.nextcloud_client = nextcloud_client

    def _tax_path(self) -> str:
        raw = getattr(self.nextcloud_client, "tax_path", "/")
        if not isinstance(raw, str) or not raw.strip():
            return "/"
        return normalize_nextcloud_path(raw)

    def _to_full_path(self, relative_subpath: str) -> str:
        tax_path = self._tax_path()
        return f"/{relative_subpath}" if tax_path == "/" else f"{tax_path}/{relative_subpath}"

    def _to_relative_subpath(self, full_path: str) -> str:
        norm_full = normalize_nextcloud_path(full_path)
        tax_path = self._tax_path()
        prefix = "/" if tax_path == "/" else f"{tax_path}/"
        if not norm_full.startswith(prefix) or len(norm_full) <= len(prefix):
            raise ValueError(f"Path escapes configured tax_path: {full_path!r}")
        return norm_full[len(prefix) :]

    def _pick_non_colliding_subpath(
        self,
        base_rel: str,
        current_path: str | None,
        existing_paths: set[str],
    ) -> tuple[str, bool]:
        base_full = self._to_full_path(base_rel)
        if current_path == base_full:
            return base_rel, True
        if base_full not in existing_paths:
            return base_rel, False

        stem = base_rel[:-4] if base_rel.lower().endswith(".pdf") else base_rel
        for idx in range(2, 1000):
            candidate_rel = f"{stem} ({idx}).pdf"
            candidate_full = self._to_full_path(candidate_rel)
            if current_path == candidate_full:
                return candidate_rel, True
            if candidate_full not in existing_paths:
                return candidate_rel, False
        raise RuntimeError(f"Too many filename collisions for {base_rel}")

    def _owner_folders(self) -> dict[str, str]:
        getter = getattr(self.db, "get_household_settings", None)
        if callable(getter):
            try:
                settings = getter()
                if isinstance(settings, dict):
                    return get_owner_display_map(settings)
            except Exception:
                pass
        return dict(OWNER_FOLDERS)

    def build_target_relative_subpath(
        self,
        doc: dict[str, Any],
        *,
        existing_paths: set[str] | None = None,
        owner_folders: dict[str, str] | None = None,
    ) -> tuple[str, str, str]:
        """Compute (relative_subpath, action_type, reason) for a document without side effects."""
        occupied = set(existing_paths) if existing_paths is not None else set()
        raw_current = doc.get("nextcloud_path")
        current_path = (
            normalize_nextcloud_path(raw_current)
            if isinstance(raw_current, str) and raw_current.strip()
            else None
        )

        orig_name = _sanitize_filename(doc.get("original_filename"))
        tax_year = _valid_tax_year(doc.get("tax_year"))
        doc_owner = doc.get("doc_owner")
        doc_category = doc.get("doc_category")
        parse_status = doc.get("parse_status") or "pending"
        extraction_status = doc.get("extraction_status") or "extracted"
        meta = doc.get("parse_metadata_json") or {}
        raw_confidence = meta.get("confidence")

        review_reasons: list[str] = []
        if extraction_status in ("scanned_no_text", "encrypted_pdf", "error"):
            review_reasons.append(f"extraction_status={extraction_status}")
        if parse_status in ("unmatched", "unreadable_scan", "error", "pending"):
            review_reasons.append(f"parse_status={parse_status}")
        if raw_confidence is not None:
            try:
                if float(raw_confidence) < _LOW_CONFIDENCE_THRESHOLD:
                    review_reasons.append(f"low confidence ({float(raw_confidence):.2f})")
            except (TypeError, ValueError):
                review_reasons.append("invalid confidence")
        elif parse_status == "needs_confirmation" and doc_category != "tax_return":
            review_reasons.append("needs_confirmation without high confidence")

        resolved_owners = owner_folders or self._owner_folders()
        if doc_owner not in resolved_owners:
            review_reasons.append("missing or unknown owner")
        if doc_category not in CATEGORY_FOLDERS:
            review_reasons.append("unmapped document category")
        if tax_year is None:
            review_reasons.append("missing tax_year")

        if review_reasons:
            year_seg = str(tax_year) if tax_year is not None else "Unassigned"
            base_rel = f"{year_seg}/Needs Review/{orig_name}"
            chosen_rel, is_noop = self._pick_non_colliding_subpath(
                base_rel, current_path, occupied
            )
            if is_noop:
                return chosen_rel, "noop", "Already in Needs Review at canonical path"
            return (
                chosen_rel,
                "needs_review",
                f"Needs review ({', '.join(review_reasons)})",
            )

        owner_folder = resolved_owners[str(doc_owner)]
        category_folder = CATEGORY_FOLDERS[str(doc_category)]
        suggested = meta.get("suggested_filename")
        target_name = _sanitize_filename(suggested, fallback=orig_name) if suggested else orig_name
        base_rel = f"{tax_year}/{owner_folder}/{category_folder}/{target_name}"
        chosen_rel, is_noop = self._pick_non_colliding_subpath(
            base_rel, current_path, occupied
        )
        if is_noop:
            return chosen_rel, "noop", "Already at canonical target path"
        return (
            chosen_rel,
            "move",
            f"Auto-file {doc_category} ({owner_folder}, {tax_year})",
        )

    async def preview_moves(
        self,
        doc_ids: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        """Generate a dry-run move plan without issuing any WebDAV MOVE calls."""
        all_active = await asyncio.to_thread(
            self.db.list_documents,
            include_archived=False,
        )
        docs_by_id = {str(d["id"]): d for d in all_active}

        if doc_ids is None:
            selected_docs = [d for d in all_active if d.get("nextcloud_path")]
        else:
            selected_docs = []
            seen: set[str] = set()
            for did in doc_ids:
                key = str(did)
                if key in seen:
                    continue
                seen.add(key)
                doc = docs_by_id.get(key)
                if doc is not None and doc.get("nextcloud_path"):
                    selected_docs.append(doc)

        occupied_paths: set[str] = {
            normalize_nextcloud_path(d["nextcloud_path"])
            for d in all_active
            if d.get("nextcloud_path")
        }

        owner_folders = await asyncio.to_thread(self._owner_folders)
        plan: list[dict[str, Any]] = []
        for doc in selected_docs:
            current_path = normalize_nextcloud_path(doc["nextcloud_path"])
            target_rel, action, reason = self.build_target_relative_subpath(
                doc,
                existing_paths=occupied_paths,
                owner_folders=owner_folders,
            )
            target_full = self._to_full_path(target_rel)
            if action in ("move", "needs_review"):
                occupied_paths.add(target_full)

            plan.append(
                {
                    "document_id": str(doc["id"]),
                    "original_filename": doc.get("original_filename"),
                    "current_path": current_path,
                    "target_path": target_full,
                    "target_relative_path": target_rel,
                    "tax_year": doc.get("tax_year"),
                    "doc_owner": doc.get("doc_owner"),
                    "doc_category": doc.get("doc_category"),
                    "action": action,
                    "reason": reason,
                }
            )
        return plan

    async def _move_with_conflict_retry(
        self,
        source_full_path: str,
        target_relative_subpath: str,
    ) -> RemotePdfEntry:
        try:
            return await self.nextcloud_client.move_pdf(
                source_full_path,
                target_relative_subpath,
            )
        except NextcloudConflictError as last_exc:
            stem = (
                target_relative_subpath[:-4]
                if target_relative_subpath.lower().endswith(".pdf")
                else target_relative_subpath
            )
            match = _COLLISION_SUFFIX_RE.match(stem)
            if match:
                base_stem = match.group(1)
                start_idx = max(2, int(match.group(2)) + 1)
            else:
                base_stem = stem
                start_idx = 2

            for idx in range(start_idx, 11):
                candidate_rel = f"{base_stem} ({idx}).pdf"
                try:
                    return await self.nextcloud_client.move_pdf(
                        source_full_path,
                        candidate_rel,
                    )
                except NextcloudConflictError as exc:
                    last_exc = exc
            raise last_exc

    async def apply_moves(
        self,
        doc_ids: list[str] | None = None,
        *,
        initiated_by: str = "system",
    ) -> dict[str, Any]:
        """Execute planned WebDAV MOVE operations, update documents, and record move logs."""
        plan = await self.preview_moves(doc_ids)
        moved: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []
        skipped_count = 0

        for item in plan:
            if item["action"] == "noop":
                skipped_count += 1
                continue

            doc_id = item["document_id"]
            current_path = item["current_path"]
            target_rel = item["target_relative_path"]
            try:
                remote_entry = await self._move_with_conflict_retry(
                    current_path,
                    target_rel,
                )
                resolved_year = (
                    item["tax_year"]
                    if _valid_tax_year(item["tax_year"]) is not None
                    else remote_entry.tax_year
                )
                updated_doc = await asyncio.to_thread(
                    self.db.update_document_path_after_move,
                    doc_id,
                    nextcloud_path=remote_entry.full_path,
                    folder_path=remote_entry.folder_path,
                    original_filename=remote_entry.filename,
                    tax_year=resolved_year,
                    nextcloud_etag=remote_entry.etag or None,
                )
                log_entry = await asyncio.to_thread(
                    self.db.record_move_log,
                    document_id=doc_id,
                    from_path=current_path,
                    to_path=remote_entry.full_path,
                    reason=item["reason"],
                    initiated_by=initiated_by,
                )
                moved.append(
                    {
                        "document_id": doc_id,
                        "action": item["action"],
                        "from_path": current_path,
                        "to_path": remote_entry.full_path,
                        "move_log_id": log_entry["id"],
                        "document": updated_doc,
                    }
                )
            except Exception as exc:
                logger.warning(
                    "AutoFiler move failed for %s (%s -> %s): %s",
                    doc_id,
                    current_path,
                    target_rel,
                    type(exc).__name__,
                )
                errors.append(
                    {
                        "document_id": doc_id,
                        "from_path": current_path,
                        "target_relative_path": target_rel,
                        "error": f"{type(exc).__name__}: {exc}",
                    }
                )

        return {
            "moved_count": len(moved),
            "needs_review_count": sum(1 for m in moved if m["action"] == "needs_review"),
            "skipped_count": skipped_count,
            "error_count": len(errors),
            "moved": moved,
            "errors": errors,
        }

    async def undo_move(
        self,
        move_id: int,
        *,
        initiated_by: str = "system",
    ) -> dict[str, Any]:
        """Reverse a previously logged move back to its original Nextcloud path."""
        move_log = await asyncio.to_thread(self.db.get_move_log, move_id)
        if move_log is None:
            raise LookupError(f"Move log entry not found: {move_id}")
        if move_log.get("status") != "moved":
            raise ValueError(
                f"Move {move_id} cannot be undone because status is {move_log.get('status')!r}"
            )

        doc_id = str(move_log["document_id"])
        doc = await asyncio.to_thread(self.db.get_document, doc_id)
        if doc is None:
            raise LookupError(f"Document not found for move {move_id}: {doc_id}")

        current_path = doc.get("nextcloud_path") or move_log["to_path"]
        from_rel = self._to_relative_subpath(move_log["from_path"])
        remote_entry = await self._move_with_conflict_retry(current_path, from_rel)

        restored_year = infer_tax_year_from_path(remote_entry.relative_path)
        updated_doc = await asyncio.to_thread(
            self.db.update_document_path_after_move,
            doc_id,
            nextcloud_path=remote_entry.full_path,
            folder_path=remote_entry.folder_path,
            original_filename=remote_entry.filename,
            tax_year=restored_year,
            nextcloud_etag=remote_entry.etag or None,
        )
        updated_log = await asyncio.to_thread(self.db.mark_move_undone, move_id)
        return {
            "move_log": updated_log,
            "document": updated_doc,
            "restored_path": remote_entry.full_path,
            "initiated_by": initiated_by,
        }
