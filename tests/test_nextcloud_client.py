import asyncio
import base64
from html import escape
import unittest
from aiohttp import web

from src.nextcloud_client import (
    NextcloudConflictError,
    NextcloudError,
    NextcloudWebDavClient,
    RemotePdfEntry,
    _sanitize_error_text,
    infer_tax_year_from_path,
    parse_propfind_xml,
)
from src.pdf_inspector import MAX_PDF_BYTES


def sample_nextcloud_propfind_xml(
    items: list[tuple[str, str, str, str]],
    *,
    include_root_collection: bool = False,
    root_href: str = "/remote.php/dav/files/alice/Taxes/",
) -> bytes:
    responses: list[str] = []
    if include_root_collection:
        responses.append(
            f"""
            <d:response>
              <d:href>{escape(root_href)}</d:href>
              <d:propstat>
                <d:prop>
                  <d:resourcetype><d:collection/></d:resourcetype>
                  <d:getetag>"root-etag"</d:getetag>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
            """
        )

    for href, etag, size, content_type in items:
        responses.append(
            f"""
            <d:response>
              <d:href>{escape(href)}</d:href>
              <d:propstat>
                <d:prop>
                  <d:getetag>{escape(etag)}</d:getetag>
                  <d:getcontentlength>{escape(size)}</d:getcontentlength>
                  <d:getcontenttype>{escape(content_type)}</d:getcontenttype>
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
        + "".join(responses)
        + "</d:multistatus>"
    )
    return xml.encode("utf-8")


class _MockWebDavServer:
    def __init__(self) -> None:
        self.requests: list[tuple[str, str, dict[str, str], bytes]] = []
        self.nextcloud_xml: bytes = b""
        self.pdf_blobs: dict[str, bytes] = {}
        self.existing_dirs: set[str] = set()
        self.force_status: int | None = None
        self.force_body: bytes = b""
        self.force_headers: dict[str, str] = {}
        self.stream_oversize: bool = False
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
        self.requests.append(
            (request.method, request.path, dict(request.headers), body)
        )

        if self.force_status is not None:
            return web.Response(
                status=self.force_status,
                body=self.force_body,
                headers=self.force_headers,
            )

        if request.method == "PROPFIND":
            return web.Response(
                status=207,
                body=self.nextcloud_xml,
                content_type="application/xml",
            )

        if request.method == "MKCOL":
            if request.path in self.existing_dirs:
                return web.Response(status=405)
            self.existing_dirs.add(request.path)
            return web.Response(status=201)

        if request.method == "PUT":
            if request.headers.get("If-None-Match") == "*" and request.path in self.pdf_blobs:
                return web.Response(status=412)
            self.pdf_blobs[request.path] = body
            return web.Response(status=201, headers={"ETag": '"uploaded-etag"'})

        if request.method == "GET":
            if self.stream_oversize:
                resp = web.StreamResponse(status=200)
                await resp.prepare(request)
                chunk = b"A" * (1024 * 1024)
                for _ in range((MAX_PDF_BYTES // (1024 * 1024)) + 2):
                    await resp.write(chunk)
                await resp.write_eof()
                return resp
            blob = self.pdf_blobs.get(request.path)
            if blob is None:
                return web.Response(status=404)
            return web.Response(
                status=200, body=blob, content_type="application/pdf"
            )

        return web.Response(status=405)


class NextcloudClientTests(unittest.IsolatedAsyncioTestCase):
    def test_infer_tax_year_from_path(self):
        self.assertEqual(infer_tax_year_from_path("/2026/payslips/jan.pdf"), 2026)
        self.assertEqual(infer_tax_year_from_path("2025/1099.pdf"), 2025)
        self.assertEqual(infer_tax_year_from_path("archive/2024/w2.pdf"), 2024)
        self.assertEqual(infer_tax_year_from_path("FY2023/brokerage/1099b.pdf"), 2023)
        self.assertIsNone(infer_tax_year_from_path("1999/old.pdf"))
        self.assertIsNone(infer_tax_year_from_path("2100/future.pdf"))
        self.assertIsNone(infer_tax_year_from_path("root.pdf"))
        self.assertIsNone(infer_tax_year_from_path("misc/2026-w2.pdf"))

    def test_propfind_parses_year_subfolders_and_filters_pdfs(self):
        xml = sample_nextcloud_propfind_xml(
            [
                (
                    "/remote.php/dav/files/alice/Taxes/2026/payslips/jan.pdf",
                    '"etag1"',
                    "1024",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice/Taxes/2025/1099.pdf",
                    '"etag2"',
                    "2048",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice/Taxes/2026/notes.txt",
                    '"etag3"',
                    "100",
                    "text/plain",
                ),
            ],
            include_root_collection=True,
        )
        entries = parse_propfind_xml(xml, "/remote.php/dav/files/alice", "/Taxes")
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0].tax_year, 2026)
        self.assertEqual(entries[0].relative_path, "2026/payslips/jan.pdf")
        self.assertEqual(entries[0].full_path, "/Taxes/2026/payslips/jan.pdf")
        self.assertEqual(entries[0].filename, "jan.pdf")
        self.assertEqual(entries[0].etag, '"etag1"')
        self.assertEqual(entries[0].size_bytes, 1024)
        self.assertEqual(entries[0].folder_path, "/2026/payslips")
        self.assertEqual(entries[1].tax_year, 2025)
        self.assertEqual(entries[1].folder_path, "/2025")

    def test_propfind_handles_root_tax_path_and_url_encoded_names(self):
        xml = sample_nextcloud_propfind_xml(
            [
                (
                    "/remote.php/dav/files/alice/2026/My%20Paystub.pdf",
                    '"etag-space"',
                    "512",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice/standalone.pdf",
                    '"etag-root"',
                    "256",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice-other/evil.pdf",
                    '"etag-evil"',
                    "100",
                    "application/pdf",
                ),
            ],
            include_root_collection=True,
            root_href="/remote.php/dav/files/alice/",
        )
        entries = parse_propfind_xml(xml, "/remote.php/dav/files/alice", "/")
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0].relative_path, "2026/My Paystub.pdf")
        self.assertEqual(entries[0].full_path, "/2026/My Paystub.pdf")
        self.assertEqual(entries[0].filename, "My Paystub.pdf")
        self.assertEqual(entries[0].tax_year, 2026)
        self.assertEqual(entries[0].folder_path, "/2026")
        self.assertEqual(entries[1].relative_path, "standalone.pdf")
        self.assertEqual(entries[1].full_path, "/standalone.pdf")
        self.assertIsNone(entries[1].tax_year)
        self.assertEqual(entries[1].folder_path, "/")

    def test_propfind_rejects_xxe_and_path_traversal(self):
        xxe_xml = (
            b'<?xml version="1.0"?>'
            b'<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'
            b'<d:multistatus xmlns:d="DAV:">'
            b"<d:response><d:href>&xxe;</d:href></d:response>"
            b"</d:multistatus>"
        )
        with self.assertRaises(NextcloudError):
            parse_propfind_xml(xxe_xml, "/remote.php/dav/files/alice", "/Taxes")

        dtd_xml = (
            b'<?xml version="1.0"?>'
            b"<!DOCTYPE foo>"
            b'<d:multistatus xmlns:d="DAV:"></d:multistatus>'
        )
        with self.assertRaises(NextcloudError):
            parse_propfind_xml(dtd_xml, "/remote.php/dav/files/alice", "/Taxes")

        with self.assertRaises(NextcloudError):
            parse_propfind_xml(b"<not-valid-xml", "/remote.php/dav/files/alice", "/Taxes")

        with self.assertRaises(NextcloudError):
            parse_propfind_xml(
                b'<?xml version="1.0"?><d:error xmlns:d="DAV:"/>',
                "/remote.php/dav/files/alice",
                "/Taxes",
            )

        traversal_xml = sample_nextcloud_propfind_xml(
            [
                (
                    "/remote.php/dav/files/alice/Taxes/../../etc/secret.pdf",
                    '"e1"',
                    "100",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice/Taxes-other/evil.pdf",
                    '"e2"',
                    "100",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice/Taxes/%2e%2e/evil.pdf",
                    '"e3"',
                    "100",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice/Taxes/2026%5cevil.pdf",
                    '"e4"',
                    "100",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice/Taxes/2026/null%00.pdf",
                    '"e5"',
                    "100",
                    "application/pdf",
                ),
            ]
        )
        entries = parse_propfind_xml(traversal_xml, "/remote.php/dav/files/alice", "/Taxes")
        self.assertEqual(entries, [])

    async def test_list_pdfs_and_test_connection_against_local_server(self):
        server = _MockWebDavServer()
        server.nextcloud_xml = sample_nextcloud_propfind_xml(
            [
                (
                    "/remote.php/dav/files/alice/Taxes/2026/w2.pdf",
                    '"etag-w2"',
                    "500",
                    "application/pdf",
                )
            ],
            include_root_collection=True,
        )
        await server.start()
        self.addAsyncCleanup(server.stop)

        secret_pw = "super-secret-nc-pw-123"
        client = NextcloudWebDavClient(
            base_url=server.base_url,
            username="alice",
            app_password=secret_pw,
            tax_path="/Taxes",
        )
        self.assertNotIn(secret_pw, repr(client))

        conn = await client.test_connection()
        self.assertTrue(conn["reachable"])
        self.assertEqual(conn["http_status"], 207)

        entries = await client.list_pdfs()
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0].filename, "w2.pdf")

        # Verify BasicAuth header and PROPFIND depths
        expected_auth = "Basic " + base64.b64encode(f"alice:{secret_pw}".encode()).decode()
        self.assertEqual(server.requests[0][0], "PROPFIND")
        self.assertEqual(server.requests[0][2]["Depth"], "0")
        self.assertEqual(server.requests[0][2]["Authorization"], expected_auth)
        self.assertEqual(server.requests[1][0], "PROPFIND")
        self.assertEqual(server.requests[1][2]["Depth"], "infinity")

    async def test_nextcloud_error_redacts_app_password(self):
        server = _MockWebDavServer()
        secret_pw = "super-secret-nc-pw-123"
        server.force_status = 401
        server.force_body = f"Unauthorized for alice:{secret_pw}".encode("utf-8")
        await server.start()
        self.addAsyncCleanup(server.stop)

        client = NextcloudWebDavClient(
            base_url=server.base_url,
            username="alice",
            app_password=secret_pw,
            tax_path="/Taxes",
        )

        with self.assertRaises(NextcloudError) as ctx:
            await client.list_pdfs()
        self.assertNotIn(secret_pw, str(ctx.exception))

        conn = await client.test_connection()
        self.assertFalse(conn["reachable"])
        self.assertNotIn(secret_pw, repr(conn))

    async def test_download_pdf_enforces_boundary_and_max_size(self):
        server = _MockWebDavServer()
        pdf_bytes = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"
        server.pdf_blobs["/remote.php/dav/files/alice/Taxes/2026/w2.pdf"] = pdf_bytes
        await server.start()
        self.addAsyncCleanup(server.stop)

        client = NextcloudWebDavClient(
            base_url=server.base_url,
            username="alice",
            app_password="app-password-xyz",
            tax_path="/Taxes",
        )

        for bad_path in (
            "/Taxes-other/evil.pdf",
            "/Taxes/../etc/passwd.pdf",
            "/Taxes",
            "/other/file.pdf",
        ):
            with self.assertRaises(ValueError):
                await client.download_pdf(bad_path)
        self.assertEqual(server.requests, [])

        downloaded = await client.download_pdf("/Taxes/2026/w2.pdf")
        self.assertEqual(downloaded, pdf_bytes)

        # Exceeding MAX_PDF_BYTES via Content-Length header
        server.force_status = 200
        server.force_headers = {"Content-Length": str(MAX_PDF_BYTES + 1)}
        server.force_body = b"%PDF-1.4"
        with self.assertRaises(NextcloudError):
            await client.download_pdf("/Taxes/2026/w2.pdf")

        # Exceeding MAX_PDF_BYTES via streamed body without Content-Length
        server.force_status = None
        server.force_headers = {}
        server.stream_oversize = True
        with self.assertRaises(NextcloudError):
            await client.download_pdf("/Taxes/2026/w2.pdf")

    async def test_upload_rejects_traversal_and_never_uses_delete_or_move(self):
        server = _MockWebDavServer()
        server.existing_dirs.add("/remote.php/dav/files/alice/Taxes")
        await server.start()
        self.addAsyncCleanup(server.stop)

        client = NextcloudWebDavClient(
            base_url=server.base_url,
            username="alice",
            app_password="app-password-xyz",
            tax_path="/Taxes",
        )

        for bad_subpath in (
            "../evil.pdf",
            "2026/../../evil.pdf",
            "/etc/evil.pdf",
            "%2e%2e/evil.pdf",
            "2026\\evil.pdf",
            "2026/evil\x00.pdf",
            "",
        ):
            with self.assertRaises(ValueError):
                await client.upload_pdf(bad_subpath, b"%PDF-1.4\n")
        self.assertEqual(server.requests, [])

        payload = b"%PDF-1.4\n%test-upload\n"
        entry = await client.upload_pdf("2026/uploads/pay.pdf", payload)
        self.assertIsInstance(entry, RemotePdfEntry)
        self.assertEqual(entry.relative_path, "2026/uploads/pay.pdf")
        self.assertEqual(entry.full_path, "/Taxes/2026/uploads/pay.pdf")
        self.assertEqual(entry.filename, "pay.pdf")
        self.assertEqual(entry.etag, '"uploaded-etag"')
        self.assertEqual(entry.size_bytes, len(payload))
        self.assertEqual(entry.tax_year, 2026)
        self.assertEqual(entry.folder_path, "/2026/uploads")

        methods = [req[0] for req in server.requests]
        paths = [req[1] for req in server.requests]
        self.assertNotIn("DELETE", methods)
        self.assertNotIn("MOVE", methods)
        self.assertEqual(methods, ["MKCOL", "MKCOL", "MKCOL", "PUT"])
        self.assertEqual(
            paths,
            [
                "/remote.php/dav/files/alice/Taxes",
                "/remote.php/dav/files/alice/Taxes/2026",
                "/remote.php/dav/files/alice/Taxes/2026/uploads",
                "/remote.php/dav/files/alice/Taxes/2026/uploads/pay.pdf",
            ],
        )
        self.assertEqual(
            server.pdf_blobs["/remote.php/dav/files/alice/Taxes/2026/uploads/pay.pdf"],
            payload,
        )

    async def test_root_tax_path_upload_and_download(self):
        server = _MockWebDavServer()
        await server.start()
        self.addAsyncCleanup(server.stop)

        client = NextcloudWebDavClient(
            base_url=server.base_url,
            username="alice",
            app_password="app-password-xyz",
            tax_path="/",
        )
        payload = b"%PDF-1.4\n%root-path\n"
        entry = await client.upload_pdf("2026/pay.pdf", payload)
        self.assertEqual(entry.full_path, "/2026/pay.pdf")
        self.assertEqual(entry.relative_path, "2026/pay.pdf")
        self.assertEqual(entry.folder_path, "/2026")
        self.assertEqual(entry.tax_year, 2026)

        downloaded = await client.download_pdf("/2026/pay.pdf")
        self.assertEqual(downloaded, payload)

        with self.assertRaises(ValueError):
            await client.download_pdf("/")

    def test_propfind_supports_percent_encoded_usernames_and_rejects_bypasses(self):
        xml_email = sample_nextcloud_propfind_xml(
            [
                (
                    "/remote.php/dav/files/alice%40example.com/Taxes/2026/w2.pdf",
                    '"etag-enc"',
                    "400",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice@example.com/Taxes/2025/1099.pdf",
                    '"etag-raw"',
                    "500",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice%40example.com/Taxes-other/evil.pdf",
                    '"etag-sib-tax"',
                    "100",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice%40example.com/Taxes/../../etc/evil.pdf",
                    '"etag-trav"',
                    "100",
                    "application/pdf",
                ),
            ]
        )
        entries = parse_propfind_xml(
            xml_email,
            "/remote.php/dav/files/alice%40example.com",
            "/Taxes",
        )
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0].full_path, "/Taxes/2026/w2.pdf")
        self.assertEqual(entries[0].tax_year, 2026)
        self.assertEqual(entries[1].full_path, "/Taxes/2025/1099.pdf")
        self.assertEqual(entries[1].tax_year, 2025)

        xml_space = sample_nextcloud_propfind_xml(
            [
                (
                    "/remote.php/dav/files/alice%20smith/2026/pay.pdf",
                    '"etag-space-user"',
                    "300",
                    "application/pdf",
                ),
                (
                    "/remote.php/dav/files/alice%20smith-other/evil.pdf",
                    '"etag-sib-user"',
                    "100",
                    "application/pdf",
                ),
            ]
        )
        space_entries = parse_propfind_xml(
            xml_space,
            "/remote.php/dav/files/alice%20smith",
            "/",
        )
        self.assertEqual(len(space_entries), 1)
        self.assertEqual(space_entries[0].relative_path, "2026/pay.pdf")

        with self.assertRaises(ValueError):
            parse_propfind_xml(
                xml_email,
                "/remote.php/dav/files/%2e%2e",
                "/Taxes",
            )

    async def test_list_pdfs_works_for_email_and_space_usernames(self):
        for username, encoded_user in (
            ("alice@example.com", "alice%40example.com"),
            ("alice smith", "alice%20smith"),
        ):
            server = _MockWebDavServer()
            server.nextcloud_xml = sample_nextcloud_propfind_xml(
                [
                    (
                        f"/remote.php/dav/files/{encoded_user}/Taxes/2026/w2.pdf",
                        '"etag-u1"',
                        "512",
                        "application/pdf",
                    ),
                    (
                        f"/remote.php/dav/files/{encoded_user}/Taxes-other/evil.pdf",
                        '"etag-evil"',
                        "100",
                        "application/pdf",
                    ),
                    (
                        f"/remote.php/dav/files/{encoded_user}/Taxes/%2e%2e/evil.pdf",
                        '"etag-trav"',
                        "100",
                        "application/pdf",
                    ),
                ],
                include_root_collection=True,
                root_href=f"/remote.php/dav/files/{encoded_user}/Taxes/",
            )
            await server.start()
            try:
                client = NextcloudWebDavClient(
                    base_url=server.base_url,
                    username=username,
                    app_password="app-password-xyz",
                    tax_path="/Taxes",
                )
                entries = await client.list_pdfs()
                self.assertEqual(len(entries), 1)
                self.assertEqual(entries[0].relative_path, "2026/w2.pdf")
                self.assertEqual(entries[0].full_path, "/Taxes/2026/w2.pdf")
                self.assertEqual(entries[0].tax_year, 2026)
            finally:
                await server.stop()

    async def test_upload_if_none_match_raises_conflict_on_412(self):
        server = _MockWebDavServer()
        existing_path = "/remote.php/dav/files/alice/Taxes/2026/uploads/pay.pdf"
        existing_blob = b"%PDF-1.4\n%existing\n"
        server.pdf_blobs[existing_path] = existing_blob
        await server.start()
        self.addAsyncCleanup(server.stop)

        client = NextcloudWebDavClient(
            base_url=server.base_url,
            username="alice",
            app_password="app-password-xyz",
            tax_path="/Taxes",
        )
        new_blob = b"%PDF-1.4\n%new-upload\n"
        with self.assertRaises(NextcloudConflictError) as ctx:
            await client.upload_pdf("2026/uploads/pay.pdf", new_blob, if_none_match=True)
        self.assertIsInstance(ctx.exception, NextcloudError)
        self.assertEqual(server.pdf_blobs[existing_path], existing_blob)
        put_req = [r for r in server.requests if r[0] == "PUT"][-1]
        self.assertEqual(put_req[2].get("If-None-Match"), "*")

    def test_sanitize_error_text_redacts_base64_before_truncation(self):
        secret = "super-secret-app-password-999"
        b64_secret = base64.b64encode(secret.encode("utf-8")).decode("ascii")
        # Place the Base64 secret spanning char 400 (388..428)
        prefix = "x" * (400 - 12)
        raw_msg = f"{prefix}{b64_secret} tail"
        sanitized = _sanitize_error_text(raw_msg, app_password=secret, username="alice")
        self.assertNotIn(b64_secret[:6], sanitized)
        self.assertIn("[REDACTED]", sanitized)
        self.assertEqual(sanitized, f"{prefix}[REDACTED] tail"[:400])


if __name__ == "__main__":
    unittest.main()
