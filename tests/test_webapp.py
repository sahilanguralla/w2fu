import asyncio
import base64
import copy
from datetime import datetime, timedelta, timezone
import io
import os
from pathlib import Path
import tempfile
import unittest
from urllib.parse import quote, quote_plus
import uuid

import aiohttp
from aiohttp import FormData
from aiohttp.test_utils import TestClient, TestServer
import psycopg
import pypdf
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from src.config import AppConfig
from src.nextcloud_client import NextcloudWebDavClient
from src.pdf_inspector import MAX_PDF_BYTES, SafePdfCache
from src.security import (
    SECURITY_HEADERS,
    SlidingWindowRateLimiter,
    hash_password,
    hash_token,
)
from src.sync_service import SyncService
from src.webapp import create_app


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


class FakeDatabase:
    """In-memory mirror of src.db.Database for offline webapp tests."""

    def __init__(self) -> None:
        self.users: dict[str, dict] = {}
        self.users_by_id: dict[int, dict] = {}
        self.sessions: dict[str, dict] = {}
        self.documents: dict[str, dict] = {}
        self.document_pages: dict[str, list[dict]] = {}
        self.sync_runs: list[dict] = []
        self._next_user_id = 1
        self._next_session_id = 1
        self.raise_on_list: Exception | None = None

    def ensure_admin_user(self, username: str, password_hash: str) -> dict:
        if username not in self.users:
            now = datetime.now(timezone.utc)
            user = {
                "id": self._next_user_id,
                "username": username,
                "password_hash": password_hash,
                "role": "admin",
                "is_active": True,
                "created_at": now,
                "updated_at": now,
            }
            self._next_user_id += 1
            self.users[username] = user
            self.users_by_id[user["id"]] = user
        return copy.deepcopy(self.users[username])

    def get_user_by_username(self, username: str) -> dict | None:
        user = self.users.get(username)
        return copy.deepcopy(user) if user is not None else None

    def create_session(
        self,
        user_id: int,
        token_hash: str,
        csrf_token: str,
        expires_at: datetime,
    ) -> dict:
        now = datetime.now(timezone.utc)
        row = {
            "id": self._next_session_id,
            "user_id": user_id,
            "token_hash": token_hash,
            "csrf_token": csrf_token,
            "expires_at": expires_at,
            "created_at": now,
        }
        self._next_session_id += 1
        self.sessions[token_hash] = row
        return copy.deepcopy(row)

    def get_session_by_token_hash(self, token_hash: str) -> dict | None:
        sess = self.sessions.get(token_hash)
        if sess is None:
            return None
        user = self.users_by_id.get(sess["user_id"])
        if user is None or not user.get("is_active", True):
            return None
        if sess["expires_at"] <= datetime.now(timezone.utc):
            return None
        return {
            "id": sess["id"],
            "user_id": sess["user_id"],
            "username": user["username"],
            "role": user["role"],
            "token_hash": sess["token_hash"],
            "csrf_token": sess["csrf_token"],
            "expires_at": sess["expires_at"],
            "created_at": sess["created_at"],
        }

    def delete_user_sessions(self, user_id: int) -> None:
        stale = [k for k, v in self.sessions.items() if v["user_id"] == user_id]
        for key in stale:
            del self.sessions[key]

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
        if self.raise_on_list is not None:
            raise self.raise_on_list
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
        results.sort(
            key=lambda r: (
                -(r["tax_year"] if r["tax_year"] is not None else -1),
                r["folder_path"],
                r["original_filename"],
            )
        )
        return results

    def mark_missing_documents(self, present_paths: set[str]) -> int:
        count = 0
        for row in self.documents.values():
            if (
                row["status"] == "active"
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
        doc = self.documents[doc_id]
        doc["extraction_status"] = extraction_status
        doc["page_count"] = page_count
        doc["text_char_count"] = text_char_count
        doc["extraction_error"] = error_message
        doc["updated_at"] = datetime.now(timezone.utc)
        now = datetime.now(timezone.utc)
        self.document_pages[doc_id] = [
            {
                "id": idx + 1,
                "document_id": doc_id,
                "page_number": int(p["page_number"]),
                "raw_text": str(p.get("raw_text") or ""),
                "tables_json": copy.deepcopy(p.get("tables_json", p.get("tables", []))),
                "created_at": now,
            }
            for idx, p in enumerate(pages)
        ]

    def get_document_pages(self, doc_id: str) -> list[dict]:
        return copy.deepcopy(self.document_pages.get(doc_id, []))

    def update_document_tax_year(self, doc_id: str, tax_year: int | None) -> bool:
        if doc_id not in self.documents:
            return False
        self.documents[doc_id]["tax_year"] = tax_year
        self.documents[doc_id]["updated_at"] = datetime.now(timezone.utc)
        return True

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
        row = self.sync_runs[run_id - 1]
        row["status"] = status
        row["stats_json"] = copy.deepcopy(stats)
        row["error_message"] = error_message
        row["finished_at"] = datetime.now(timezone.utc)

    def get_latest_sync_run(self) -> dict | None:
        if not self.sync_runs:
            return None
        return copy.deepcopy(self.sync_runs[-1])


class _LocalMockNextcloudServer:
    """Loopback-only mock WebDAV server bound strictly to 127.0.0.1."""

    def __init__(self) -> None:
        self.files: dict[str, tuple[str, bytes]] = {}
        self.uploaded: list[tuple[str, bytes]] = []
        self._runner: aiohttp.web.AppRunner | None = None
        self.base_url: str = ""

    async def start(self) -> None:
        app = aiohttp.web.Application()
        app.router.add_route("*", "/{tail:.*}", self._handle)
        self._runner = aiohttp.web.AppRunner(app)
        await self._runner.setup()
        site = aiohttp.web.TCPSite(self._runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]  # type: ignore[attr-defined]
        self.base_url = f"http://127.0.0.1:{port}"

    async def stop(self) -> None:
        if self._runner is not None:
            await self._runner.cleanup()

    async def _handle(self, request: aiohttp.web.Request) -> aiohttp.web.Response:
        prefix = "/remote.php/dav/files/ncuser"
        if request.method == "PROPFIND":
            items = []
            for nc_path, (etag, blob) in sorted(self.files.items()):
                items.append(
                    f"""
                    <d:response>
                      <d:href>{prefix}{nc_path}</d:href>
                      <d:propstat>
                        <d:prop>
                          <d:getetag>{etag}</d:getetag>
                          <d:getcontentlength>{len(blob)}</d:getcontentlength>
                          <d:getcontenttype>application/pdf</d:getcontenttype>
                          <d:resourcetype/>
                        </d:prop>
                        <d:status>HTTP/1.1 200 OK</d:status>
                      </d:propstat>
                    </d:response>
                    """
                )
            xml = (
                '<?xml version="1.0" encoding="utf-8"?>'
                '<d:multistatus xmlns:d="DAV:">'
                + "".join(items)
                + "</d:multistatus>"
            )
            return aiohttp.web.Response(status=207, text=xml, content_type="application/xml")

        if request.method == "GET":
            if request.path.startswith(prefix):
                nc_path = request.path[len(prefix) :]
                if nc_path in self.files:
                    etag, blob = self.files[nc_path]
                    return aiohttp.web.Response(
                        status=200,
                        body=blob,
                        content_type="application/pdf",
                        headers={"ETag": etag},
                    )
            return aiohttp.web.Response(status=404)

        if request.method == "MKCOL":
            return aiohttp.web.Response(status=201)

        if request.method == "PUT":
            body = await request.read()
            nc_path = request.path[len(prefix) :] if request.path.startswith(prefix) else request.path
            if request.headers.get("If-None-Match") == "*" and nc_path in self.files:
                return aiohttp.web.Response(status=412)
            etag = f'"etag-upload-{len(self.uploaded) + 1}"'
            self.files[nc_path] = (etag, body)
            self.uploaded.append((nc_path, body))
            return aiohttp.web.Response(status=201, headers={"ETag": etag})

        return aiohttp.web.Response(status=405)


class WebAppTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self._tmpdir.name)
        self.cache_dir = self.root / "cache"
        self.static_dir = self.root / "static"
        self.static_dir.mkdir(parents=True, exist_ok=True)
        (self.static_dir / "index.html").write_text(
            "<!doctype html><html><body><script src='/static/ui.js'></script></body></html>",
            encoding="utf-8",
        )
        (self.static_dir / "ui.js").write_text("console.log('ready');", encoding="utf-8")
        (self.static_dir / "style.css").write_text("body { margin: 0; }", encoding="utf-8")

        self.nc_server = _LocalMockNextcloudServer()
        await self.nc_server.start()

        self.db = FakeDatabase()
        self.admin_password = "strong-password-123"
        self.db.ensure_admin_user("admin", hash_password(self.admin_password))

        self.config = AppConfig(
            database_host="127.0.0.1",
            database_port=5432,
            database_name="w2fu",
            database_user="w2fu_app",
            database_password="db-secret-value",
            nextcloud_url=self.nc_server.base_url,
            nextcloud_username="ncuser",
            nextcloud_app_password="nc-super-secret-app-password",
            nextcloud_tax_path="/Taxes",
            nextcloud_sync_interval_seconds=300,
            cache_dir=str(self.cache_dir),
            listen_host="127.0.0.1",
            listen_port=8080,
            session_ttl_hours=12,
            secure_cookies=False,
            llm_fallback_enabled=False,
            ollama_base_url="http://127.0.0.1:11434",
            llm_fallback_model="qwen2.5:7b",
            app_origin="http://127.0.0.1:8080",
        )
        self.pdf_cache = SafePdfCache(self.cache_dir)
        self.nc_client = NextcloudWebDavClient(
            self.config.nextcloud_url,
            self.config.nextcloud_username,
            self.config.nextcloud_app_password,
            self.config.nextcloud_tax_path,
        )
        self.sync_service = SyncService(
            self.db,
            self.nc_client,
            self.pdf_cache,
            nextcloud_app_password_for_redaction=self.config.nextcloud_app_password,
        )

    async def asyncTearDown(self) -> None:
        await self.nc_server.stop()
        self._tmpdir.cleanup()

    async def _make_client(
        self,
        *,
        config: AppConfig | None = None,
        static_dir: Path | None = None,
        start_background_sync: bool = False,
        login_rate_limiter: SlidingWindowRateLimiter | None = None,
        api_rate_limiter: SlidingWindowRateLimiter | None = None,
    ) -> TestClient:
        app = create_app(
            config or self.config,
            self.db,
            self.sync_service,
            self.pdf_cache,
            self.nc_client,
            static_dir=static_dir or self.static_dir,
            start_background_sync=start_background_sync,
            login_rate_limiter=login_rate_limiter,
            api_rate_limiter=api_rate_limiter,
        )
        server = TestServer(app, host="127.0.0.1")
        client = TestClient(server)
        await client.start_server()
        self.addAsyncCleanup(client.close)
        return client

    def _assert_security_headers(self, resp: aiohttp.ClientResponse, *, is_api: bool) -> None:
        for header, expected in SECURITY_HEADERS.items():
            self.assertEqual(resp.headers.get(header), expected)
        self.assertIsNone(resp.headers.get("Access-Control-Allow-Origin"))
        if is_api:
            self.assertEqual(resp.headers.get("Cache-Control"), "no-store")

    async def _login(self, client: TestClient, username: str = "admin", password: str | None = None) -> str:
        resp = await client.post(
            "/api/auth/login",
            json={"username": username, "password": password or self.admin_password},
        )
        self.assertEqual(resp.status, 200)
        body = await resp.json()
        return body["csrf_token"]

    async def test_auth_csrf_headers_and_pii_masking(self) -> None:
        pdf_bytes = make_text_pdf_bytes("Employee SSN 123-45-6789 Gross $12,345.67 Acct 987654321012")
        self.nc_server.files["/Taxes/2026/paystub.pdf"] = ('"e1"', pdf_bytes)

        client = await self._make_client()

        # 1. Health endpoint works unauthenticated and includes security headers
        r = await client.get("/api/health", headers={"Origin": "https://evil.example"})
        self.assertEqual(r.status, 200)
        self.assertEqual(await r.json(), {"status": "ok"})
        self._assert_security_headers(r, is_api=True)

        # 2. Protected endpoints reject unauthenticated requests with 401
        for method, path in (
            ("GET", "/api/auth/me"),
            ("GET", "/api/config/nextcloud"),
            ("GET", "/api/documents"),
            ("POST", "/api/sync"),
            ("POST", "/api/auth/logout"),
            ("GET", "/api/unknown"),
        ):
            unauth = await client.request(method, path)
            self.assertEqual(unauth.status, 401, f"Expected 401 for {method} {path}")
            self._assert_security_headers(unauth, is_api=True)

        # 3. Disallowed methods rejected with 405, Allow: GET, POST, and security headers
        for bad_method in ("PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE"):
            bad_resp = await client.request(bad_method, "/api/documents")
            self.assertEqual(bad_resp.status, 405, f"Expected 405 for {bad_method}")
            self.assertEqual(bad_resp.headers.get("Allow"), "GET, POST")
            self._assert_security_headers(bad_resp, is_api=True)

        # 4. Login sets HttpOnly + SameSite=Strict cookie; POST without CSRF fails 403
        login_r = await client.post(
            "/api/auth/login",
            json={"username": "admin", "password": self.admin_password},
        )
        self.assertEqual(login_r.status, 200)
        self._assert_security_headers(login_r, is_api=True)
        set_cookies = login_r.headers.getall("Set-Cookie")
        self.assertEqual(len(set_cookies), 1)
        cookie_hdr = set_cookies[0]
        self.assertIn("HttpOnly", cookie_hdr)
        self.assertIn("SameSite=Strict", cookie_hdr)
        self.assertIn("Path=/", cookie_hdr)
        self.assertIn("Max-Age=43200", cookie_hdr)
        self.assertNotIn("Domain=", cookie_hdr)

        csrf = (await login_r.json())["csrf_token"]
        self.assertEqual((await client.post("/api/sync")).status, 403)
        self.assertEqual(
            (await client.post("/api/sync", headers={"X-CSRF-Token": "wrong-token"})).status,
            403,
        )

        sync_r = await client.post("/api/sync", headers={"X-CSRF-Token": csrf})
        self.assertEqual(sync_r.status, 200)
        sync_body = await sync_r.json()
        self.assertEqual(sync_body["added"], 1)

        docs_r = await client.get("/api/documents")
        self.assertEqual(docs_r.status, 200)
        docs = (await docs_r.json())["documents"]
        self.assertEqual(len(docs), 1)
        doc_id = docs[0]["id"]

        # Inject a table with SSN onto page 1 so we verify mask_pii_in_tables too
        self.db.document_pages[doc_id][0]["tables_json"] = [
            [["SSN", "123-45-6789"], ["Amount", "$12,345.67"], ["Empty", None]]
        ]

        # 5. Document detail masks SSN/account by default; reveal=1 unmasks; download sets attachment + nosniff
        doc_r = await client.get(f"/api/documents/{doc_id}")
        self.assertEqual(doc_r.status, 200)
        self._assert_security_headers(doc_r, is_api=True)
        body = await doc_r.json()
        self.assertTrue(body["masked"])
        self.assertNotIn("123-45-6789", body["pages"][0]["raw_text"])
        self.assertIn("***-**-6789", body["pages"][0]["raw_text"])
        self.assertIn("$12,345.67", body["pages"][0]["raw_text"])
        self.assertNotIn("987654321012", body["pages"][0]["raw_text"])
        self.assertIn("****1012", body["pages"][0]["raw_text"])
        self.assertEqual(body["pages"][0]["tables_json"][0][0][1], "***-**-6789")
        self.assertIsNone(body["pages"][0]["tables_json"][0][2][1])

        unmasked_r = await client.get(f"/api/documents/{doc_id}?reveal=1")
        self.assertEqual(unmasked_r.status, 200)
        unmasked_body = await unmasked_r.json()
        self.assertFalse(unmasked_body["masked"])
        self.assertIn("123-45-6789", unmasked_body["pages"][0]["raw_text"])
        self.assertEqual(unmasked_body["pages"][0]["tables_json"][0][0][1], "123-45-6789")

        dl_r = await client.get(f"/api/documents/{doc_id}/download")
        self.assertEqual(dl_r.status, 200)
        self.assertEqual(dl_r.headers.get("Content-Type"), "application/pdf")
        self.assertIn("attachment", dl_r.headers.get("Content-Disposition", ""))
        self.assertIn('filename="paystub.pdf"', dl_r.headers.get("Content-Disposition", ""))
        self._assert_security_headers(dl_r, is_api=True)
        self.assertEqual(await dl_r.read(), pdf_bytes)

        # 6. Logout invalidates session so subsequent /api/auth/me returns 401
        logout_r = await client.post("/api/auth/logout", headers={"X-CSRF-Token": csrf})
        self.assertEqual(logout_r.status, 200)
        self.assertIn("Max-Age=0", logout_r.headers.get("Set-Cookie", ""))
        self.assertEqual((await client.get("/api/auth/me")).status, 401)

    async def test_secure_cookie_uses_host_prefix_and_raw_token_not_stored_in_db(self) -> None:
        prod_config = AppConfig(
            database_host=self.config.database_host,
            database_port=self.config.database_port,
            database_name=self.config.database_name,
            database_user=self.config.database_user,
            database_password=self.config.database_password,
            nextcloud_url=self.config.nextcloud_url,
            nextcloud_username=self.config.nextcloud_username,
            nextcloud_app_password=self.config.nextcloud_app_password,
            nextcloud_tax_path=self.config.nextcloud_tax_path,
            cache_dir=self.config.cache_dir,
            secure_cookies=True,
            app_origin="https://w2fu.example.com",
        )
        client = await self._make_client(config=prod_config)
        login_r = await client.post(
            "/api/auth/login",
            json={"username": "admin", "password": self.admin_password},
        )
        self.assertEqual(login_r.status, 200)
        cookie_hdr = login_r.headers.get("Set-Cookie", "")
        self.assertTrue(cookie_hdr.startswith("__Host-w2fu_session="))
        self.assertIn("; Secure", cookie_hdr)
        self.assertIn("; HttpOnly", cookie_hdr)
        self.assertIn("; SameSite=Strict", cookie_hdr)
        self.assertIn("; Path=/", cookie_hdr)
        self.assertNotIn("Domain=", cookie_hdr)

        raw_token = cookie_hdr.split("=", 1)[1].split(";", 1)[0]
        self.assertNotIn(raw_token, self.db.sessions)
        self.assertIn(hash_token(raw_token), self.db.sessions)

    async def test_session_expiry_and_logout_revokes_all_user_sessions(self) -> None:
        client1 = await self._make_client()
        client2 = TestClient(client1.server)
        await client2.start_server()
        self.addAsyncCleanup(client2.close)

        csrf1 = await self._login(client1)
        await self._login(client2)
        self.assertEqual((await client2.get("/api/auth/me")).status, 200)

        # Logout on client1 invalidates ALL sessions for this user
        self.assertEqual(
            (await client1.post("/api/auth/logout", headers={"X-CSRF-Token": csrf1})).status,
            200,
        )
        self.assertEqual((await client1.get("/api/auth/me")).status, 401)
        self.assertEqual((await client2.get("/api/auth/me")).status, 401)

        # Expired session directly in DB is rejected
        await self._login(client1)
        for sess in self.db.sessions.values():
            sess["expires_at"] = datetime.now(timezone.utc) - timedelta(seconds=1)
        self.assertEqual((await client1.get("/api/auth/me")).status, 401)

    async def test_origin_check_rejects_cross_origin_post(self) -> None:
        client = await self._make_client()
        cross_login = await client.post(
            "/api/auth/login",
            json={"username": "admin", "password": self.admin_password},
            headers={"Origin": "https://attacker.example"},
        )
        self.assertEqual(cross_login.status, 403)

        csrf = await self._login(client)
        host = f"127.0.0.1:{client.server.port}"
        bad_post = await client.post(
            "/api/sync",
            headers={"X-CSRF-Token": csrf, "Origin": "https://attacker.example"},
        )
        self.assertEqual(bad_post.status, 403)

        null_origin_post = await client.post(
            "/api/sync",
            headers={"X-CSRF-Token": csrf, "Origin": "null"},
        )
        self.assertEqual(null_origin_post.status, 403)

        same_origin_post = await client.post(
            "/api/sync",
            headers={"X-CSRF-Token": csrf, "Origin": f"http://{host}"},
        )
        self.assertEqual(same_origin_post.status, 200)

    async def test_rate_limiting_enforced_on_login_and_api(self) -> None:
        client = await self._make_client(
            login_rate_limiter=SlidingWindowRateLimiter(3, 60),
            api_rate_limiter=SlidingWindowRateLimiter(6, 60),
        )
        # 3 failed login attempts allowed (returning 401), 4th returns 429
        for _ in range(3):
            r = await client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "wrong-password-123"},
            )
            self.assertEqual(r.status, 401)
        r4 = await client.post(
            "/api/auth/login",
            json={"username": "admin", "password": self.admin_password},
        )
        self.assertEqual(r4.status, 429)
        self._assert_security_headers(r4, is_api=True)

        # Remaining 2 general API calls succeed, 7th total hits general /api/* limit
        self.assertEqual((await client.get("/api/health")).status, 200)
        self.assertEqual((await client.get("/api/health")).status, 200)
        r_api_limit = await client.get("/api/health")
        self.assertEqual(r_api_limit.status, 429)
        self._assert_security_headers(r_api_limit, is_api=True)

    async def test_config_nextcloud_never_exposes_credentials(self) -> None:
        client = await self._make_client()
        csrf = await self._login(client)
        await client.post("/api/sync", headers={"X-CSRF-Token": csrf})

        r = await client.get("/api/config/nextcloud")
        self.assertEqual(r.status, 200)
        raw_text = await r.text()
        self.assertNotIn("nc-super-secret-app-password", raw_text)
        self.assertNotIn("db-secret-value", raw_text)
        body = await r.json()
        self.assertEqual(body["nextcloud_url"], self.config.nextcloud_url)
        self.assertEqual(body["nextcloud_tax_path"], "/Taxes")
        self.assertEqual(body["sync_interval_seconds"], 300)
        self.assertFalse(body["llm_fallback_enabled"])
        self.assertEqual(body["llm_fallback_model"], "qwen2.5:7b")
        self.assertIsNotNone(body["latest_sync_run"])
        self.assertEqual(body["latest_sync_run"]["status"], "success")

    async def test_upload_validation_size_limit_reextract_and_tax_year(self) -> None:
        client = await self._make_client()
        csrf = await self._login(client)
        pdf_bytes = make_text_pdf_bytes("W-2 Wage Statement 2026")

        # Valid multipart upload
        form = FormData()
        form.add_field("tax_year", "2026")
        form.add_field(
            "file",
            pdf_bytes,
            filename="w2_2026.pdf",
            content_type="application/pdf",
        )
        up_r = await client.post("/api/documents/upload", data=form, headers={"X-CSRF-Token": csrf})
        self.assertEqual(up_r.status, 200)
        up_body = await up_r.json()
        doc_id = up_body["id"]
        self.assertEqual(up_body["tax_year"], 2026)
        self.assertEqual(len(self.nc_server.uploaded), 1)

        # Reject spoofed PDF content
        bad_form = FormData()
        bad_form.add_field("tax_year", "2026")
        bad_form.add_field("file", b"<html>not a pdf</html>", filename="evil.pdf", content_type="application/pdf")
        bad_r = await client.post("/api/documents/upload", data=bad_form, headers={"X-CSRF-Token": csrf})
        self.assertEqual(bad_r.status, 400)

        # Reject oversized PDF (> MAX_PDF_BYTES) with 413
        big_form = FormData()
        big_form.add_field("tax_year", "2026")
        big_form.add_field(
            "file",
            io.BytesIO(b"%PDF-1.4\n" + (b"0" * MAX_PDF_BYTES)),
            filename="huge.pdf",
            content_type="application/pdf",
        )
        big_r = await client.post("/api/documents/upload", data=big_form, headers={"X-CSRF-Token": csrf})
        self.assertEqual(big_r.status, 413)
        self._assert_security_headers(big_r, is_api=True)

        # Update tax year (valid, invalid bool/range, nullable clear)
        yr_r = await client.post(
            f"/api/documents/{doc_id}/tax-year",
            json={"tax_year": 2025},
            headers={"X-CSRF-Token": csrf},
        )
        self.assertEqual(yr_r.status, 200)
        self.assertEqual((await yr_r.json())["document"]["tax_year"], 2025)

        for bad_payload in ({"tax_year": 1800}, {"tax_year": True}, {"tax_year": "2025"}, {}):
            bad_yr = await client.post(
                f"/api/documents/{doc_id}/tax-year",
                json=bad_payload,
                headers={"X-CSRF-Token": csrf},
            )
            self.assertEqual(bad_yr.status, 400)

        clear_yr = await client.post(
            f"/api/documents/{doc_id}/tax-year",
            json={"tax_year": None},
            headers={"X-CSRF-Token": csrf},
        )
        self.assertEqual(clear_yr.status, 200)
        self.assertIsNone((await clear_yr.json())["document"]["tax_year"])

        # Restore tax year for filtered list assertions
        await client.post(
            f"/api/documents/{doc_id}/tax-year",
            json={"tax_year": 2025},
            headers={"X-CSRF-Token": csrf},
        )

        # Re-extract
        re_r = await client.post(
            f"/api/documents/{doc_id}/reextract",
            headers={"X-CSRF-Token": csrf},
        )
        self.assertEqual(re_r.status, 200)
        self.assertEqual((await re_r.json())["document"]["extraction_status"], "extracted")

        # Invalid/unknown document IDs
        self.assertEqual((await client.get("/api/documents/not-a-uuid")).status, 400)
        missing_id = str(uuid.uuid4())
        self.assertEqual((await client.get(f"/api/documents/{missing_id}")).status, 404)
        self.assertEqual((await client.get(f"/api/documents/{missing_id}/download")).status, 404)
        self.assertEqual(
            (await client.post(f"/api/documents/{missing_id}/reextract", headers={"X-CSRF-Token": csrf})).status,
            404,
        )
        # POST to GET-only route with valid auth+CSRF returns 405
        self.assertEqual(
            (await client.post("/api/health", headers={"X-CSRF-Token": csrf})).status,
            405,
        )

        # Filter listing
        list_2025 = await client.get("/api/documents?tax_year=2025")
        self.assertEqual(len((await list_2025.json())["documents"]), 1)
        list_2026 = await client.get("/api/documents?tax_year=2026")
        self.assertEqual(len((await list_2026.json())["documents"]), 0)
        self.assertEqual((await client.get("/api/documents?tax_year=invalid")).status, 400)

    async def test_download_sanitizes_unsafe_content_disposition_filename(self) -> None:
        pdf_bytes = make_text_pdf_bytes("Simple statement")
        cache_name = self.pdf_cache.store(pdf_bytes)
        doc = self.db.upsert_document(
            {
                "sha256": "f" * 64,
                "original_filename": 'bad"\r\n;name/../x.pdf',
                "cache_filename": cache_name,
                "size_bytes": len(pdf_bytes),
                "tax_year": 2026,
                "folder_path": "/2026",
                "source": "ui_upload",
            }
        )
        client = await self._make_client()
        await self._login(client)
        dl_r = await client.get(f"/api/documents/{doc['id']}/download")
        self.assertEqual(dl_r.status, 200)
        cd = dl_r.headers.get("Content-Disposition", "")
        self.assertTrue(cd.startswith('attachment; filename="'))
        self.assertNotIn("\r", cd)
        self.assertNotIn("\n", cd)
        self.assertTrue(cd.endswith('.pdf"'))

    async def test_static_serving_and_traversal_boundary(self) -> None:
        outside_secret = self.root / "secret.txt"
        outside_secret.write_text("TOP-SECRET-KEY", encoding="utf-8")
        symlink_path = self.static_dir / "leak.txt"
        os.symlink(outside_secret, symlink_path)

        client = await self._make_client()

        root_r = await client.get("/")
        self.assertEqual(root_r.status, 200)
        self.assertIn("text/html", root_r.headers.get("Content-Type", ""))
        self._assert_security_headers(root_r, is_api=False)

        js_r = await client.get("/static/ui.js")
        self.assertEqual(js_r.status, 200)
        self.assertIn("javascript", js_r.headers.get("Content-Type", ""))
        self._assert_security_headers(js_r, is_api=False)

        favicon_r = await client.get("/favicon.ico")
        self.assertEqual(favicon_r.status, 204)
        self.assertEqual(await favicon_r.read(), b"")
        self._assert_security_headers(favicon_r, is_api=False)

        for escape_path in (
            "/static/../secret.txt",
            "/static/%2e%2e/secret.txt",
            "/static/leak.txt",
            "/static/missing.js",
        ):
            r = await client.get(escape_path)
            self.assertEqual(r.status, 404, f"Expected 404 for {escape_path}")
            self._assert_security_headers(r, is_api=False)

        # Missing index.html returns 404 safely
        empty_static = self.root / "empty_static"
        empty_static.mkdir()
        client2 = await self._make_client(static_dir=empty_static)
        missing_root = await client2.get("/")
        self.assertEqual(missing_root.status, 404)
        self._assert_security_headers(missing_root, is_api=False)

    async def test_unexpected_exception_returns_generic_500_without_leaking_details(self) -> None:
        client = await self._make_client()
        await self._login(client)
        self.db.raise_on_list = RuntimeError("SELECT * FROM secret_table password=supersecret")
        with self.assertLogs("src.webapp", level="ERROR") as captured:
            resp = await client.get("/api/documents")
        self.assertEqual(resp.status, 500)
        self._assert_security_headers(resp, is_api=True)
        text = await resp.text()
        self.assertNotIn("SELECT", text)
        self.assertNotIn("supersecret", text)
        self.assertNotIn("Traceback", text)
        self.assertEqual(await resp.json(), {"error": "Internal server error"})
        self.assertTrue(captured.output)

    async def test_psycopg_error_and_encoded_credentials_never_leaked_in_logs(self) -> None:
        special_cfg = AppConfig(
            database_host="127.0.0.1",
            database_port=5432,
            database_name="w2fu",
            database_user="w2fu_app",
            database_password="db/p@ss:word?secret#1",
            nextcloud_url=self.nc_server.base_url,
            nextcloud_username="ncuser",
            nextcloud_app_password="nc+app/pw?secret=2",
            nextcloud_tax_path="/Taxes",
            cache_dir=str(self.cache_dir),
            secure_cookies=False,
            admin_username="admin",
            admin_password="admin/pw+secret#3",
            app_origin="http://127.0.0.1:8080",
        )
        client = await self._make_client(config=special_cfg)
        await self._login(client)

        # 1. psycopg.Error containing SQL query & DSN must neither appear in HTTP 500 nor in logs
        self.db.raise_on_list = psycopg.OperationalError(
            f'connection failed for {special_cfg.database_dsn} DETAIL: syntax error near "SELECT * FROM users"'
        )
        with self.assertLogs("src.webapp", level="ERROR") as sql_logs:
            resp = await client.get("/api/documents")
        self.assertEqual(resp.status, 500)
        self._assert_security_headers(resp, is_api=True)
        self.assertEqual(await resp.json(), {"error": "Internal server error"})
        joined_sql_logs = "\n".join(sql_logs.output)
        self.assertIn("OperationalError", joined_sql_logs)
        self.assertIn("GET /api/documents", joined_sql_logs)
        for forbidden in (
            "SELECT * FROM users",
            "syntax error",
            special_cfg.database_dsn,
            special_cfg.database_password,
            quote_plus(special_cfg.database_password),
            quote(special_cfg.database_password, safe=""),
        ):
            self.assertNotIn(forbidden, joined_sql_logs)

        # 2. Non-SQL exception carrying raw, URL-encoded, and Base64 credentials must be redacted in logs
        nc_basic_b64 = base64.b64encode(
            f"{special_cfg.nextcloud_username}:{special_cfg.nextcloud_app_password}".encode("utf-8")
        ).decode("ascii")
        db_pw_b64 = base64.b64encode(special_cfg.database_password.encode("utf-8")).decode("ascii")
        nc_pw_b64 = base64.b64encode(special_cfg.nextcloud_app_password.encode("utf-8")).decode("ascii")
        admin_pw_b64 = base64.b64encode((special_cfg.admin_password or "").encode("utf-8")).decode("ascii")
        admin_pw_q = quote(special_cfg.admin_password or "", safe="")
        nc_pw_qp = quote_plus(special_cfg.nextcloud_app_password)

        self.db.raise_on_list = RuntimeError(
            f"dsn={special_cfg.database_dsn} "
            f"nc_qp={nc_pw_qp} "
            f"admin_q={admin_pw_q} "
            f"basic={nc_basic_b64} "
            f"b64s={db_pw_b64},{nc_pw_b64},{admin_pw_b64}"
        )
        with self.assertLogs("src.webapp", level="ERROR") as enc_logs:
            resp2 = await client.get("/api/documents")
        self.assertEqual(resp2.status, 500)
        self.assertEqual(await resp2.json(), {"error": "Internal server error"})
        joined_enc_logs = "\n".join(enc_logs.output)
        for secret_variant in (
            special_cfg.database_dsn,
            special_cfg.database_password,
            quote_plus(special_cfg.database_password),
            quote(special_cfg.database_password, safe=""),
            special_cfg.nextcloud_app_password,
            nc_pw_qp,
            quote(special_cfg.nextcloud_app_password, safe=""),
            special_cfg.admin_password or "",
            admin_pw_q,
            quote_plus(special_cfg.admin_password or ""),
            nc_basic_b64,
            db_pw_b64,
            nc_pw_b64,
            admin_pw_b64,
        ):
            self.assertNotIn(secret_variant, joined_enc_logs)
        self.assertIn("[REDACTED]", joined_enc_logs)

    async def test_background_sync_starts_and_stops_cleanly(self) -> None:
        pdf_bytes = make_text_pdf_bytes("Background sync doc")
        self.nc_server.files["/Taxes/2026/bg.pdf"] = ('"bg1"', pdf_bytes)
        client = await self._make_client(start_background_sync=True)
        # Allow background loop to execute its initial sync pass
        for _ in range(40):
            if len(self.db.documents) == 1:
                break
            await asyncio.sleep(0.025)
        self.assertEqual(len(self.db.documents), 1)

    async def test_sync_failure_returns_502_without_leaking_credentials(self) -> None:
        await self.nc_server.stop()
        client = await self._make_client()
        csrf = await self._login(client)
        resp = await client.post("/api/sync", headers={"X-CSRF-Token": csrf})
        self.assertEqual(resp.status, 502)
        self._assert_security_headers(resp, is_api=True)
        raw = await resp.text()
        self.assertNotIn("nc-super-secret-app-password", raw)
        body = await resp.json()
        self.assertEqual(body["status"], "error")

    async def test_raw_unnormalized_static_traversal_returns_404(self) -> None:
        outside_secret = self.root / "secret.txt"
        outside_secret.write_text("TOP-SECRET-KEY", encoding="utf-8")
        client = await self._make_client()

        reader, writer = await asyncio.open_connection("127.0.0.1", client.server.port)
        try:
            req = (
                f"GET /static/../secret.txt HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{client.server.port}\r\n"
                f"Connection: close\r\n\r\n"
            ).encode("ascii")
            writer.write(req)
            await writer.drain()
            raw_resp = await reader.read()
        finally:
            writer.close()
            await writer.wait_closed()

        self.assertTrue(raw_resp.startswith(b"HTTP/1.1 404"))
        self.assertNotIn(b"TOP-SECRET-KEY", raw_resp)

    async def test_corrupt_upload_rejected_400_without_touching_nextcloud_and_cleanup_closes_db(
        self,
    ) -> None:
        from unittest.mock import MagicMock

        db_close_spy = MagicMock()
        self.db.close = db_close_spy  # type: ignore[attr-defined]

        client = await self._make_client()
        csrf = await self._login(client)

        bad_form = FormData()
        bad_form.add_field("tax_year", "2026")
        bad_form.add_field(
            "file",
            b"%PDF-1.4\nnot-a-valid-xref",
            filename="corrupt.pdf",
            content_type="application/pdf",
        )
        bad_r = await client.post(
            "/api/documents/upload",
            data=bad_form,
            headers={"X-CSRF-Token": csrf},
        )
        self.assertEqual(bad_r.status, 400)
        self.assertEqual(self.nc_server.uploaded, [])

        await client.close()
        db_close_spy.assert_called_once()


class WebAppMainEntrypointTests(unittest.TestCase):
    def test_main_enforces_admin_password_policy_and_wires_app(self) -> None:
        from unittest.mock import MagicMock, patch
        import src.webapp as webapp_mod

        with tempfile.TemporaryDirectory() as tmpdir:
            weak_cfg = AppConfig(
                database_host="127.0.0.1",
                database_port=5432,
                database_name="w2fu",
                database_user="w2fu_app",
                database_password="db-secret-value",
                nextcloud_url="https://nextcloud.example.com",
                nextcloud_username="ncuser",
                nextcloud_app_password="nc-secret-password",
                nextcloud_tax_path="/Taxes",
                cache_dir=tmpdir,
                admin_username="admin",
                admin_password="short",
            )
            with (
                patch.object(webapp_mod, "load_config", return_value=weak_cfg),
                patch.object(webapp_mod, "Database", return_value=MagicMock()),
                patch.object(webapp_mod.logging, "basicConfig"),
                patch.object(webapp_mod.web, "run_app") as mock_run_app,
            ):
                with self.assertRaises(ValueError):
                    webapp_mod.main()
                mock_run_app.assert_not_called()

            strong_cfg = AppConfig(
                database_host="127.0.0.1",
                database_port=5432,
                database_name="w2fu",
                database_user="w2fu_app",
                database_password="db-secret-value",
                nextcloud_url="https://nextcloud.example.com",
                nextcloud_username="ncuser",
                nextcloud_app_password="nc-secret-password",
                nextcloud_tax_path="/Taxes",
                cache_dir=tmpdir,
                listen_host="127.0.0.1",
                listen_port=8089,
                admin_username="admin",
                admin_password="strong-admin-password-123",
            )
            mock_db = MagicMock()
            with (
                patch.object(webapp_mod, "load_config", return_value=strong_cfg),
                patch.object(webapp_mod, "Database", return_value=mock_db),
                patch.object(webapp_mod.logging, "basicConfig"),
                patch.object(webapp_mod.web, "run_app") as mock_run_app,
            ):
                webapp_mod.main()
                mock_db.ensure_admin_user.assert_called_once()
                seeded_user, seeded_hash = mock_db.ensure_admin_user.call_args.args
                self.assertEqual(seeded_user, "admin")
                self.assertTrue(seeded_hash.startswith("$argon2id$"))
                mock_run_app.assert_called_once()
                run_args, run_kwargs = mock_run_app.call_args
                self.assertEqual(len(run_args[0].on_startup), 2)
                self.assertEqual(len(run_args[0].on_cleanup), 3)
                self.assertEqual(run_kwargs["host"], "127.0.0.1")
                self.assertEqual(run_kwargs["port"], 8089)


if __name__ == "__main__":
    unittest.main()
