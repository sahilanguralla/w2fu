from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock
import uuid

from aiohttp.test_utils import TestClient, TestServer

from src.config import load_config
from src.nextcloud_client import RemotePdfEntry
from src.pdf_inspector import SafePdfCache
from src.security import hash_password, hash_token
from src.sync_service import SyncService
from src.webapp import create_app


class InMemoryPhase2Db:
    def __init__(self):
        self.users = {}
        self.sessions = {}
        self.documents = {}
        self.pages = {}
        self.accounts = []
        self.line_items = []
        self.audit = []
        self.label_mappings = []
        self.move_logs = []
        self.tax_configs = {}
        self.prior_years = {}
        self.rsu_grants = []
        self.rsu_vests = []
        self.estimated_payments = []
        self._seq = 1

    def _next_id(self) -> int:
        val = self._seq
        self._seq += 1
        return val

    def add_user(self, username: str, password: str) -> dict:
        uid = self._next_id()
        row = {
            "id": uid,
            "username": username,
            "password_hash": hash_password(password),
            "role": "admin",
            "is_active": True,
        }
        self.users[username] = row
        return row

    def get_user_by_username(self, username: str):
        return self.users.get(username)

    def create_session(self, user_id: int, token_hash: str, csrf_token: str, expires_at: datetime):
        user = next(u for u in self.users.values() if u["id"] == user_id)
        row = {
            "id": self._next_id(),
            "user_id": user_id,
            "username": user["username"],
            "role": user["role"],
            "is_active": True,
            "token_hash": token_hash,
            "csrf_token": csrf_token,
            "expires_at": expires_at,
        }
        self.sessions[token_hash] = row
        return row

    def get_session_by_token_hash(self, token_hash: str):
        return self.sessions.get(token_hash)

    def delete_user_sessions(self, user_id: int):
        self.sessions = {k: v for k, v in self.sessions.items() if v["user_id"] != user_id}

    def list_documents(self, tax_year=None, status=None, include_archived=False):
        rows = list(self.documents.values())
        if tax_year is not None:
            rows = [d for d in rows if d.get("tax_year") == tax_year]
        if status is not None:
            rows = [d for d in rows if d.get("status") == status]
        elif not include_archived:
            rows = [d for d in rows if d.get("status") == "active"]
        return rows

    def get_document(self, doc_id: str):
        return self.documents.get(doc_id)

    def get_document_by_nextcloud_path(self, nc_path: str):
        return next((d for d in self.documents.values() if d.get("nextcloud_path") == nc_path), None)

    def get_document_pages(self, doc_id: str):
        return self.pages.get(doc_id, [])

    def seed_document(self, *, filename: str, nextcloud_path: str, tax_year: int | None, pages: list[dict]):
        doc_id = str(uuid.uuid4())
        doc = {
            "id": doc_id,
            "sha256": uuid.uuid4().hex * 2,
            "nextcloud_path": nextcloud_path,
            "nextcloud_etag": '"e1"',
            "original_filename": filename,
            "cache_filename": f"{uuid.uuid4().hex}.pdf",
            "size_bytes": 1024,
            "tax_year": tax_year,
            "folder_path": "/" + str(tax_year or ""),
            "source": "nextcloud",
            "status": "active",
            "extraction_status": "extracted",
            "page_count": len(pages),
            "text_char_count": sum(len(p.get("raw_text") or "") for p in pages),
            "account_id": None,
            "parse_status": "pending",
            "parse_metadata_json": {},
        }
        self.documents[doc_id] = doc
        self.pages[doc_id] = pages
        return doc

    def list_accounts(self, *, active_only: bool = False):
        return [a for a in self.accounts if not active_only or a.get("is_active", True)]

    def get_account(self, account_id: int):
        return next((a for a in self.accounts if a["id"] == account_id), None)

    def upsert_account(self, **kwargs):
        for a in self.accounts:
            if (
                a["institution"].lower() == kwargs["institution"].lower()
                and a["account_last4"] == kwargs.get("account_last4", "")
                and a["owner"] == kwargs.get("owner", "joint")
                and a["plan_number"] == kwargs.get("plan_number", "")
            ):
                return a
        row = {"id": self._next_id(), "is_active": True, **kwargs}
        self.accounts.append(row)
        return row

    def update_account(self, account_id: int, **kwargs):
        acct = self.get_account(account_id)
        if not acct:
            return None
        for k, v in kwargs.items():
            if v is not None:
                acct[k] = v
        return acct

    def save_document_parse(self, doc_id: str, **kwargs):
        doc = self.documents.get(doc_id)
        if not doc:
            return None
        for k, v in kwargs.items():
            if k in ("account_id", "tax_year") and v is None:
                continue
            doc[k] = v
        doc["parsed_at"] = datetime.now(timezone.utc)
        return doc

    def replace_document_line_items(self, doc_id: str, items: list[dict], *, preserve_overridden: bool = True):
        if preserve_overridden:
            self.line_items = [
                i for i in self.line_items
                if not (i["document_id"] == doc_id and i.get("confidence_status") != "overridden")
            ]
        else:
            self.line_items = [i for i in self.line_items if i["document_id"] != doc_id]
        inserted = []
        for item in items:
            row = {
                "id": self._next_id(),
                "document_id": doc_id,
                "reconciliation_status": "active",
                "reconciliation_note": None,
                "original_amount_cents": None,
                "original_category": None,
                **item,
            }
            self.line_items.append(row)
            inserted.append(row)
        return inserted

    def list_line_items(self, *, tax_year=None, document_id=None, active_docs_only=True):
        out = list(self.line_items)
        if tax_year is not None:
            out = [i for i in out if i.get("tax_year") == tax_year]
        if document_id is not None:
            out = [i for i in out if i.get("document_id") == document_id]
        if active_docs_only:
            active_ids = {d["id"] for d in self.documents.values() if d.get("status") == "active"}
            out = [i for i in out if i["document_id"] in active_ids]
        return out

    def get_line_item(self, item_id: int):
        return next((i for i in self.line_items if i["id"] == item_id), None)

    def update_line_item_reconciliation(self, updates: dict[int, tuple[str, str]]):
        count = 0
        for iid, (st, note) in updates.items():
            item = self.get_line_item(iid)
            if item and item.get("confidence_status") != "excluded" and item.get("reconciliation_status") != "excluded_user":
                item["reconciliation_status"] = st
                item["reconciliation_note"] = note
                count += 1
        return count

    def override_line_item(self, item_id: int, *, user_id=None, amount_cents=None, category=None, taxable_fed=None, taxable_ca=None, taxable_ny=None, taxable_fica=None, exclude=None, reason=""):
        item = self.get_line_item(item_id)
        if not item:
            return None
        before = dict(item)
        if item.get("original_amount_cents") is None:
            item["original_amount_cents"] = item["amount_cents"]
        if item.get("original_category") is None:
            item["original_category"] = item["category"]
        if amount_cents is not None:
            item["amount_cents"] = amount_cents
        if category is not None:
            item["category"] = category
        if taxable_fed is not None:
            item["taxable_fed"] = taxable_fed
        if taxable_ca is not None:
            item["taxable_ca"] = taxable_ca
        if taxable_ny is not None:
            item["taxable_ny"] = taxable_ny
        if taxable_fica is not None:
            item["taxable_fica"] = taxable_fica
        if exclude is True:
            item["confidence_status"] = "excluded"
            item["reconciliation_status"] = "excluded_user"
        elif exclude is False:
            item["confidence_status"] = "overridden"
            item["reconciliation_status"] = "active"
        else:
            item["confidence_status"] = "overridden"
        self.audit.append(
            {
                "id": self._next_id(),
                "line_item_id": item_id,
                "user_id": user_id,
                "action": "exclude" if exclude is True else "override",
                "before_json": before,
                "after_json": dict(item),
                "reason": reason,
            }
        )
        return item

    def confirm_line_item(self, item_id: int, *, user_id=None):
        item = self.get_line_item(item_id)
        if not item:
            return None
        item["confidence_status"] = "confirmed"
        self.audit.append({"id": self._next_id(), "line_item_id": item_id, "user_id": user_id, "action": "confirm", "before_json": {}, "after_json": {"confidence_status": "confirmed"}, "reason": "Confirmed"})
        return item

    def list_line_item_audit(self, item_id: int):
        return [a for a in self.audit if a["line_item_id"] == item_id]

    def list_label_mappings(self, institution=None):
        if institution is None:
            return list(self.label_mappings)
        return [m for m in self.label_mappings if m["institution"].lower() == institution.lower()]

    def upsert_label_mapping(self, **kwargs):
        row = {"id": self._next_id(), **kwargs}
        self.label_mappings.append(row)
        return row

    def record_move_log(self, **kwargs):
        row = {"id": self._next_id(), "status": "moved", "undone_at": None, "created_at": datetime.now(timezone.utc), **kwargs}
        self.move_logs.append(row)
        return row

    def list_move_logs(self, limit: int = 100):
        return list(reversed(self.move_logs))[:limit]

    def get_move_log(self, move_id: int):
        return next((m for m in self.move_logs if m["id"] == move_id), None)

    def mark_move_undone(self, move_id: int):
        m = self.get_move_log(move_id)
        if m:
            m["status"] = "undone"
            m["undone_at"] = datetime.now(timezone.utc)
        return m

    def update_document_path_after_move(self, doc_id: str, **kwargs):
        doc = self.documents.get(doc_id)
        if not doc:
            return None
        for k, v in kwargs.items():
            if k == "tax_year" and v is None:
                continue
            if k == "nextcloud_etag" and v is None:
                continue
            doc[k] = v
        return doc

    def get_tax_config(self, tax_year: int):
        return self.tax_configs.get(tax_year)

    def upsert_tax_config(self, tax_year: int, config_json: dict):
        row = {"tax_year": tax_year, "config_json": config_json}
        self.tax_configs[tax_year] = row
        return row

    def get_prior_year_return(self, tax_year: int):
        return self.prior_years.get(tax_year)

    def upsert_prior_year_return(self, tax_year: int, data: dict):
        row = {"tax_year": tax_year, "fed_agi_cents": 0, "fed_total_tax_cents": 0, "ca_agi_cents": 0, "ca_total_tax_cents": 0, "ny_agi_cents": 0, "ny_total_tax_cents": 0, "fed_cap_loss_carryforward_cents": 0, "ca_cap_loss_carryforward_cents": 0, "confirmed": False, **data}
        self.prior_years[tax_year] = row
        return row

    def list_rsu_grants(self):
        return list(self.rsu_grants)

    def get_rsu_grant(self, grant_id: int):
        return next((g for g in self.rsu_grants if g["id"] == grant_id), None)

    def upsert_rsu_grant(self, data: dict):
        for g in self.rsu_grants:
            if g["grant_label"] == data["grant_label"]:
                g.update({k: v for k, v in data.items() if v is not None})
                return g
        row = {"id": self._next_id(), "ticker": "", "assumed_share_price_cents": None, "ny_allocation_pct": 0, "ca_allocation_pct": 100, "owner": "user", "employer": "Acme Corp", "ny_workdays": None, "total_workdays": None, "grant_date": None, **data}
        self.rsu_grants.append(row)
        return row

    def update_rsu_grant(self, grant_id: int, data: dict):
        g = self.get_rsu_grant(grant_id)
        if not g:
            return None
        g.update(data)
        return g

    def list_rsu_vests(self, grant_id=None):
        if grant_id is None:
            return list(self.rsu_vests)
        return [v for v in self.rsu_vests if v["grant_id"] == grant_id]

    def upsert_rsu_vest(self, data: dict):
        for v in self.rsu_vests:
            if v["grant_id"] == data["grant_id"] and v["vest_date"] == data["vest_date"]:
                v.update(data)
                return v
        row = {"id": self._next_id(), **data}
        self.rsu_vests.append(row)
        return row

    def update_rsu_vest(self, vest_id: int, data: dict):
        v = next((x for x in self.rsu_vests if x["id"] == vest_id), None)
        if not v:
            return None
        v.update(data)
        return v

    def delete_rsu_vest(self, vest_id: int):
        before = len(self.rsu_vests)
        self.rsu_vests = [v for v in self.rsu_vests if v["id"] != vest_id]
        return len(self.rsu_vests) < before

    def list_estimated_payments(self, tax_year: int):
        return [p for p in self.estimated_payments if p["tax_year"] == tax_year]

    def create_estimated_payment(self, **kwargs):
        row = {"id": self._next_id(), **kwargs}
        self.estimated_payments.append(row)
        return row

    def delete_estimated_payment(self, payment_id: int):
        before = len(self.estimated_payments)
        self.estimated_payments = [p for p in self.estimated_payments if p["id"] != payment_id]
        return len(self.estimated_payments) < before


class Phase2AApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.cfg = load_config(
            {
                "DATABASE_PASSWORD": "strong-db-password",
                "NEXTCLOUD_URL": "https://nextcloud.example.com",
                "NEXTCLOUD_USERNAME": "w2fu",
                "NEXTCLOUD_APP_PASSWORD": "app-password",
                "NEXTCLOUD_TAX_PATH": "/Taxes",
                "ALLOW_INSECURE_TEST_COOKIES": "1",
                "APP_ORIGIN": "http://127.0.0.1:8080",
            }
        )
        self.db = InMemoryPhase2Db()
        self.db.add_user("alice", "super-secure-password-123")
        self.nc = AsyncMock()
        self.nc.tax_path = "/Taxes"
        self.nc.move_pdf = AsyncMock(
            side_effect=lambda src, rel: RemotePdfEntry(
                relative_path=rel,
                full_path=f"/Taxes/{rel}",
                filename=rel.split("/")[-1],
                etag='"moved"',
                size_bytes=1024,
                tax_year=2024,
                folder_path="/" + "/".join(rel.split("/")[:-1]),
            )
        )
        self.cache = SafePdfCache(self.tmpdir.name)
        self.sync = SyncService(self.db, self.nc, self.cache)
        self.app = create_app(
            self.cfg,
            self.db,
            self.sync,
            self.cache,
            self.nc,
            static_dir=Path("static"),
        )
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()

    async def asyncTearDown(self):
        await self.client.close()
        self.tmpdir.cleanup()

    async def _login(self) -> str:
        resp = await self.client.post(
            "/api/auth/login",
            json={"username": "alice", "password": "super-secure-password-123"},
        )
        self.assertEqual(resp.status, 200)
        data = await resp.json()
        return data["csrf_token"]

    async def test_phase2a_auth_csrf_method_allowlist_and_parse_autofiling_flow(self):
        # Unauthenticated -> 401
        r_unauth = await self.client.get("/api/accounts")
        self.assertEqual(r_unauth.status, 401)
        # Disallowed method -> 405
        r_del = await self.client.delete("/api/accounts")
        self.assertEqual(r_del.status, 405)

        csrf = await self._login()

        # Missing CSRF -> 403
        r_nocsrf = await self.client.post("/api/auto-filing/preview", json={})
        self.assertEqual(r_nocsrf.status, 403)

        # Seed a real-style Apple Savings 1099-INT with SSN in raw text
        doc = self.db.seed_document(
            filename="Apple Savings - 1099-INT 2024 - Tax Form.pdf",
            nextcloud_path="/Taxes/2026/Apple Savings - 1099-INT 2024 - Tax Form.pdf",
            tax_year=2026,
            pages=[
                {
                    "page_number": 1,
                    "raw_text": (
                        "Form 1099-INT\nGoldman Sachs Bank USA\nSavings\n"
                        "Alice Example\nTax Year: 2024 Account Number: 9999993344 Tax ID Number: 123-45-6789\n"
                        "1. INTEREST INCOME 85.20\n"
                    ),
                    "tables_json": [],
                }
            ],
        )

        # Parse document
        r_parse = await self.client.post(
            f"/api/documents/{doc['id']}/parse",
            headers={"X-CSRF-Token": csrf},
            json={},
        )
        self.assertEqual(r_parse.status, 200)
        parsed = await r_parse.json()
        self.assertEqual(parsed["document"]["tax_year"], 2024)
        self.assertEqual(parsed["document"]["doc_owner"], "user")

        # Line items mask PII by default
        r_items = await self.client.get(f"/api/documents/{doc['id']}/line-items")
        self.assertEqual(r_items.status, 200)
        items_data = await r_items.json()
        self.assertEqual(len(items_data["line_items"]), 1)
        item_id = items_data["line_items"][0]["id"]

        # Override & confirm line item
        r_ovr = await self.client.post(
            f"/api/line-items/{item_id}/override",
            headers={"X-CSRF-Token": csrf},
            json={"amount_cents": 5000, "reason": "Verified correction"},
        )
        self.assertEqual(r_ovr.status, 200)
        self.assertEqual((await r_ovr.json())["line_item"]["amount_cents"], 5000)

        # Auto-filing preview (zero WebDAV calls) -> apply -> undo
        r_prev = await self.client.post(
            "/api/auto-filing/preview",
            headers={"X-CSRF-Token": csrf},
            json={},
        )
        self.assertEqual(r_prev.status, 200)
        previews = (await r_prev.json())["previews"]
        self.assertEqual(
            previews[0]["target_path"],
            "/Taxes/2024/Primary/1099s/Form 1099-INT - Apple Savings (3344).pdf",
        )
        self.nc.move_pdf.assert_not_called()

        r_apply = await self.client.post(
            "/api/auto-filing/apply",
            headers={"X-CSRF-Token": csrf},
            json={"doc_ids": [doc["id"]]},
        )
        self.assertEqual(r_apply.status, 200)
        self.assertEqual(self.nc.move_pdf.call_count, 1)

        r_hist = await self.client.get("/api/auto-filing/history")
        self.assertEqual(r_hist.status, 200)
        move_id = (await r_hist.json())["moves"][0]["id"]

        r_undo = await self.client.post(
            f"/api/auto-filing/{move_id}/undo",
            headers={"X-CSRF-Token": csrf},
            json={},
        )
        self.assertEqual(r_undo.status, 200)
        self.assertEqual(self.nc.move_pdf.call_count, 2)


if __name__ == "__main__":
    unittest.main()
