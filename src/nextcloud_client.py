from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
import posixpath
import re
from typing import Any
from urllib.parse import quote, quote_plus, unquote, urlparse
import xml.etree.ElementTree as StdET

import aiohttp
from defusedxml.common import DefusedXmlException
import defusedxml.ElementTree as DefusedET

from src.config import normalize_nextcloud_path
from src.pdf_inspector import MAX_PDF_BYTES

_DAV_NS = "DAV:"
_YEAR_EXACT_RE = re.compile(r"^(20\d{2})$")
_YEAR_SEGMENT_RE = re.compile(r"(?<!\d)(20\d{2})(?!\d)")
_ALLOWED_PDF_CONTENT_TYPES = frozenset(
    {
        "application/pdf",
        "application/x-pdf",
        "application/octet-stream",
        "binary/octet-stream",
    }
)

_PROPFIND_BODY = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<d:propfind xmlns:d="DAV:">'
    "<d:prop>"
    "<d:getetag/>"
    "<d:getcontentlength/>"
    "<d:getcontenttype/>"
    "<d:resourcetype/>"
    "</d:prop>"
    "</d:propfind>"
)


class NextcloudError(RuntimeError):
    """Raised on Nextcloud WebDAV protocol, XML, or size-limit errors (without credentials)."""


class NextcloudConflictError(NextcloudError):
    """Raised when Nextcloud rejects a non-overwriting PUT with HTTP 412 Precondition Failed."""


@dataclass
class RemotePdfEntry:
    """Metadata for a discovered or uploaded PDF in Nextcloud WebDAV."""

    relative_path: str
    full_path: str
    filename: str
    etag: str
    size_bytes: int
    tax_year: int | None
    folder_path: str


def _sanitize_error_text(
    message: str,
    *,
    app_password: str = "",
    username: str = "",
) -> str:
    """Strip any credential strings and collapse whitespace for safe logging/UI errors."""
    sanitized = " ".join(str(message).split())
    candidates: set[str] = set()
    if app_password:
        candidates.add(app_password)
        candidates.add(quote(app_password, safe=""))
        candidates.add(quote_plus(app_password))
        if len(app_password) >= 4:
            candidates.add(
                base64.b64encode(app_password.encode("utf-8")).decode("ascii")
            )
        if username:
            basic_raw = f"{username}:{app_password}".encode("utf-8")
            candidates.add(base64.b64encode(basic_raw).decode("ascii"))
    for secret in sorted((c for c in candidates if c), key=len, reverse=True):
        sanitized = sanitized.replace(secret, "[REDACTED]")
    return sanitized[:400]


def infer_tax_year_from_path(relative_path: str) -> int | None:
    """Extract a 4-digit tax year (2000..2099) from leading/parent folder segments."""
    if not isinstance(relative_path, str):
        return None
    segments = [seg for seg in relative_path.strip("/").split("/") if seg]
    if len(segments) <= 1:
        return None

    folder_segments = segments[:-1]
    for seg in folder_segments:
        match = _YEAR_EXACT_RE.fullmatch(seg)
        if match:
            year = int(match.group(1))
            if 2000 <= year <= 2099:
                return year

    for seg in folder_segments:
        match = _YEAR_SEGMENT_RE.search(seg)
        if match:
            year = int(match.group(1))
            if 2000 <= year <= 2099:
                return year

    return None


def _find_child(parent: StdET.Element, local_name: str) -> StdET.Element | None:
    ns_tag = f"{{{_DAV_NS}}}{local_name}"
    child = parent.find(ns_tag)
    if child is not None:
        return child
    return parent.find(local_name)


def _findall_children(parent: StdET.Element, local_name: str) -> list[StdET.Element]:
    ns_tag = f"{{{_DAV_NS}}}{local_name}"
    found = parent.findall(ns_tag)
    if found:
        return found
    return parent.findall(local_name)


def _child_text(parent: StdET.Element, local_name: str) -> str:
    elem = _find_child(parent, local_name)
    if elem is None or elem.text is None:
        return ""
    return elem.text.strip()


def _is_collection_prop(prop: StdET.Element) -> bool:
    rtype = _find_child(prop, "resourcetype")
    if rtype is None:
        return False
    return _find_child(rtype, "collection") is not None


def _extract_ok_prop(response_elem: StdET.Element) -> StdET.Element | None:
    propstats = _findall_children(response_elem, "propstat")
    for propstat in propstats:
        status_text = _child_text(propstat, "status")
        if status_text and " 200 " not in status_text:
            continue
        prop = _find_child(propstat, "prop")
        if prop is not None:
            return prop
    return None


def _has_unsafe_path_chars(raw: str) -> bool:
    if "\x00" in raw or "\\" in raw:
        return True
    return any(seg == ".." for seg in raw.split("/"))


def _boundary_prefix(dav_prefix: str, root_tax_path: str) -> tuple[str, str]:
    # Validate both raw and unquoted dav_prefix before normalizing the unquoted form
    # so percent-encoded usernames (e.g. '@' or spaces) match unquoted WebDAV hrefs.
    normalize_nextcloud_path(dav_prefix)
    unquoted_dav = unquote(dav_prefix)
    if _has_unsafe_path_chars(unquoted_dav):
        raise ValueError("Invalid Nextcloud DAV prefix: unsafe path characters")
    dav_norm = normalize_nextcloud_path(unquoted_dav).rstrip("/")
    tax_norm = normalize_nextcloud_path(root_tax_path)
    if tax_norm == "/":
        return f"{dav_norm}/", "/"
    return f"{dav_norm}{tax_norm}/", tax_norm


def parse_propfind_xml(
    xml_bytes: bytes,
    dav_prefix: str,
    root_tax_path: str,
) -> list[RemotePdfEntry]:
    """Parse Nextcloud PROPFIND XML safely without XXE/DTDs and enforce root boundary."""
    if not isinstance(xml_bytes, (bytes, bytearray)):
        raise NextcloudError("Invalid Nextcloud PROPFIND payload type")

    try:
        root = DefusedET.fromstring(
            bytes(xml_bytes),
            forbid_dtd=True,
            forbid_entities=True,
            forbid_external=True,
        )
    except (DefusedXmlException, StdET.ParseError, UnicodeDecodeError, ValueError, TypeError) as exc:
        raise NextcloudError(f"Failed to parse Nextcloud PROPFIND XML: {type(exc).__name__}") from exc

    if root.tag not in (f"{{{_DAV_NS}}}multistatus", "multistatus"):
        raise NextcloudError(f"Unexpected Nextcloud PROPFIND root element: {root.tag}")

    expected_prefix, tax_norm = _boundary_prefix(dav_prefix, root_tax_path)
    entries: list[RemotePdfEntry] = []

    for response_elem in _findall_children(root, "response"):
        raw_href = _child_text(response_elem, "href")
        if not raw_href:
            continue

        href_path = urlparse(raw_href).path if "://" in raw_href else raw_href
        if not href_path or href_path.endswith("/"):
            continue

        unquoted_href = unquote(href_path)
        if (
            unquoted_href.endswith("/")
            or _has_unsafe_path_chars(href_path)
            or _has_unsafe_path_chars(unquoted_href)
            or not unquoted_href.startswith("/")
            or unquoted_href.startswith("//")
        ):
            continue

        normalized_href = posixpath.normpath(unquoted_href)
        if not normalized_href.startswith(expected_prefix):
            continue

        relative_path = normalized_href[len(expected_prefix) :]
        if not relative_path:
            continue

        prop = _extract_ok_prop(response_elem)
        if prop is not None and _is_collection_prop(prop):
            continue

        filename = posixpath.basename(relative_path)
        if not filename.lower().endswith(".pdf"):
            continue

        etag = ""
        size_bytes = 0
        if prop is not None:
            content_type = _child_text(prop, "getcontenttype").split(";")[0].strip().lower()
            if content_type and content_type not in _ALLOWED_PDF_CONTENT_TYPES:
                continue
            etag = _child_text(prop, "getetag")
            raw_size = _child_text(prop, "getcontentlength")
            if raw_size:
                try:
                    size_bytes = max(0, int(raw_size))
                except ValueError:
                    size_bytes = 0

        full_path = f"/{relative_path}" if tax_norm == "/" else f"{tax_norm}/{relative_path}"
        parent_dir = posixpath.dirname(relative_path)
        folder_path = f"/{parent_dir}" if parent_dir else "/"

        entries.append(
            RemotePdfEntry(
                relative_path=relative_path,
                full_path=full_path,
                filename=filename,
                etag=etag,
                size_bytes=size_bytes,
                tax_year=infer_tax_year_from_path(relative_path),
                folder_path=folder_path,
            )
        )

    return entries


class NextcloudWebDavClient:
    """Async XXE-safe and append-only Nextcloud WebDAV client."""

    def __init__(
        self,
        base_url: str,
        username: str,
        app_password: str,
        tax_path: str,
        timeout_seconds: int = 30,
    ) -> None:
        if not isinstance(base_url, str) or not base_url.strip():
            raise ValueError("base_url must be a non-empty string")
        cleaned_url = base_url.strip().rstrip("/")
        parsed = urlparse(cleaned_url)
        if parsed.scheme.lower() not in ("https", "http") or not parsed.netloc:
            raise ValueError("base_url must be a valid http(s) URL")
        if parsed.username or parsed.password:
            raise ValueError("base_url must not embed credentials")

        if not isinstance(username, str) or not username.strip():
            raise ValueError("username must be a non-empty string")
        cleaned_user = username.strip()
        if any(ch in cleaned_user for ch in ("/", "\\", "\x00")) or ".." in cleaned_user:
            raise ValueError("Invalid Nextcloud username")

        if not isinstance(app_password, str) or not app_password:
            raise ValueError("app_password must be a non-empty string")

        if timeout_seconds <= 0:
            raise ValueError("timeout_seconds must be positive")

        self.base_url = cleaned_url
        self.username = cleaned_user
        self._app_password = app_password
        self.tax_path = normalize_nextcloud_path(tax_path)
        self.timeout_seconds = int(timeout_seconds)
        self.dav_prefix = f"/remote.php/dav/files/{quote(self.username, safe='')}"

    def __repr__(self) -> str:
        return (
            f"NextcloudWebDavClient(base_url={self.base_url!r}, "
            f"username={self.username!r}, tax_path={self.tax_path!r})"
        )

    def _sanitize(self, message: str) -> str:
        return _sanitize_error_text(
            message,
            app_password=self._app_password,
            username=self.username,
        )

    def _build_dav_url(self, nc_path: str, *, trailing_slash: bool = False) -> str:
        norm = normalize_nextcloud_path(nc_path)
        if norm == "/":
            return f"{self.base_url}{self.dav_prefix}/"
        encoded = "/".join(quote(seg, safe="") for seg in norm.lstrip("/").split("/"))
        suffix = "/" if trailing_slash else ""
        return f"{self.base_url}{self.dav_prefix}/{encoded}{suffix}"

    def _validate_full_path(self, full_path: str) -> str:
        norm = normalize_nextcloud_path(full_path)
        expected_prefix = "/" if self.tax_path == "/" else f"{self.tax_path}/"
        if not norm.startswith(expected_prefix) or len(norm) <= len(expected_prefix):
            raise ValueError(f"Path escapes configured tax_path: {full_path!r}")
        return norm

    def _resolve_relative_subpath(self, relative_subpath: str) -> tuple[str, str]:
        if not isinstance(relative_subpath, str) or not relative_subpath.strip():
            raise ValueError("relative_subpath must be a non-empty string")
        raw = relative_subpath.strip()
        if raw.startswith("/") or raw.endswith("/"):
            raise ValueError("relative_subpath must be relative without leading/trailing slash")
        unquoted = unquote(raw)
        if _has_unsafe_path_chars(raw) or _has_unsafe_path_chars(unquoted) or unquoted.startswith("/"):
            raise ValueError("Invalid relative_subpath: traversal or unsafe characters")

        norm_rel = normalize_nextcloud_path("/" + unquoted)
        if norm_rel == "/":
            raise ValueError("relative_subpath must reference a file")
        rel = norm_rel.lstrip("/")
        full_path = f"/{rel}" if self.tax_path == "/" else f"{self.tax_path}/{rel}"
        self._validate_full_path(full_path)
        return full_path, rel

    def _create_session(self) -> aiohttp.ClientSession:
        encode_fn = getattr(aiohttp, "encode_basic_auth", None)
        if callable(encode_fn):
            auth_header = encode_fn(self.username, self._app_password)
        else:
            auth_header = aiohttp.BasicAuth(self.username, self._app_password).encode()
        return aiohttp.ClientSession(
            headers={"Authorization": auth_header},
            timeout=aiohttp.ClientTimeout(total=self.timeout_seconds),
        )

    async def test_connection(self) -> dict[str, Any]:
        """Perform a lightweight Depth: 0 PROPFIND and return reachability + sanitized status."""
        url = self._build_dav_url(self.tax_path, trailing_slash=True)
        headers = {
            "Depth": "0",
            "Content-Type": "application/xml; charset=utf-8",
        }
        try:
            async with self._create_session() as session:
                async with session.request(
                    "PROPFIND",
                    url,
                    headers=headers,
                    data=_PROPFIND_BODY,
                    allow_redirects=False,
                ) as resp:
                    await resp.read()
                    if resp.status in (200, 207):
                        return {
                            "reachable": True,
                            "status": "ok",
                            "http_status": resp.status,
                            "tax_path": self.tax_path,
                        }
                    return {
                        "reachable": False,
                        "status": f"http_{resp.status}",
                        "http_status": resp.status,
                        "tax_path": self.tax_path,
                        "error": self._sanitize(
                            f"Nextcloud PROPFIND returned HTTP {resp.status}"
                        ),
                    }
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            return {
                "reachable": False,
                "status": "error",
                "http_status": None,
                "tax_path": self.tax_path,
                "error": self._sanitize(f"{type(exc).__name__}: {exc}"),
            }

    async def list_pdfs(self) -> list[RemotePdfEntry]:
        """Discover all PDFs under tax_path via Depth: infinity PROPFIND."""
        url = self._build_dav_url(self.tax_path, trailing_slash=True)
        headers = {
            "Depth": "infinity",
            "Content-Type": "application/xml; charset=utf-8",
        }
        try:
            async with self._create_session() as session:
                async with session.request(
                    "PROPFIND",
                    url,
                    headers=headers,
                    data=_PROPFIND_BODY,
                    allow_redirects=False,
                ) as resp:
                    body = await resp.read()
                    if resp.status not in (200, 207):
                        raise NextcloudError(
                            self._sanitize(
                                f"Nextcloud PROPFIND failed with HTTP {resp.status}"
                            )
                        )
        except NextcloudError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            raise NextcloudError(
                self._sanitize(f"Nextcloud PROPFIND request failed: {type(exc).__name__}: {exc}")
            ) from exc

        return parse_propfind_xml(body, self.dav_prefix, self.tax_path)

    async def download_pdf(self, full_path: str) -> bytes:
        """Download a PDF strictly within tax_path, enforcing MAX_PDF_BYTES."""
        norm_full = self._validate_full_path(full_path)
        url = self._build_dav_url(norm_full)

        try:
            async with self._create_session() as session:
                async with session.get(url, allow_redirects=False) as resp:
                    if resp.status != 200:
                        await resp.read()
                        raise NextcloudError(
                            self._sanitize(f"Nextcloud GET failed with HTTP {resp.status}")
                        )

                    content_length = resp.headers.get("Content-Length")
                    if content_length is not None:
                        try:
                            declared = int(content_length)
                        except ValueError as exc:
                            raise NextcloudError("Invalid Content-Length header from Nextcloud") from exc
                        if declared > MAX_PDF_BYTES:
                            raise NextcloudError(
                                f"Remote PDF exceeds maximum allowed size of {MAX_PDF_BYTES} bytes"
                            )

                    buf = bytearray()
                    async for chunk in resp.content.iter_chunked(65536):
                        if len(buf) + len(chunk) > MAX_PDF_BYTES:
                            raise NextcloudError(
                                f"Remote PDF exceeds maximum allowed size of {MAX_PDF_BYTES} bytes"
                            )
                        buf.extend(chunk)
                    return bytes(buf)
        except NextcloudError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            raise NextcloudError(
                self._sanitize(f"Nextcloud GET request failed: {type(exc).__name__}: {exc}")
            ) from exc

    async def _ensure_parent_dirs(
        self,
        session: aiohttp.ClientSession,
        full_path: str,
    ) -> None:
        parent = posixpath.dirname(full_path)
        segments = [seg for seg in parent.split("/") if seg]
        cumulative = ""
        for seg in segments:
            cumulative = f"{cumulative}/{seg}"
            dir_url = self._build_dav_url(cumulative)
            async with session.request(
                "MKCOL",
                dir_url,
                allow_redirects=False,
            ) as resp:
                await resp.read()
                if resp.status not in (200, 201, 204, 405):
                    raise NextcloudError(
                        self._sanitize(
                            f"Nextcloud MKCOL failed with HTTP {resp.status}"
                        )
                    )

    async def upload_pdf(
        self,
        relative_subpath: str,
        data: bytes,
        *,
        if_none_match: bool = False,
    ) -> RemotePdfEntry:
        """Append-only upload via MKCOL + PUT; never issues DELETE or MOVE."""
        full_path, rel_path = self._resolve_relative_subpath(relative_subpath)
        if not isinstance(data, (bytes, bytearray)):
            raise TypeError("data must be bytes")
        raw_data = bytes(data) if isinstance(data, bytearray) else data
        if len(raw_data) > MAX_PDF_BYTES:
            raise ValueError(f"PDF exceeds maximum allowed size of {MAX_PDF_BYTES} bytes")

        file_url = self._build_dav_url(full_path)
        headers = {"Content-Type": "application/pdf"}
        if if_none_match:
            headers["If-None-Match"] = "*"

        try:
            async with self._create_session() as session:
                await self._ensure_parent_dirs(session, full_path)
                async with session.put(
                    file_url,
                    data=raw_data,
                    headers=headers,
                    allow_redirects=False,
                ) as resp:
                    await resp.read()
                    if resp.status == 412:
                        raise NextcloudConflictError(
                            self._sanitize(
                                "Nextcloud PUT failed with HTTP 412 (destination already exists)"
                            )
                        )
                    if resp.status not in (200, 201, 204):
                        raise NextcloudError(
                            self._sanitize(f"Nextcloud PUT failed with HTTP {resp.status}")
                        )
                    etag = (resp.headers.get("ETag") or "").strip()
        except NextcloudError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            raise NextcloudError(
                self._sanitize(f"Nextcloud PUT request failed: {type(exc).__name__}: {exc}")
            ) from exc

        parent_dir = posixpath.dirname(rel_path)
        folder_path = f"/{parent_dir}" if parent_dir else "/"
        return RemotePdfEntry(
            relative_path=rel_path,
            full_path=full_path,
            filename=posixpath.basename(rel_path),
            etag=etag,
            size_bytes=len(raw_data),
            tax_year=infer_tax_year_from_path(rel_path),
            folder_path=folder_path,
        )

    async def move_pdf(
        self,
        source_full_path: str,
        dest_relative_subpath: str,
    ) -> RemotePdfEntry:
        """Move/rename a PDF strictly within tax_path via MKCOL + WebDAV MOVE (Overwrite: F; never DELETE)."""
        norm_source = self._validate_full_path(source_full_path)
        if not norm_source.lower().endswith(".pdf"):
            raise ValueError(f"source_full_path must reference a .pdf file: {source_full_path!r}")

        dest_full_path, dest_rel_path = self._resolve_relative_subpath(dest_relative_subpath)
        if not dest_rel_path.lower().endswith(".pdf"):
            raise ValueError(f"dest_relative_subpath must end with .pdf: {dest_relative_subpath!r}")

        source_url = self._build_dav_url(norm_source)
        dest_url = self._build_dav_url(dest_full_path)
        headers = {
            "Destination": dest_url,
            "Overwrite": "F",
        }

        try:
            async with self._create_session() as session:
                await self._ensure_parent_dirs(session, dest_full_path)
                async with session.request(
                    "MOVE",
                    source_url,
                    headers=headers,
                    allow_redirects=False,
                ) as resp:
                    await resp.read()
                    if resp.status == 412:
                        raise NextcloudConflictError(
                            self._sanitize(
                                "Nextcloud MOVE failed with HTTP 412 (destination already exists)"
                            )
                        )
                    if resp.status not in (200, 201, 204):
                        raise NextcloudError(
                            self._sanitize(f"Nextcloud MOVE failed with HTTP {resp.status}")
                        )
                    etag = (resp.headers.get("ETag") or "").strip()
        except NextcloudError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            raise NextcloudError(
                self._sanitize(f"Nextcloud MOVE request failed: {type(exc).__name__}: {exc}")
            ) from exc

        parent_dir = posixpath.dirname(dest_rel_path)
        folder_path = f"/{parent_dir}" if parent_dir else "/"
        return RemotePdfEntry(
            relative_path=dest_rel_path,
            full_path=dest_full_path,
            filename=posixpath.basename(dest_rel_path),
            etag=etag,
            size_bytes=0,
            tax_year=infer_tax_year_from_path(dest_rel_path),
            folder_path=folder_path,
        )
