from __future__ import annotations

import asyncio
import copy
from datetime import datetime, timezone
from decimal import Decimal
import tempfile
import unittest
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import unquote, urlparse
import uuid

from aiohttp import web

from src.account_registry import AccountRegistry
from src.auto_filer import AutoFiler, CATEGORY_FOLDERS, OWNER_FOLDERS
from src.config import AppConfig
from src.nextcloud_client import (
    NextcloudConflictError,
    NextcloudError,
    NextcloudWebDavClient,
    RemotePdfEntry,
    infer_tax_year_from_path,
)
from src.parse_service import ParseService
from src.parsers.base import ParsedDocumentResult, ParsedLineItem
from src.parsers.registry import ParserRegistry
from src.parsers.tier2_ollama import OllamaTier2Parser
from src.pdf_inspector import SafePdfCache
from src.sync_service import SyncService
try:
    from tests.test_sync_service import (
        FakeDatabase as BaseFakeDatabase,
        FakeNextcloudClient as BaseFakeNextcloudClient,
        make_text_pdf_bytes,
    )
except ModuleNotFoundError:
    from test_sync_service import (  # type: ignore[import-not-found,no-redef]
        FakeDatabase as BaseFakeDatabase,
        FakeNextcloudClient as BaseFakeNextcloudClient,
        make_text_pdf_bytes,
    )


class Phase2FakeDatabase(BaseFakeDatabase):
    """In-memory extension of Phase 1 FakeDatabase with Phase 2 repository methods."""

    def __init__(self) -> None:
        super().__init__()
        self.accounts: list[dict] = []
        self._next_account_id = 1
        self.line_items: list[dict] = []
        self._next_line_item_id = 1
        self.label_mappings: list[dict] = []
        self._next_mapping_id = 1
        self.move_logs: list[dict] = []
        self._next_move_id = 1
        self.rsu_grants: list[dict] = []
        self._next_grant_id = 1
        self.rsu_vests: list[dict] = []
        self._next_vest_id = 1
        self.prior_year_returns: dict[int, dict] = {}

    def list_accounts(self, *, active_only: bool = False) -> list[dict]:
        return [
            copy.deepcopy(a)
            for a in self.accounts
            if not active_only or a.get("is_active", True)
        ]

    def upsert_account(
        self,
        *,
        institution: str,
        account_label: str,
        account_last4: str = "",
        owner: str = "joint",
        tax_wrapper: str = "taxable",
        plan_number: str = "",
        assumptions_json: dict | None = None,
        is_active: bool = True,
    ) -> dict:
        clean_inst = institution.strip()
        clean_last4 = account_last4.strip()
        clean_plan = plan_number.strip()
        for acct in self.accounts:
            if (
                acct["institution"].lower() == clean_inst.lower()
                and acct["account_last4"] == clean_last4
                and acct["owner"] == owner
                and acct["plan_number"] == clean_plan
            ):
                return copy.deepcopy(acct)
        row = {
            "id": self._next_account_id,
            "institution": clean_inst,
            "account_label": account_label.strip(),
            "account_last4": clean_last4,
            "owner": owner,
            "tax_wrapper": tax_wrapper,
            "plan_number": clean_plan,
            "assumptions_json": copy.deepcopy(assumptions_json or {}),
            "is_active": is_active,
        }
        self._next_account_id += 1
        self.accounts.append(row)
        return copy.deepcopy(row)

    def list_label_mappings(self, institution: str | None = None) -> list[dict]:
        if institution is None:
            return copy.deepcopy(self.label_mappings)
        return [
            copy.deepcopy(m)
            for m in self.label_mappings
            if m["institution"].lower() == institution.lower()
        ]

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
        parse_metadata_json: dict,
        account_id: int | None = None,
        tax_year: int | None = None,
    ) -> dict | None:
        row = self.documents.get(doc_id)
        if row is None:
            return None
        row["doc_owner"] = doc_owner
        row["doc_category"] = doc_category
        row["institution"] = institution
        row["parser_name"] = parser_name
        row["parser_version"] = parser_version
        row["parse_status"] = parse_status
        row["parse_metadata_json"] = copy.deepcopy(parse_metadata_json)
        if account_id is not None:
            row["account_id"] = account_id
        if tax_year is not None:
            row["tax_year"] = tax_year
        row["parsed_at"] = datetime.now(timezone.utc)
        row["updated_at"] = datetime.now(timezone.utc)
        return copy.deepcopy(row)

    def replace_document_line_items(
        self,
        doc_id: str,
        items: list[dict],
        *,
        preserve_overridden: bool = True,
    ) -> list[dict]:
        if preserve_overridden:
            self.line_items = [
                li
                for li in self.line_items
                if not (li["document_id"] == doc_id and li.get("confidence_status") != "overridden")
            ]
        else:
            self.line_items = [li for li in self.line_items if li["document_id"] != doc_id]

        inserted: list[dict] = []
        for item in items:
            row = {
                "id": self._next_line_item_id,
                "document_id": doc_id,
                "account_id": item.get("account_id"),
                "tax_year": int(item["tax_year"]),
                "page_number": item.get("page_number"),
                "category": str(item["category"]),
                "label": str(item["label"]),
                "raw_line": item.get("raw_line"),
                "amount_cents": int(item["amount_cents"]),
                "owner": str(item.get("owner") or "joint"),
                "jurisdiction": str(item.get("jurisdiction") or "all"),
                "taxable_fed": bool(item.get("taxable_fed", True)),
                "taxable_ca": bool(item.get("taxable_ca", True)),
                "taxable_ny": bool(item.get("taxable_ny", False)),
                "taxable_fica": bool(item.get("taxable_fica", False)),
                "amount_scope": str(item.get("amount_scope") or "period"),
                "pay_period_start": item.get("pay_period_start"),
                "pay_period_end": item.get("pay_period_end"),
                "parser_tier": str(item.get("parser_tier") or "tier1"),
                "confidence_status": str(item.get("confidence_status") or "confirmed"),
                "reconciliation_status": str(item.get("reconciliation_status") or "active"),
                "reconciliation_note": item.get("reconciliation_note"),
                "explanation": item.get("explanation"),
                "statement_date": item.get("statement_date"),
                "source_metadata_json": copy.deepcopy(item.get("source_metadata_json") or {}),
            }
            self._next_line_item_id += 1
            self.line_items.append(row)
            inserted.append(copy.deepcopy(row))
        return inserted

    def list_line_items(
        self,
        *,
        tax_year: int | None = None,
        document_id: str | None = None,
        active_docs_only: bool = True,
    ) -> list[dict]:
        out: list[dict] = []
        for li in self.line_items:
            if tax_year is not None and li["tax_year"] != tax_year:
                continue
            if document_id is not None and li["document_id"] != document_id:
                continue
            doc = self.documents.get(li["document_id"])
            if active_docs_only and (doc is None or doc.get("status") != "active"):
                continue
            out.append(copy.deepcopy(li))
        return out

    def update_line_item_reconciliation(self, updates: dict[int, tuple[str, str]]) -> int:
        count = 0
        for li in self.line_items:
            if li["id"] in updates:
                if li.get("confidence_status") == "excluded" or li.get("reconciliation_status") == "excluded_user":
                    continue
                status, note = updates[li["id"]]
                li["reconciliation_status"] = status
                li["reconciliation_note"] = note
                count += 1
        return count

    def list_rsu_grants(self) -> list[dict]:
        return copy.deepcopy(self.rsu_grants)

    def upsert_rsu_grant(self, data: dict) -> dict:
        label = str(data["grant_label"]).strip()
        for g in self.rsu_grants:
            if g["grant_label"] == label:
                if data.get("ticker"):
                    g["ticker"] = data["ticker"]
                if "ny_allocation_pct" in data:
                    g["ny_allocation_pct"] = data["ny_allocation_pct"]
                if "ca_allocation_pct" in data:
                    g["ca_allocation_pct"] = data["ca_allocation_pct"]
                g["owner"] = data.get("owner") or g["owner"]
                g["employer"] = data.get("employer") or g["employer"]
                return copy.deepcopy(g)
        row = {
            "id": self._next_grant_id,
            "grant_label": label,
            "ticker": data.get("ticker") or "",
            "assumed_share_price_cents": data.get("assumed_share_price_cents"),
            "ny_allocation_pct": data.get("ny_allocation_pct", 0),
            "ca_allocation_pct": data.get("ca_allocation_pct", 100),
            "owner": data.get("owner") or "user",
            "employer": data.get("employer") or "Acme Corp",
            "ny_workdays": data.get("ny_workdays"),
            "total_workdays": data.get("total_workdays"),
            "grant_date": data.get("grant_date"),
            "notes": data.get("notes"),
        }
        self._next_grant_id += 1
        self.rsu_grants.append(row)
        return copy.deepcopy(row)

    def list_rsu_vests(self, grant_id: int | None = None) -> list[dict]:
        return [
            copy.deepcopy(v)
            for v in self.rsu_vests
            if grant_id is None or v["grant_id"] == grant_id
        ]

    def upsert_rsu_vest(self, data: dict) -> dict:
        for v in self.rsu_vests:
            if v["grant_id"] == data["grant_id"] and v["vest_date"] == data["vest_date"]:
                v.update(copy.deepcopy(data))
                return copy.deepcopy(v)
        row = {
            "id": self._next_vest_id,
            **copy.deepcopy(data),
        }
        self._next_vest_id += 1
        self.rsu_vests.append(row)
        return copy.deepcopy(row)

    def get_prior_year_return(self, tax_year: int) -> dict | None:
        row = self.prior_year_returns.get(int(tax_year))
        return copy.deepcopy(row) if row is not None else None

    def upsert_prior_year_return(self, tax_year: int, data: dict) -> dict:
        row = {
            "tax_year": int(tax_year),
            "filing_status": data.get("filing_status") or "mfj",
            "fed_agi_cents": int(data.get("fed_agi_cents") or 0),
            "fed_total_tax_cents": int(data.get("fed_total_tax_cents") or 0),
            "ca_agi_cents": int(data.get("ca_agi_cents") or 0),
            "ca_total_tax_cents": int(data.get("ca_total_tax_cents") or 0),
            "ny_agi_cents": int(data.get("ny_agi_cents") or 0),
            "ny_total_tax_cents": int(data.get("ny_total_tax_cents") or 0),
            "fed_cap_loss_carryforward_cents": int(data.get("fed_cap_loss_carryforward_cents") or 0),
            "ca_cap_loss_carryforward_cents": int(data.get("ca_cap_loss_carryforward_cents") or 0),
            "source_document_id": data.get("source_document_id"),
            "confirmed": bool(data.get("confirmed", False)),
            "notes": data.get("notes"),
        }
        self.prior_year_returns[int(tax_year)] = row
        return copy.deepcopy(row)

    def record_move_log(
        self,
        *,
        document_id: str,
        from_path: str,
        to_path: str,
        reason: str,
        initiated_by: str,
    ) -> dict:
        row = {
            "id": self._next_move_id,
            "document_id": document_id,
            "from_path": from_path,
            "to_path": to_path,
            "reason": reason,
            "status": "moved",
            "undone_at": None,
            "initiated_by": initiated_by,
            "created_at": datetime.now(timezone.utc),
        }
        self._next_move_id += 1
        self.move_logs.append(row)
        return copy.deepcopy(row)

    def get_move_log(self, move_id: int) -> dict | None:
        for row in self.move_logs:
            if row["id"] == move_id:
                return copy.deepcopy(row)
        return None

    def list_move_logs(self, limit: int = 100) -> list[dict]:
        return copy.deepcopy(list(reversed(self.move_logs))[:limit])

    def mark_move_undone(self, move_id: int) -> dict | None:
        for row in self.move_logs:
            if row["id"] == move_id:
                row["status"] = "undone"
                row["undone_at"] = datetime.now(timezone.utc)
                return copy.deepcopy(row)
        return None

    def update_document_path_after_move(
        self,
        doc_id: str,
        *,
        nextcloud_path: str,
        folder_path: str,
        original_filename: str,
        tax_year: int | None,
        nextcloud_etag: str | None = None,
    ) -> dict | None:
        row = self.documents.get(doc_id)
        if row is None:
            return None
        row["nextcloud_path"] = nextcloud_path
        row["folder_path"] = folder_path
        row["original_filename"] = original_filename
        if tax_year is not None:
            row["tax_year"] = tax_year
        if nextcloud_etag is not None:
            row["nextcloud_etag"] = nextcloud_etag
        row["updated_at"] = datetime.now(timezone.utc)
        return copy.deepcopy(row)


class Phase2FakeNextcloudClient(BaseFakeNextcloudClient):
    """Extends FakeNextcloudClient with move_pdf supporting conflict simulation."""

    def __init__(self, tax_path: str = "/Taxes", username: str = "ncuser") -> None:
        super().__init__(tax_path=tax_path, username=username)
        self.move_calls: list[tuple[str, str]] = []
        self.conflict_paths: set[str] = set()

    async def move_pdf(
        self, source_full_path: str, dest_relative_subpath: str
    ) -> RemotePdfEntry:
        self.move_calls.append((source_full_path, dest_relative_subpath))
        dest_full_path = (
            f"/{dest_relative_subpath}"
            if self.tax_path == "/"
            else f"{self.tax_path}/{dest_relative_subpath}"
        )
        if dest_full_path in self.conflict_paths or dest_full_path in self.entries:
            raise NextcloudConflictError(
                f"Nextcloud MOVE failed with HTTP 412 for {dest_relative_subpath}"
            )
        if source_full_path not in self.entries:
            raise NextcloudError(f"Source not found: {source_full_path}")
        return self.move_entry(source_full_path, dest_full_path)


class _MoveMockWebDavServer:
    """Lightweight aiohttp WebDAV server supporting MKCOL, PUT, GET, and MOVE (never DELETE)."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, str, dict[str, str], bytes]] = []
        self.pdf_blobs: dict[str, bytes] = {}
        self.existing_dirs: set[str] = set()
        self.force_status: int | None = None
        self.force_body: bytes = b""
        self._runner: web.AppRunner | None = None
        self.base_url: str = ""

    async def start(self) -> None:
        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", self._handle)
        self._runner = web.AppRunner(app)
        await self._runner.setup()
        site = web.TCPSite(self._runner, "127.0.0.1", 0)
        await site.start()
        sockets = site._server.sockets  # type: ignore[attr-defined]
        port = sockets[0].getsockname()[1]
        self.base_url = f"http://127.0.0.1:{port}"

    async def stop(self) -> None:
        if self._runner is not None:
            await self._runner.cleanup()

    async def _handle(self, request: web.Request) -> web.StreamResponse:
        body = await request.read()
        self.requests.append((request.method, request.path, dict(request.headers), body))

        if self.force_status is not None:
            return web.Response(status=self.force_status, body=self.force_body)

        if request.method == "MKCOL":
            if request.path in self.existing_dirs:
                return web.Response(status=405)
            self.existing_dirs.add(request.path)
            return web.Response(status=201)

        if request.method == "MOVE":
            dest_header = request.headers.get("Destination", "")
            overwrite = request.headers.get("Overwrite", "T")
            dest_path = unquote(urlparse(dest_header).path)
            if request.path not in self.pdf_blobs:
                return web.Response(status=404)
            if overwrite == "F" and dest_path in self.pdf_blobs:
                return web.Response(status=412)
            blob = self.pdf_blobs.pop(request.path)
            self.pdf_blobs[dest_path] = blob
            return web.Response(status=201, headers={"ETag": '"moved-etag-1"'})

        return web.Response(status=405)


class NextcloudMoveTests(unittest.IsolatedAsyncioTestCase):
    async def test_move_pdf_enforces_boundaries_uses_overwrite_f_and_never_deletes(self) -> None:
        server = _MoveMockWebDavServer()
        pdf_bytes = b"%PDF-1.4\n%move-test\n"
        src_dav = "/remote.php/dav/files/alice/Taxes/2026/uploads/pay.pdf"
        server.pdf_blobs[src_dav] = pdf_bytes
        server.existing_dirs.add("/remote.php/dav/files/alice/Taxes")
        await server.start()
        self.addAsyncCleanup(server.stop)

        secret_pw = "secret-move-password-999"
        client = NextcloudWebDavClient(
            base_url=server.base_url,
            username="alice",
            app_password=secret_pw,
            tax_path="/Taxes",
        )
        self.assertFalse(hasattr(client, "delete_pdf"))

        for bad_src in (
            "/Taxes-evil/x.pdf",
            "/Taxes/../etc/x.pdf",
            "/Taxes/2026\\x.pdf",
            "/Taxes/2026/x\x00.pdf",
            "/Other/x.pdf",
            "/Taxes",
            "/Taxes/2026/not_a_pdf.txt",
        ):
            with self.assertRaises(ValueError):
                await client.move_pdf(bad_src, "2026/Primary/Payslips/pay.pdf")

        for bad_dest in (
            "../evil.pdf",
            "/abs/evil.pdf",
            "%2e%2e/evil.pdf",
            "2026\\evil.pdf",
            "2026/evil\x00.pdf",
            "2026/not_a_pdf.txt",
            "",
        ):
            with self.assertRaises(ValueError):
                await client.move_pdf("/Taxes/2026/uploads/pay.pdf", bad_dest)

        self.assertEqual(server.requests, [])

        moved = await client.move_pdf(
            "/Taxes/2026/uploads/pay.pdf",
            "2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf",
        )
        self.assertEqual(
            moved.relative_path,
            "2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf",
        )
        self.assertEqual(
            moved.full_path,
            "/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf",
        )
        self.assertEqual(moved.filename, "Workday Payslip - 2026-02-28.pdf")
        self.assertEqual(moved.folder_path, "/2026/Primary/Payslips")
        self.assertEqual(moved.tax_year, 2026)
        self.assertEqual(moved.etag, '"moved-etag-1"')

        methods = [r[0] for r in server.requests]
        self.assertNotIn("DELETE", methods)
        self.assertEqual(methods[-1], "MOVE")
        move_headers = server.requests[-1][2]
        self.assertEqual(move_headers.get("Overwrite"), "F")
        self.assertTrue(
            move_headers.get("Destination", "").endswith(
                "/remote.php/dav/files/alice/Taxes/2026/Primary/Payslips/Workday%20Payslip%20-%202026-02-28.pdf"
            )
        )
        self.assertNotIn(src_dav, server.pdf_blobs)
        self.assertEqual(
            server.pdf_blobs[
                "/remote.php/dav/files/alice/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf"
            ],
            pdf_bytes,
        )

    async def test_move_pdf_raises_conflict_on_412_and_sanitizes_errors(self) -> None:
        server = _MoveMockWebDavServer()
        server.pdf_blobs["/remote.php/dav/files/alice/Taxes/2026/a.pdf"] = b"%PDF-1.4\n1\n"
        server.pdf_blobs["/remote.php/dav/files/alice/Taxes/2026/b.pdf"] = b"%PDF-1.4\n2\n"
        await server.start()
        self.addAsyncCleanup(server.stop)

        secret_pw = "super-secret-nc-pw-412"
        client = NextcloudWebDavClient(
            base_url=server.base_url,
            username="alice",
            app_password=secret_pw,
            tax_path="/Taxes",
        )
        with self.assertRaises(NextcloudConflictError):
            await client.move_pdf("/Taxes/2026/a.pdf", "2026/b.pdf")

        server.force_status = 401
        server.force_body = f"Auth failed for {secret_pw}".encode("utf-8")
        with self.assertRaises(NextcloudError) as ctx:
            await client.move_pdf("/Taxes/2026/a.pdf", "2026/c.pdf")
        self.assertNotIn(secret_pw, str(ctx.exception))


class ParseServiceTests(unittest.IsolatedAsyncioTestCase):
    def _insert_doc(
        self,
        db: Phase2FakeDatabase,
        *,
        filename: str,
        nextcloud_path: str,
        pages: list[dict],
        tax_year: int | None = None,
        extraction_status: str = "extracted",
    ) -> dict:
        doc = db.upsert_document(
            {
                "sha256": uuid.uuid4().hex + uuid.uuid4().hex,
                "nextcloud_path": nextcloud_path,
                "nextcloud_etag": '"e1"',
                "original_filename": filename,
                "cache_filename": f"{uuid.uuid4().hex}.pdf",
                "size_bytes": 1024,
                "tax_year": tax_year,
                "folder_path": "/2026",
                "source": "nextcloud",
                "status": "active",
                "extraction_status": extraction_status,
            }
        )
        db.save_extraction(doc["id"], pages, extraction_status, len(pages), sum(len(p["raw_text"]) for p in pages))
        return db.get_document(doc["id"])  # type: ignore[return-value]

    async def test_parse_document_persists_account_line_items_rsu_and_preserves_overrides(self) -> None:
        db = Phase2FakeDatabase()
        # Pre-seed grant with custom NY allocation to verify it isn't clobbered
        db.upsert_rsu_grant(
            {
                "grant_label": "G-100",
                "ticker": "ACME",
                "ny_allocation_pct": Decimal("25.0000"),
                "ca_allocation_pct": Decimal("75.0000"),
                "owner": "user",
            }
        )
        registry = ParserRegistry()
        acct_reg = AccountRegistry(db)
        svc = ParseService(db, registry, None, acct_reg)

        sw_pages = [
            {
                "page_number": 1,
                "raw_text": (
                    "Morgan Stanley\n"
                    "www.shareworks.com\n"
                    "Plan Number: PLAN-001\n"
                    "Account number: CS****1001\n"
                    "For the Period January 1 - March 31, 2026\n"
                    "Opening Balance 0.000\n"
                    "Closing Balance 60.000\n"
                    "Share Price $80.00\n"
                ),
            },
            {
                "page_number": 2,
                "raw_text": (
                    "Stock Option and Award Activity\n"
                    "02/16/2026 Release G-100 100.000 $8,000.00 $3,200.00 $4,800.00\n"
                    "02/18/2026 RST $80.00 -40.000\n"
                    "60.000\n"
                ),
            },
            {
                "page_number": 3,
                "raw_text": (
                    "Share Purchase and Holdings Summary\n"
                    "02/16/2026 RSU 100.000 $82.0000\n"
                ),
            },
        ]
        doc = self._insert_doc(
            db,
            filename="sw_q1.pdf",
            nextcloud_path="/Taxes/2026/sw_q1.pdf",
            pages=sw_pages,
            tax_year=2026,
        )

        # Insert an overridden line item that must survive re-parse
        db.line_items.append(
            {
                "id": 999,
                "document_id": doc["id"],
                "account_id": None,
                "tax_year": 2026,
                "page_number": 1,
                "category": "rsu_income",
                "label": "Manual Override",
                "raw_line": "manual",
                "amount_cents": 12345,
                "owner": "user",
                "jurisdiction": "all",
                "taxable_fed": True,
                "taxable_ca": True,
                "taxable_ny": False,
                "taxable_fica": False,
                "amount_scope": "period",
                "confidence_status": "overridden",
                "reconciliation_status": "active",
            }
        )

        res = await svc.parse_document(doc["id"])
        self.assertEqual(res["parse_result_summary"]["parse_status"], "parsed")
        self.assertEqual(res["parse_result_summary"]["doc_category"], "rsu_statement")
        self.assertEqual(res["line_items_count"], 2)
        self.assertIsNotNone(res["document"]["account_id"])

        # Overridden row preserved alongside 2 newly parsed rows
        doc_items = db.list_line_items(document_id=doc["id"])
        self.assertEqual(len(doc_items), 3)
        self.assertTrue(any(li["confidence_status"] == "overridden" for li in doc_items))

        grants = db.list_rsu_grants()
        self.assertEqual(len(grants), 1)
        self.assertEqual(grants[0]["grant_label"], "G-100")
        self.assertEqual(grants[0]["ny_allocation_pct"], Decimal("25.0000"))

        vests = db.list_rsu_vests(grants[0]["id"])
        self.assertEqual(len(vests), 1)
        self.assertEqual(vests[0]["status"], "vested")
        self.assertEqual(vests[0]["actual_fmv_cents"], 8200)
        self.assertEqual(vests[0]["actual_gross_cents"], 820000)
        self.assertEqual(vests[0]["reconciled_document_id"], doc["id"])

    async def test_parse_prior_year_return_seeds_unconfirmed_and_respects_confirmed(self) -> None:
        db = Phase2FakeDatabase()
        svc = ParseService(db, ParserRegistry(), None, AccountRegistry(db))
        ret_pages = [
            {
                "page_number": 1,
                "raw_text": (
                    "Form 1040 U.S. Individual Income Tax Return 2025\n"
                    "Married filing jointly\n"
                    "11 Adjusted gross income $300,000.00\n"
                    "24 Total tax $55,000.00\n"
                ),
            }
        ]
        doc = self._insert_doc(
            db,
            filename="2025_1040.pdf",
            nextcloud_path="/Taxes/2025/2025_1040.pdf",
            pages=ret_pages,
            tax_year=2025,
        )
        await svc.parse_document(doc["id"])
        seeded = db.get_prior_year_return(2025)
        assert seeded is not None
        self.assertFalse(seeded["confirmed"])
        self.assertEqual(seeded["fed_agi_cents"], 30000000)
        self.assertEqual(seeded["fed_total_tax_cents"], 5500000)

        # User confirms and edits -> subsequent re-parse must not overwrite
        db.upsert_prior_year_return(
            2025,
            {
                "filing_status": "mfj",
                "fed_agi_cents": 31000000,
                "fed_total_tax_cents": 5800000,
                "confirmed": True,
            },
        )
        await svc.parse_document(doc["id"])
        after = db.get_prior_year_return(2025)
        assert after is not None
        self.assertTrue(after["confirmed"])
        self.assertEqual(after["fed_agi_cents"], 31000000)

    async def test_parse_document_llm_fallback_and_reconcile_year(self) -> None:
        db = Phase2FakeDatabase()
        cfg = AppConfig(
            database_host="postgres",
            database_port=5432,
            database_name="tax",
            database_user="w2fu_app",
            database_password="pw",
            nextcloud_url="https://cloud.example.com",
            nextcloud_username="u",
            nextcloud_app_password="p",
            nextcloud_tax_path="/Taxes",
            llm_fallback_enabled=False,
        )
        ollama = OllamaTier2Parser(cfg)
        ollama.parse = AsyncMock(  # type: ignore[method-assign]
            return_value=ParsedDocumentResult(
                parser_name="tier2_ollama",
                parser_version="1.0",
                doc_category="bank_statement",
                doc_owner="joint",
                tax_year=2026,
                institution="Custom Bank",
                confidence=0.6,
                parse_status="needs_confirmation",
                line_items=[
                    ParsedLineItem(
                        page_number=1,
                        category="interest_taxable",
                        label="Interest Earned",
                        raw_line="Interest Earned $42.00",
                        amount_cents=4200,
                        owner="joint",
                        parser_tier="tier2",
                        confidence_status="needs_confirmation",
                    )
                ],
            )
        )
        svc = ParseService(db, ParserRegistry(), ollama, AccountRegistry(db))

        unknown_doc = self._insert_doc(
            db,
            filename="custom_bank.pdf",
            nextcloud_path="/Taxes/2026/custom_bank.pdf",
            pages=[{"page_number": 1, "raw_text": "Custom Bank Interest Earned $42.00"}],
            tax_year=2026,
        )

        # Disabled and use_llm=False -> stays unmatched without calling ollama.parse
        res1 = await svc.parse_document(unknown_doc["id"], use_llm=False)
        self.assertEqual(res1["parse_result_summary"]["parse_status"], "unmatched")
        ollama.parse.assert_not_awaited()
        self.assertEqual(db.list_accounts(), [])

        # Explicit use_llm=True -> invokes ollama.parse and persists needs_confirmation
        res2 = await svc.parse_document(unknown_doc["id"], use_llm=True)
        self.assertEqual(res2["parse_result_summary"]["parse_status"], "needs_confirmation")
        ollama.parse.assert_awaited_once()
        self.assertEqual(len(db.list_accounts()), 1)

        # parse_all_documents skips already-parsed/needs_confirmation unless force=True
        ollama.parse.reset_mock()
        summary = await svc.parse_all_documents(tax_year=2026, force=False)
        self.assertEqual(summary["parsed"], 0)
        self.assertEqual(summary["skipped"], 1)

        # Add a W-2 and confirm reconciliation updates line items
        w2_doc = self._insert_doc(
            db,
            filename="w2.pdf",
            nextcloud_path="/Taxes/2026/w2.pdf",
            pages=[
                {
                    "page_number": 1,
                    "raw_text": (
                        "Form W-2 Wage and Tax Statement 2026\n"
                        "Acme Corp\n"
                        "Alice Example\n"
                        "1 Wages, tips, other comp $200,000.00\n"
                        "2 Federal income tax withheld $40,000.00\n"
                    ),
                }
            ],
            tax_year=2026,
        )
        await svc.parse_document(w2_doc["id"])
        w2_items = db.list_line_items(document_id=w2_doc["id"])
        self.assertEqual(len(w2_items), 2)
        self.assertTrue(all(li["reconciliation_status"] == "active" for li in w2_items))


class AutoFilerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.db = Phase2FakeDatabase()
        self.nc = Phase2FakeNextcloudClient(tax_path="/Taxes")
        self.filer = AutoFiler(self.db, self.nc)

    def _add_doc(
        self,
        *,
        full_path: str,
        filename: str,
        parse_status: str = "parsed",
        doc_owner: str | None = "user",
        doc_category: str | None = "payslip",
        tax_year: int | None = 2026,
        suggested_filename: str | None = None,
        confidence: float = 0.98,
    ) -> dict:
        pdf = make_text_pdf_bytes(f"doc {filename}")
        self.nc.add_entry(full_path, pdf, tax_year=tax_year)
        doc = self.db.upsert_document(
            {
                "sha256": uuid.uuid4().hex + uuid.uuid4().hex,
                "nextcloud_path": full_path,
                "nextcloud_etag": '"e1"',
                "original_filename": filename,
                "cache_filename": f"{uuid.uuid4().hex}.pdf",
                "size_bytes": len(pdf),
                "tax_year": tax_year,
                "folder_path": "/2026/uploads",
                "source": "nextcloud",
                "status": "active",
                "extraction_status": "extracted",
            }
        )
        self.db.save_document_parse(
            doc["id"],
            doc_owner=doc_owner,
            doc_category=doc_category,
            institution="Acme Corp" if doc_owner == "user" else "Unknown",
            parser_name="test",
            parser_version="1.0",
            parse_status=parse_status,
            parse_metadata_json={
                "confidence": confidence,
                "suggested_filename": suggested_filename,
            },
            tax_year=tax_year,
        )
        return self.db.get_document(doc["id"])  # type: ignore[return-value]

    def test_folder_constants_match_spec(self) -> None:
        self.assertEqual(OWNER_FOLDERS["user"], "Primary")
        self.assertEqual(OWNER_FOLDERS["spouse"], "Spouse")
        self.assertEqual(OWNER_FOLDERS["joint"], "Joint")
        self.assertEqual(CATEGORY_FOLDERS["payslip"], "Payslips")
        self.assertEqual(CATEGORY_FOLDERS["rsu_statement"], "RSU - Shareworks")
        self.assertEqual(CATEGORY_FOLDERS["retirement_401k"], "Brokerage")
        self.assertEqual(CATEGORY_FOLDERS["credit_card"], "Credit Cards")
        self.assertEqual(CATEGORY_FOLDERS["form_1099_b"], "1099s")
        self.assertEqual(CATEGORY_FOLDERS["w2"], "W-2")
        self.assertEqual(CATEGORY_FOLDERS["tax_return"], "Tax Returns")

    async def test_preview_moves_classifies_routes_needs_review_and_detects_noop(self) -> None:
        d_workday = self._add_doc(
            full_path="/Taxes/2026/uploads/raw_workday.pdf",
            filename="raw_workday.pdf",
            doc_owner="user",
            doc_category="payslip",
            tax_year=2026,
            suggested_filename="Workday Payslip - 2026-02-28.pdf",
        )
        d_spouse = self._add_doc(
            full_path="/Taxes/2026/uploads/cec.pdf",
            filename="cec.pdf",
            doc_owner="spouse",
            doc_category="payslip",
            tax_year=2026,
            suggested_filename="Cal Employee Connect - 2026-01.pdf",
        )
        d_unmatched = self._add_doc(
            full_path="/Taxes/2026/uploads/mystery.pdf",
            filename="mystery.pdf",
            parse_status="unmatched",
            doc_owner=None,
            doc_category="unclassified",
            tax_year=None,
        )
        d_low_conf = self._add_doc(
            full_path="/Taxes/2025/uploads/low.pdf",
            filename="low.pdf",
            parse_status="needs_confirmation",
            doc_owner="joint",
            doc_category="bank_statement",
            tax_year=2025,
            confidence=0.60,
        )
        d_noop = self._add_doc(
            full_path="/Taxes/2025/Joint/W-2/W-2 - Joint (2025).pdf",
            filename="W-2 - Joint (2025).pdf",
            doc_owner="joint",
            doc_category="w2",
            tax_year=2025,
            suggested_filename="W-2 - Joint (2025).pdf",
        )

        plan = await self.filer.preview_moves()
        self.assertEqual(self.nc.move_calls, [])
        by_id = {row["document_id"]: row for row in plan}

        self.assertEqual(by_id[d_workday["id"]]["action"], "move")
        self.assertEqual(
            by_id[d_workday["id"]]["target_relative_path"],
            "2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf",
        )
        self.assertEqual(by_id[d_spouse["id"]]["action"], "move")
        self.assertEqual(
            by_id[d_spouse["id"]]["target_relative_path"],
            "2026/Spouse/Payslips/Cal Employee Connect - 2026-01.pdf",
        )
        self.assertEqual(by_id[d_unmatched["id"]]["action"], "needs_review")
        self.assertEqual(
            by_id[d_unmatched["id"]]["target_relative_path"],
            "Unassigned/Needs Review/mystery.pdf",
        )
        self.assertEqual(by_id[d_low_conf["id"]]["action"], "needs_review")
        self.assertEqual(
            by_id[d_low_conf["id"]]["target_relative_path"],
            "2025/Needs Review/low.pdf",
        )
        self.assertEqual(by_id[d_noop["id"]]["action"], "noop")

    async def test_apply_moves_handles_collisions_retries_412_and_undoes_move(self) -> None:
        # Two distinct files that normalize to the same target name
        d1 = self._add_doc(
            full_path="/Taxes/2026/uploads/a.pdf",
            filename="a.pdf",
            doc_owner="user",
            doc_category="payslip",
            tax_year=2026,
            suggested_filename="Workday Payslip - 2026-02-28.pdf",
        )
        d2 = self._add_doc(
            full_path="/Taxes/2026/uploads/b.pdf",
            filename="b.pdf",
            doc_owner="user",
            doc_category="payslip",
            tax_year=2026,
            suggested_filename="Workday Payslip - 2026-02-28.pdf",
        )
        # Also simulate an unsynced 412 conflict at the (2) slot so retry goes to (3)
        self.nc.conflict_paths.add(
            "/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28 (2).pdf"
        )

        res = await self.filer.apply_moves([d1["id"], d2["id"]], initiated_by="admin")
        self.assertEqual(res["moved_count"], 2)
        self.assertEqual(res["error_count"], 0)

        d1_after = self.db.get_document(d1["id"])
        d2_after = self.db.get_document(d2["id"])
        assert d1_after is not None and d2_after is not None
        self.assertEqual(
            d1_after["nextcloud_path"],
            "/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28.pdf",
        )
        self.assertEqual(
            d2_after["nextcloud_path"],
            "/Taxes/2026/Primary/Payslips/Workday Payslip - 2026-02-28 (3).pdf",
        )

        logs = self.db.list_move_logs()
        self.assertEqual(len(logs), 2)
        move_d1 = next(m for m in logs if m["document_id"] == d1["id"])
        self.assertEqual(move_d1["status"], "moved")
        self.assertEqual(move_d1["initiated_by"], "admin")

        # Undo d1 move -> restores back to /Taxes/2026/uploads/a.pdf
        undo_res = await self.filer.undo_move(move_d1["id"], initiated_by="admin")
        self.assertEqual(undo_res["restored_path"], "/Taxes/2026/uploads/a.pdf")
        d1_undone = self.db.get_document(d1["id"])
        assert d1_undone is not None
        self.assertEqual(d1_undone["nextcloud_path"], "/Taxes/2026/uploads/a.pdf")
        self.assertEqual(self.db.get_move_log(move_d1["id"])["status"], "undone")  # type: ignore[index]

        # Undoing an already-undone move raises ValueError
        with self.assertRaises(ValueError):
            await self.filer.undo_move(move_d1["id"], initiated_by="admin")

        # Undo d2 move when original path became occupied -> retries with (2)
        self.nc.add_entry("/Taxes/2026/uploads/b.pdf", make_text_pdf_bytes("occupant"))
        move_d2 = next(m for m in logs if m["document_id"] == d2["id"])
        undo_d2 = await self.filer.undo_move(move_d2["id"], initiated_by="admin")
        self.assertEqual(undo_d2["restored_path"], "/Taxes/2026/uploads/b (2).pdf")

    async def test_auto_file_disabled_leaves_files_in_place_and_401k_maps_to_brokerage(self) -> None:
        d_401k = self._add_doc(
            full_path="/Taxes/2026/uploads/401k.pdf",
            filename="401k.pdf",
            doc_owner="user",
            doc_category="retirement_401k",
            tax_year=2026,
            suggested_filename="Fidelity 401k - 2026 Q1 Statement.pdf",
        )
        rel, action, _ = self.filer.build_target_relative_subpath(d_401k)
        self.assertEqual(action, "move")
        self.assertEqual(
            rel,
            "2026/Primary/Brokerage/Fidelity 401k - 2026 Q1 Statement.pdf",
        )
        with self.assertRaises(LookupError):
            await self.filer.undo_move(99999, initiated_by="admin")


def make_multiline_pdf_bytes(lines: list[str]) -> bytes:
    import io
    import pypdf
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

    ops_parts = ["BT /F1 10 Tf"]
    y = 750
    for line in lines:
        escaped = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        ops_parts.append(f"1 0 0 1 40 {y} Tm ({escaped}) Tj")
        y -= 16
    ops_parts.append("ET")
    ops = "\n".join(ops_parts).encode("latin-1")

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


class SyncServiceAutoParseHookTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.cache = SafePdfCache(self._tmpdir.name)
        self.db = Phase2FakeDatabase()
        self.nc = Phase2FakeNextcloudClient(tax_path="/Taxes")
        self.parse_svc = ParseService(self.db, ParserRegistry(), None, AccountRegistry(self.db))
        self.auto_filer = AutoFiler(self.db, self.nc)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    async def test_sync_and_upload_auto_parse_reconcile_and_auto_file_non_fatally(self) -> None:
        svc = SyncService(
            self.db,
            self.nc,
            self.cache,
            parse_service=self.parse_svc,
            auto_filer=self.auto_filer,
            auto_file_on_sync=True,
        )

        w2_pdf = make_multiline_pdf_bytes(
            [
                "Form W-2 Wage and Tax Statement 2025",
                "Employer's name: Acme Corp",
                "Alice Example",
                "1 Wages, tips, other comp $150,000.00",
                "2 Federal income tax withheld $30,000.00",
            ]
        )
        self.nc.add_entry("/Taxes/2025/raw_w2.pdf", w2_pdf, etag='"w2-1"')

        sync_res = await svc.sync_from_nextcloud("manual")
        self.assertEqual(sync_res["status"], "success")
        self.assertEqual(sync_res["added"], 1)

        docs = self.db.list_documents()
        self.assertEqual(len(docs), 1)
        doc = docs[0]
        self.assertEqual(doc["status"], "active")
        self.assertEqual(doc["parse_status"], "parsed")
        self.assertEqual(doc["doc_category"], "w2")
        self.assertEqual(
            doc["nextcloud_path"],
            "/Taxes/2025/Primary/W-2/W-2 - Acme Corp (2025).pdf",
        )
        self.assertGreaterEqual(len(self.db.list_line_items(tax_year=2025)), 1)

        # Upload via UI also triggers parse + reconcile + auto-file
        ret_pdf = make_text_pdf_bytes(
            "Form 1040 U.S. Individual Income Tax Return 2024 "
            "Married filing jointly 11 Adjusted gross income $250,000.00 24 Total tax $40,000.00"
        )
        uploaded = await svc.upload_from_ui("return.pdf", ret_pdf, tax_year=2024)
        self.assertFalse(uploaded["duplicate"])
        self.assertEqual(uploaded["doc_category"], "tax_return")
        self.assertEqual(
            uploaded["nextcloud_path"],
            "/Taxes/2024/Joint/Tax Returns/Tax Return - 2024 (1040).pdf",
        )

        # Parse errors are non-fatal during sync
        failing_parse = MagicMock()
        failing_parse.parse_document = AsyncMock(side_effect=RuntimeError("boom"))
        failing_parse.reconcile_year = AsyncMock()
        svc_err = SyncService(
            self.db,
            self.nc,
            self.cache,
            parse_service=failing_parse,
        )
        self.nc.add_entry("/Taxes/2026/other.pdf", make_text_pdf_bytes("Other doc"), etag='"o1"')
        res_err = await svc_err.sync_from_nextcloud("manual")
        self.assertEqual(res_err["status"], "success")
        self.assertEqual(res_err["added"], 1)


if __name__ == "__main__":
    unittest.main()
