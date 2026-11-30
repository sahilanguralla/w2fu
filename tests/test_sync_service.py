import asyncio
import base64
import copy
from datetime import datetime, timezone
import hashlib
import io
import os
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import quote
import uuid

import pypdf
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from src.nextcloud_client import (
    NextcloudConflictError,
    NextcloudError,
    RemotePdfEntry,
    infer_tax_year_from_path,
)
from src.pdf_inspector import PdfValidationError, SafePdfCache
from src.sync_service import SyncService


def make_text_pdf_bytes(text: str) -> bytes:
    escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    ops = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1")
    writer = pypdf.PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font)
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
    )
    stream = DecodedStreamObject()
    stream.set_data(ops)
    page[NameObject("/Contents")] = writer._add_object(stream)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def make_blank_pdf_bytes() -> bytes:
    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def make_encrypted_pdf_bytes(password: str = "secret") -> bytes:
    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.encrypt(password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


class FakeDatabase:
    """In-memory mirror of src.db.Database methods used by SyncService."""

    def __init__(self) -> None:
        self.documents: dict[str, dict] = {}
        self.document_pages: dict[str, list[dict]] = {}
        self.sync_runs: list[dict] = []

    def upsert_document(self, doc: dict) -> dict:
        sha256 = str(doc["sha256"])
        nextcloud_path = doc.get("nextcloud_path")

        if nextcloud_path is not None:
            for existing in self.documents.values():
                if existing.get("nextcloud_path") == nextcloud_path and existing["sha256"] != sha256:
                    existing["nextcloud_path"] = None
                    existing["status"] = "archived_missing_in_nextcloud"
                    existing["updated_at"] = datetime.now(timezone.utc)

        existing_by_sha = self.get_document_by_sha256(sha256)
        now = datetime.now(timezone.utc)
        if existing_by_sha is not None:
            row = self.documents[existing_by_sha["id"]]
            if nextcloud_path is not None:
                row["nextcloud_path"] = nextcloud_path
            if doc.get("nextcloud_etag") is not None:
                row["nextcloud_etag"] = doc.get("nextcloud_etag")
            row["original_filename"] = str(doc["original_filename"])
            row["cache_filename"] = str(doc["cache_filename"])
            if doc.get("tax_year") is not None:
                row["tax_year"] = doc.get("tax_year")
            row["folder_path"] = str(doc.get("folder_path") or "")
            row["status"] = str(doc.get("status") or "active")
            if doc.get("last_synced_at") is not None:
                row["last_synced_at"] = doc.get("last_synced_at")
            row["updated_at"] = now
            return copy.deepcopy(row)

        doc_id = str(doc.get("id") or uuid.uuid4())
        row = {
            "id": doc_id,
            "sha256": sha256,
            "nextcloud_path": nextcloud_path,
            "nextcloud_etag": doc.get("nextcloud_etag"),
            "original_filename": str(doc["original_filename"]),
            "cache_filename": str(doc["cache_filename"]),
            "size_bytes": int(doc["size_bytes"]),
            "tax_year": doc.get("tax_year"),
            "folder_path": str(doc.get("folder_path") or ""),
            "source": str(doc["source"]),
            "status": str(doc.get("status") or "active"),
            "extraction_status": str(doc.get("extraction_status") or "pending"),
            "page_count": int(doc.get("page_count") or 0),
            "text_char_count": int(doc.get("text_char_count") or 0),
            "extraction_error": doc.get("extraction_error"),
            "account_id": doc.get("account_id"),
            "last_synced_at": doc.get("last_synced_at"),
            "created_at": now,
            "updated_at": now,
        }
        self.documents[doc_id] = row
        return copy.deepcopy(row)

    def get_document(self, doc_id: str) -> dict | None:
        row = self.documents.get(doc_id)
        return copy.deepcopy(row) if row is not None else None

    def get_document_by_sha256(self, sha256: str) -> dict | None:
        for row in self.documents.values():
            if row["sha256"] == sha256:
                return copy.deepcopy(row)
        return None

    def get_document_by_nextcloud_path(self, nextcloud_path: str) -> dict | None:
        for row in self.documents.values():
            if row.get("nextcloud_path") == nextcloud_path:
                return copy.deepcopy(row)
        return None

    def list_documents(
        self,
        tax_year: int | None = None,
        status: str | None = None,
        include_archived: bool = False,
    ) -> list[dict]:
        results = []
        for row in self.documents.values():
            if tax_year is not None and row.get("tax_year") != tax_year:
                continue
            if status is not None:
                if row.get("status") != status:
                    continue
            elif not include_archived and row.get("status") != "active":
                continue
            results.append(copy.deepcopy(row))
        return results

    def mark_missing_documents(self, present_paths: set[str]) -> int:
        count = 0
        for row in self.documents.values():
            if (
                row.get("status") == "active"
                and row.get("nextcloud_path") is not None
                and row["nextcloud_path"] not in present_paths
            ):
                row["status"] = "archived_missing_in_nextcloud"
                row["updated_at"] = datetime.now(timezone.utc)
                count += 1
        return count

    def save_extraction(
        self,
        doc_id: str,
        pages: list[dict],
        extraction_status: str,
        page_count: int,
        text_char_count: int,
        error_message: str | None = None,
    ) -> None:
        if doc_id not in self.documents:
            raise LookupError(f"Document not found: {doc_id}")
        row = self.documents[doc_id]
        row["extraction_status"] = extraction_status
        row["page_count"] = page_count
        row["text_char_count"] = text_char_count
        row["extraction_error"] = error_message
        row["updated_at"] = datetime.now(timezone.utc)
        self.document_pages[doc_id] = copy.deepcopy(pages)

    def get_document_pages(self, doc_id: str) -> list[dict]:
        return copy.deepcopy(self.document_pages.get(doc_id, []))

    def create_sync_run(self, trigger: str) -> int:
        run_id = len(self.sync_runs) + 1
        self.sync_runs.append(
            {
                "id": run_id,
                "trigger": trigger,
                "status": "running",
                "stats_json": {},
                "error_message": None,
                "started_at": datetime.now(timezone.utc),
                "finished_at": None,
            }
        )
        return run_id

    def finish_sync_run(
        self,
        run_id: int,
        status: str,
        stats: dict,
        error_message: str | None = None,
    ) -> None:
        run = self.sync_runs[run_id - 1]
        run["status"] = status
        run["stats_json"] = copy.deepcopy(stats)
        run["error_message"] = error_message
        run["finished_at"] = datetime.now(timezone.utc)

    def get_latest_sync_run(self) -> dict | None:
        if not self.sync_runs:
            return None
        return copy.deepcopy(self.sync_runs[-1])


class FakeNextcloudClient:
    """In-memory Nextcloud WebDAV stub for SyncService tests."""

    def __init__(self, tax_path: str = "/Taxes", username: str = "ncuser") -> None:
        self.tax_path = tax_path.rstrip("/") or "/"
        self.username = username
        self.entries: dict[str, tuple[RemotePdfEntry, bytes]] = {}
        self.download_calls: list[str] = []
        self.upload_calls: list[str] = []
        self.failing_downloads: dict[str, Exception] = {}
        self._fail_list_exc: Exception | None = None
        self.list_delay_seconds: float = 0.0
        self.active_list_calls: int = 0
        self.max_concurrent_list_calls: int = 0
        self._etag_seq = 0

    def _next_etag(self) -> str:
        self._etag_seq += 1
        return f'"etag-{self._etag_seq}"'

    def _to_relative(self, full_path: str) -> str:
        prefix = "/" if self.tax_path == "/" else f"{self.tax_path}/"
        if not full_path.startswith(prefix):
            raise ValueError(f"Path outside tax_path: {full_path}")
        return full_path[len(prefix) :]

    def add_entry(
        self,
        full_path: str,
        data: bytes,
        *,
        etag: str | None = None,
        tax_year: int | None = None,
    ) -> RemotePdfEntry:
        rel = self._to_relative(full_path)
        parent = rel.rsplit("/", 1)[0] if "/" in rel else ""
        folder_path = f"/{parent}" if parent else "/"
        filename = rel.rsplit("/", 1)[-1]
        resolved_year = tax_year if tax_year is not None else infer_tax_year_from_path(rel)
        entry = RemotePdfEntry(
            relative_path=rel,
            full_path=full_path,
            filename=filename,
            etag=etag if etag is not None else self._next_etag(),
            size_bytes=len(data),
            tax_year=resolved_year,
            folder_path=folder_path,
        )
        self.entries[full_path] = (entry, data)
        return entry

    def move_entry(self, old_full_path: str, new_full_path: str, *, tax_year: int | None = None) -> RemotePdfEntry:
        _, data = self.entries.pop(old_full_path)
        return self.add_entry(new_full_path, data, tax_year=tax_year)

    def remove_entry(self, full_path: str) -> None:
        self.entries.pop(full_path, None)

    def fail_with(self, message: str) -> None:
        self._fail_list_exc = NextcloudError(message)

    def clear_failure(self) -> None:
        self._fail_list_exc = None

    async def list_pdfs(self) -> list[RemotePdfEntry]:
        self.active_list_calls += 1
        self.max_concurrent_list_calls = max(self.max_concurrent_list_calls, self.active_list_calls)
        try:
            if self.list_delay_seconds > 0:
                await asyncio.sleep(self.list_delay_seconds)
            if self._fail_list_exc is not None:
                raise self._fail_list_exc
            return [copy.deepcopy(entry) for entry, _ in self.entries.values()]
        finally:
            self.active_list_calls -= 1

    async def download_pdf(self, full_path: str) -> bytes:
        self.download_calls.append(full_path)
        if full_path in self.failing_downloads:
            raise self.failing_downloads[full_path]
        if full_path not in self.entries:
            raise NextcloudError(f"Not found: {full_path}")
        return self.entries[full_path][1]

    async def upload_pdf(
        self,
        relative_subpath: str,
        data: bytes,
        *,
        if_none_match: bool = False,
    ) -> RemotePdfEntry:
        self.upload_calls.append(relative_subpath)
        full_path = (
            f"/{relative_subpath}"
            if self.tax_path == "/"
            else f"{self.tax_path}/{relative_subpath}"
        )
        if if_none_match and full_path in self.entries:
            raise NextcloudConflictError(
                f"Nextcloud PUT failed with HTTP 412 for {relative_subpath}"
            )
        return self.add_entry(full_path, data)


class SyncServiceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.cache = SafePdfCache(self._tmpdir.name)
        self.db = FakeDatabase()
        self.nc = FakeNextcloudClient()
        self.secret = "super-secret-nc-pw!@#"
        self.svc = SyncService(
            self.db,
            self.nc,
            self.cache,
            nextcloud_app_password_for_redaction=self.secret,
        )

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    async def test_sync_deduplicates_ui_upload_and_handles_move_and_delete(self) -> None:
        pdf_bytes = make_text_pdf_bytes("Paystub Gross 5000.00")

        # 1. Upload via UI -> writes to 2026/uploads/pay.pdf and indexes doc
        doc = await self.svc.upload_from_ui("pay.pdf", pdf_bytes, tax_year=2026)
        self.assertFalse(doc["duplicate"])
        self.assertEqual(doc["nextcloud_path"], "/Taxes/2026/uploads/pay.pdf")
        self.assertEqual(doc["source"], "ui_upload")
        self.assertEqual(doc["tax_year"], 2026)
        self.assertEqual(doc["extraction_status"], "extracted")

        # 2. Nextcloud sync sees that exact file -> no duplicate row created
        stats1 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(stats1["status"], "success")
        self.assertEqual(stats1["added"], 0)
        self.assertEqual(len(self.db.list_documents(include_archived=True)), 1)

        # 3. File moved in Nextcloud to /Taxes/2025/pay.pdf -> updates path & tax_year, still 1 row
        self.nc.move_entry("/Taxes/2026/uploads/pay.pdf", "/Taxes/2025/pay.pdf", tax_year=2025)
        stats2 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(stats2["status"], "success")
        self.assertEqual(stats2["added"], 0)
        self.assertEqual(len(self.db.list_documents(include_archived=True)), 1)
        updated_doc = self.db.get_document(doc["id"])
        assert updated_doc is not None
        self.assertEqual(updated_doc["tax_year"], 2025)
        self.assertEqual(updated_doc["nextcloud_path"], "/Taxes/2025/pay.pdf")
        self.assertEqual(updated_doc["status"], "active")

        # 4. File deleted in Nextcloud -> marked archived_missing_in_nextcloud
        self.nc.remove_entry("/Taxes/2025/pay.pdf")
        stats3 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(stats3["status"], "success")
        self.assertEqual(stats3["archived"], 1)
        archived_doc = self.db.get_document(doc["id"])
        assert archived_doc is not None
        self.assertEqual(archived_doc["status"], "archived_missing_in_nextcloud")

    async def test_failed_sync_preserves_existing_documents_and_sanitizes_errors(self) -> None:
        pdf_bytes = make_text_pdf_bytes("Existing W2")
        self.nc.add_entry("/Taxes/2025/w2.pdf", pdf_bytes)
        initial = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(initial["added"], 1)
        self.assertEqual(len(self.db.list_documents(include_archived=False)), 1)

        encoded = quote(self.secret, safe="")
        basic = base64.b64encode(f"ncuser:{self.secret}".encode("utf-8")).decode("ascii")
        self.nc.fail_with(
            f"Auth failed for {self.secret} url={encoded} header=Basic {basic}"
        )

        res = await self.svc.sync_from_nextcloud("scheduled")
        self.assertEqual(res["status"], "error")
        self.assertNotIn(self.secret, res["error"])
        self.assertNotIn(encoded, res["error"])
        self.assertNotIn(basic, res["error"])
        self.assertIn("[REDACTED]", res["error"])
        self.assertEqual(len(self.db.list_documents(include_archived=False)), 1)

        latest_run = self.db.get_latest_sync_run()
        assert latest_run is not None
        self.assertEqual(latest_run["status"], "error")
        self.assertNotIn(self.secret, latest_run["error_message"])
        self.assertNotIn(encoded, latest_run["error_message"])
        self.assertNotIn(basic, latest_run["error_message"])

    async def test_sync_skips_unchanged_etag_without_downloading(self) -> None:
        pdf_bytes = make_text_pdf_bytes("1099-DIV Dividends 123.45")
        self.nc.add_entry("/Taxes/2025/div.pdf", pdf_bytes, etag='"v1"')

        res1 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(res1["added"], 1)
        self.assertEqual(len(self.nc.download_calls), 1)

        self.nc.download_calls.clear()
        res2 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(res2["unchanged"], 1)
        self.assertEqual(res2["added"], 0)
        self.assertEqual(len(self.nc.download_calls), 0)

    async def test_sync_isolates_bad_and_corrupt_pdfs_without_aborting(self) -> None:
        good_pdf = make_text_pdf_bytes("Valid 1099-INT")
        corrupt_pdf = b"%PDF-1.4\nthis-is-corrupted-body"
        spoofed_pdf = b"<html>Not a PDF</html>"

        self.nc.add_entry("/Taxes/2025/good.pdf", good_pdf)
        self.nc.add_entry("/Taxes/2025/corrupt.pdf", corrupt_pdf)
        self.nc.add_entry("/Taxes/2025/spoofed.pdf", spoofed_pdf)
        self.nc.add_entry("/Taxes/2025/failing_dl.pdf", good_pdf)
        self.nc.failing_downloads["/Taxes/2025/failing_dl.pdf"] = NextcloudError(
            f"Download failed with {self.secret}"
        )

        res = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["discovered"], 4)
        self.assertEqual(res["added"], 2)  # good.pdf + corrupt.pdf (saved with error status)
        self.assertEqual(res["errors"], 3)  # corrupt.pdf + spoofed.pdf + failing_dl.pdf
        self.assertEqual(res["archived"], 0)

        good_doc = self.db.get_document_by_nextcloud_path("/Taxes/2025/good.pdf")
        assert good_doc is not None
        self.assertEqual(good_doc["extraction_status"], "extracted")

        corrupt_doc = self.db.get_document_by_nextcloud_path("/Taxes/2025/corrupt.pdf")
        assert corrupt_doc is not None
        self.assertEqual(corrupt_doc["extraction_status"], "error")
        self.assertTrue(corrupt_doc["extraction_error"])

    async def test_sync_lock_prevents_concurrent_overlap(self) -> None:
        self.nc.add_entry("/Taxes/2025/w2.pdf", make_text_pdf_bytes("W2"))
        self.nc.list_delay_seconds = 0.05

        r1, r2 = await asyncio.gather(
            self.svc.sync_from_nextcloud("manual"),
            self.svc.sync_from_nextcloud("scheduled"),
        )
        self.assertEqual(self.nc.max_concurrent_list_calls, 1)
        statuses = {r1["status"], r2["status"]}
        self.assertEqual(statuses, {"success"})
        self.assertEqual(r1["added"] + r2["added"], 1)
        self.assertEqual(r1["unchanged"] + r2["unchanged"], 1)

    async def test_upload_from_ui_validates_sanitizes_and_deduplicates(self) -> None:
        pdf_bytes = make_text_pdf_bytes("Brokerage Statement")

        with self.assertRaises(ValueError):
            await self.svc.upload_from_ui("test.pdf", pdf_bytes, tax_year=1999)
        with self.assertRaises(ValueError):
            await self.svc.upload_from_ui("test.pdf", pdf_bytes, tax_year=True)  # type: ignore[arg-type]
        with self.assertRaises(PdfValidationError):
            await self.svc.upload_from_ui("bad.exe", pdf_bytes, tax_year=2025)
        with self.assertRaises(PdfValidationError):
            await self.svc.upload_from_ui("fake.pdf", b"not-a-pdf", tax_year=2025)

        first = await self.svc.upload_from_ui(
            "../../secret/My W2 (2025)!.pdf",
            pdf_bytes,
            tax_year=2025,
        )
        self.assertFalse(first["duplicate"])
        self.assertEqual(first["original_filename"], "My_W2_2025.pdf")
        self.assertEqual(first["nextcloud_path"], "/Taxes/2025/uploads/My_W2_2025.pdf")
        self.assertEqual(len(self.nc.upload_calls), 1)

        second = await self.svc.upload_from_ui("different_name.pdf", pdf_bytes, tax_year=2025)
        self.assertTrue(second["duplicate"])
        self.assertEqual(second["id"], first["id"])
        self.assertEqual(len(self.nc.upload_calls), 1)

    async def test_reextract_document_reads_cache_and_updates_db(self) -> None:
        pdf_bytes = make_text_pdf_bytes("Reextract Me 2025")
        doc = await self.svc.upload_from_ui("reextract.pdf", pdf_bytes, tax_year=2025)

        # Simulate prior error state in DB while cached PDF remains intact
        self.db.save_extraction(doc["id"], [], "error", 0, 0, error_message="old error")

        refreshed = self.svc.reextract_document(doc["id"])
        self.assertEqual(refreshed["extraction_status"], "extracted")
        self.assertEqual(refreshed["page_count"], 1)
        self.assertGreater(refreshed["text_char_count"], 0)
        self.assertIsNone(refreshed["extraction_error"])
        pages = self.db.get_document_pages(doc["id"])
        self.assertEqual(len(pages), 1)
        self.assertIn("Reextract Me", pages[0]["raw_text"])

        with self.assertRaises(LookupError):
            self.svc.reextract_document(str(uuid.uuid4()))

    async def test_run_background_loop_handles_errors_and_stops_cleanly(self) -> None:
        self.nc.fail_with(f"Temporary outage {self.secret}")
        stop_event = asyncio.Event()

        task = asyncio.create_task(self.svc.run_background_loop(60, stop_event))
        await asyncio.sleep(0.05)
        stop_event.set()
        await asyncio.wait_for(task, timeout=1.0)

        latest = self.db.get_latest_sync_run()
        assert latest is not None
        self.assertEqual(latest["trigger"], "scheduled")
        self.assertEqual(latest["status"], "error")
        self.assertNotIn(self.secret, latest["error_message"])

    async def test_move_reuses_cache_without_reextracting_and_reappearing_doc_reactivates(
        self,
    ) -> None:
        pdf_bytes = make_text_pdf_bytes("Reuse Cache PDF")
        self.nc.add_entry("/Taxes/2025/orig.pdf", pdf_bytes, etag='"etag-1"')
        res1 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(res1["added"], 1)
        doc1 = self.db.get_document_by_nextcloud_path("/Taxes/2025/orig.pdf")
        assert doc1 is not None
        cached_files_before = set(os.listdir(self._tmpdir.name))

        # Move file: should reuse existing cache file and skip inspect_pdf_bytes
        self.nc.move_entry("/Taxes/2025/orig.pdf", "/Taxes/2026/moved.pdf")
        with patch("src.sync_service.inspect_pdf_bytes") as mock_inspect:
            res2 = await self.svc.sync_from_nextcloud("manual")
        mock_inspect.assert_not_called()
        self.assertEqual(res2["deduplicated"], 1)
        self.assertEqual(set(os.listdir(self._tmpdir.name)), cached_files_before)
        doc2 = self.db.get_document(doc1["id"])
        assert doc2 is not None
        self.assertEqual(doc2["cache_filename"], doc1["cache_filename"])
        self.assertEqual(doc2["tax_year"], 2026)

        # Delete then re-add with same path & etag -> must reactivate
        self.nc.remove_entry("/Taxes/2026/moved.pdf")
        await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(
            self.db.get_document(doc1["id"])["status"],  # type: ignore[index]
            "archived_missing_in_nextcloud",
        )
        self.nc.add_entry("/Taxes/2026/moved.pdf", pdf_bytes, etag='"etag-reappear"')
        res3 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(res3["status"], "success")
        doc3 = self.db.get_document(doc1["id"])
        assert doc3 is not None
        self.assertEqual(doc3["status"], "active")

    async def test_same_path_content_change_replaces_active_document(self) -> None:
        pdf_v1 = make_text_pdf_bytes("Statement Version 1")
        pdf_v2 = make_text_pdf_bytes("Statement Version 2")
        self.nc.add_entry("/Taxes/2025/stmt.pdf", pdf_v1, etag='"v1"')
        await self.svc.sync_from_nextcloud("manual")
        doc_v1 = self.db.get_document_by_nextcloud_path("/Taxes/2025/stmt.pdf")
        assert doc_v1 is not None

        self.nc.add_entry("/Taxes/2025/stmt.pdf", pdf_v2, etag='"v2"')
        res2 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(res2["updated"], 1)
        self.assertEqual(res2["added"], 0)
        doc_v2 = self.db.get_document_by_nextcloud_path("/Taxes/2025/stmt.pdf")
        assert doc_v2 is not None
        self.assertNotEqual(doc_v2["id"], doc_v1["id"])
        self.assertEqual(doc_v2["status"], "active")
        old_doc = self.db.get_document(doc_v1["id"])
        assert old_doc is not None
        self.assertEqual(old_doc["status"], "archived_missing_in_nextcloud")

    async def test_upload_collision_disambiguates_and_never_overwrites(self) -> None:
        pdf_1 = make_text_pdf_bytes("Upload One")
        pdf_2 = make_text_pdf_bytes("Upload Two")
        pdf_3 = make_text_pdf_bytes("Upload Three")

        # 1. Initial upload occupies 2026/uploads/stmt.pdf
        doc1 = await self.svc.upload_from_ui("stmt.pdf", pdf_1, tax_year=2026)
        self.assertEqual(doc1["nextcloud_path"], "/Taxes/2026/uploads/stmt.pdf")

        # 2. DB-known collision with different content disambiguates BEFORE PUT
        sha2 = hashlib.sha256(pdf_2).hexdigest()
        doc2 = await self.svc.upload_from_ui("stmt.pdf", pdf_2, tax_year=2026)
        expected_name2 = f"stmt_{sha2[:8]}.pdf"
        self.assertEqual(doc2["original_filename"], expected_name2)
        self.assertEqual(doc2["nextcloud_path"], f"/Taxes/2026/uploads/{expected_name2}")
        self.assertEqual(self.nc.entries["/Taxes/2026/uploads/stmt.pdf"][1], pdf_1)
        self.assertEqual(self.nc.entries[f"/Taxes/2026/uploads/{expected_name2}"][1], pdf_2)

        # 3. Unsynced Nextcloud file (not in DB) returns 412 -> caught and disambiguated
        remote_only = make_text_pdf_bytes("Remote Unsynced")
        self.nc.add_entry("/Taxes/2026/uploads/remote.pdf", remote_only)
        sha3 = hashlib.sha256(pdf_3).hexdigest()
        doc3 = await self.svc.upload_from_ui("remote.pdf", pdf_3, tax_year=2026)
        expected_name3 = f"remote_{sha3[:8]}.pdf"
        self.assertEqual(doc3["original_filename"], expected_name3)
        self.assertEqual(doc3["nextcloud_path"], f"/Taxes/2026/uploads/{expected_name3}")
        self.assertEqual(self.nc.entries["/Taxes/2026/uploads/remote.pdf"][1], remote_only)
        self.assertEqual(self.nc.entries[f"/Taxes/2026/uploads/{expected_name3}"][1], pdf_3)

    async def test_upload_rejects_corrupt_pdf_before_nextcloud_put_but_allows_scanned_and_encrypted(
        self,
    ) -> None:
        corrupt = b"%PDF-1.4\ncorrupt-xref-payload"
        with self.assertRaisesRegex(PdfValidationError, "Invalid or corrupt PDF"):
            await self.svc.upload_from_ui("corrupt.pdf", corrupt, tax_year=2026)
        self.assertEqual(self.nc.upload_calls, [])
        self.assertEqual(self.db.list_documents(include_archived=True), [])

        scanned = await self.svc.upload_from_ui("scan.pdf", make_blank_pdf_bytes(), tax_year=2026)
        self.assertEqual(scanned["extraction_status"], "scanned_no_text")

        encrypted = await self.svc.upload_from_ui(
            "locked.pdf", make_encrypted_pdf_bytes("secret"), tax_year=2026
        )
        self.assertEqual(encrypted["extraction_status"], "encrypted_pdf")

    async def test_upsert_receives_pending_before_save_extraction_and_evicted_cache_updates(
        self,
    ) -> None:
        seen_upsert_statuses: list[str] = []
        orig_upsert = self.db.upsert_document

        def spy_upsert(doc: dict) -> dict:
            seen_upsert_statuses.append(str(doc.get("extraction_status")))
            return orig_upsert(doc)

        pdf_bytes = make_text_pdf_bytes("Atomic Extraction Test")
        self.nc.add_entry("/Taxes/2026/atomic.pdf", pdf_bytes, etag='"etag-a1"')
        with patch.object(self.db, "upsert_document", side_effect=spy_upsert):
            res = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(res["added"], 1)
        self.assertEqual(seen_upsert_statuses, ["pending"])

        doc = self.db.get_document_by_nextcloud_path("/Taxes/2026/atomic.pdf")
        assert doc is not None
        self.assertEqual(doc["extraction_status"], "extracted")
        old_cache = doc["cache_filename"]

        # Simulate evicted cache file + move/etag change -> re-stores new cache & updates DB
        os.unlink(self.cache.resolve_path(old_cache))
        self.nc.move_entry("/Taxes/2026/atomic.pdf", "/Taxes/2026/atomic_moved.pdf")
        res2 = await self.svc.sync_from_nextcloud("manual")
        self.assertEqual(res2["updated"], 1)
        refreshed = self.db.get_document(doc["id"])
        assert refreshed is not None
        self.assertNotEqual(refreshed["cache_filename"], old_cache)
        self.assertEqual(self.cache.read(refreshed["cache_filename"]), pdf_bytes)

    def test_sanitize_redacts_base64_password_spanning_400_chars(self) -> None:
        b64_pw = base64.b64encode(self.secret.encode("utf-8")).decode("ascii")
        prefix = "z" * (400 - 12)
        sanitized = self.svc._sanitize(f"{prefix}{b64_pw} end")
        self.assertNotIn(b64_pw[:6], sanitized)
        self.assertIn("[REDACTED]", sanitized)
        self.assertEqual(sanitized, f"{prefix}[REDACTED] end"[:400])


if __name__ == "__main__":
    unittest.main()
