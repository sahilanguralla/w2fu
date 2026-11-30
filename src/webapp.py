from __future__ import annotations

import asyncio
import base64
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import json
import logging
import os
from pathlib import Path
import re
import threading
from typing import Any
from urllib.parse import quote, quote_plus, unquote, urlparse
import uuid

from aiohttp import ClientError, web
import psycopg

from src.account_registry import AccountRegistry
from src.auto_filer import AutoFiler
from src.config import AppConfig, load_config
from src.db import Database
from src.nextcloud_client import (
    NextcloudConflictError,
    NextcloudError,
    NextcloudWebDavClient,
)
from src.parse_service import ParseService
from src.parsers.registry import ParserRegistry
from src.parsers.tier2_ollama import OllamaTier2Parser
from src.pdf_inspector import MAX_PDF_BYTES, PdfValidationError, SafePdfCache
from src.rsu_schedule import compute_grant_allocation
from src.state_registry import (
    ALL_STATE_CODES,
    DEFAULT_HOUSEHOLD_SETTINGS,
    STATE_CATALOG,
    normalize_state_code,
    resolve_active_states,
    validate_household_settings_payload,
)
from src.security import (
    SECURITY_HEADERS,
    SlidingWindowRateLimiter,
    constant_time_equals,
    generate_token,
    hash_password,
    hash_token,
    mask_pii,
    mask_pii_in_tables,
    session_cookie_name,
    validate_password_policy,
    verify_password,
)
from src.sync_service import SyncService
from src.tax_summary_service import TaxSummaryService
from src.tax_tables import get_default_tax_config, validate_tax_config

logger = logging.getLogger(__name__)

CONFIG_KEY: web.AppKey[AppConfig] = web.AppKey("config", AppConfig)
DB_KEY: web.AppKey[Any] = web.AppKey("db", object)
SYNC_SERVICE_KEY: web.AppKey[SyncService] = web.AppKey("sync_service", SyncService)
PARSE_SERVICE_KEY: web.AppKey[ParseService] = web.AppKey("parse_service", ParseService)
AUTO_FILER_KEY: web.AppKey[AutoFiler] = web.AppKey("auto_filer", AutoFiler)
TAX_SUMMARY_SERVICE_KEY: web.AppKey[TaxSummaryService] = web.AppKey(
    "tax_summary_service", TaxSummaryService
)
PDF_CACHE_KEY: web.AppKey[SafePdfCache] = web.AppKey("pdf_cache", SafePdfCache)
NC_CLIENT_KEY: web.AppKey[Any] = web.AppKey("nextcloud_client", object)
STATIC_ROOT_KEY: web.AppKey[Path] = web.AppKey("static_root", Path)
API_LIMITER_KEY: web.AppKey[SlidingWindowRateLimiter] = web.AppKey(
    "api_limiter", SlidingWindowRateLimiter
)
LOGIN_LIMITER_KEY: web.AppKey[SlidingWindowRateLimiter] = web.AppKey(
    "login_limiter", SlidingWindowRateLimiter
)
LOGIN_IP_LIMITER_KEY: web.AppKey[SlidingWindowRateLimiter] = web.AppKey(
    "login_ip_limiter", SlidingWindowRateLimiter
)
SESSION_KEY: web.RequestKey[dict[str, Any]] = web.RequestKey("session", dict)
BG_STOP_EVENT_KEY: web.AppKey[asyncio.Event] = web.AppKey("bg_stop_event", asyncio.Event)
BG_TASK_KEY: web.AppKey[asyncio.Task[Any]] = web.AppKey("bg_task", asyncio.Task)

_ALLOWED_METHODS = frozenset({"GET", "POST"})
_PUBLIC_API_ENDPOINTS = frozenset(
    {
        ("GET", "/api/health"),
        ("POST", "/api/auth/login"),
    }
)
_ALLOWED_DOC_STATUSES = frozenset({"active", "archived_missing_in_nextcloud"})

_MAX_JSON_BODY_BYTES = 64 * 1024
_MAX_MULTIPART_FIELD_BYTES = 4096
_MAX_MULTIPART_PARTS = 10
_MAX_SESSION_TOKEN_CHARS = 512
_SAFE_DOWNLOAD_STEM_RE = re.compile(r"[^A-Za-z0-9._-]+")

_STATIC_CONTENT_TYPES: dict[str, str] = {
    ".html": "text/html",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}
_TEXT_CONTENT_TYPES = frozenset(
    {
        "text/html",
        "application/javascript",
        "text/css",
        "application/json",
        "image/svg+xml",
    }
)

_DUMMY_PASSWORD_HASH_CACHE: str | None = None
_DUMMY_PASSWORD_HASH_LOCK = threading.Lock()


def _get_dummy_password_hash() -> str:
    global _DUMMY_PASSWORD_HASH_CACHE
    with _DUMMY_PASSWORD_HASH_LOCK:
        if _DUMMY_PASSWORD_HASH_CACHE is None:
            _DUMMY_PASSWORD_HASH_CACHE = hash_password("dummy-timing-equalizer-password-123")
        return _DUMMY_PASSWORD_HASH_CACHE


def _is_api_path(path: str) -> bool:
    return path == "/api" or path.startswith("/api/")


def _json_default(obj: Any) -> Any:
    if isinstance(obj, (datetime, date)):
        return obj.isoformat()
    if isinstance(obj, uuid.UUID):
        return str(obj)
    if isinstance(obj, Decimal):
        return str(obj)
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def _json_response(
    payload: Any,
    *,
    status: int = 200,
    headers: dict[str, str] | None = None,
) -> web.Response:
    return web.Response(
        status=status,
        text=json.dumps(payload, default=_json_default),
        content_type="application/json",
        charset="utf-8",
        headers=headers,
    )


def _apply_security_headers(response: web.StreamResponse, *, is_api: bool) -> None:
    for header, value in SECURITY_HEADERS.items():
        response.headers[header] = value
    if is_api:
        response.headers["Cache-Control"] = "no-store"


def _sanitize_log_message(message: str, config: AppConfig) -> str:
    sanitized = " ".join(str(message).split())
    candidates: set[str] = set()
    if config.database_dsn:
        candidates.add(config.database_dsn)
    for secret in (
        config.database_password,
        config.nextcloud_app_password,
        config.admin_password or "",
    ):
        if secret:
            candidates.add(secret)
            candidates.add(quote(secret, safe=""))
            candidates.add(quote_plus(secret))
            candidates.add(base64.b64encode(secret.encode("utf-8")).decode("ascii"))
    if config.nextcloud_username and config.nextcloud_app_password:
        basic_raw = f"{config.nextcloud_username}:{config.nextcloud_app_password}".encode("utf-8")
        candidates.add(base64.b64encode(basic_raw).decode("ascii"))

    for secret_variant in sorted(candidates, key=len, reverse=True):
        sanitized = sanitized.replace(secret_variant, "[REDACTED]")
    return mask_pii(sanitized)[:300]


def _is_database_error(exc: BaseException) -> bool:
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        if isinstance(current, psycopg.Error):
            return True
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return False


def _client_ip(request: web.Request) -> str:
    return request.remote or "unknown"


def _is_same_origin(request: web.Request, config: AppConfig) -> bool:
    raw_origin = request.headers.get("Origin")
    if raw_origin is None:
        return True
    cleaned = raw_origin.strip()
    if not cleaned or cleaned.lower() == "null":
        return False

    parsed = urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.netloc:
        return False
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return False
    if parsed.username or parsed.password:
        return False

    host_header = (request.headers.get("Host") or "").strip().lower()
    if not host_header or parsed.netloc.lower() != host_header:
        return False

    app_origin = urlparse(config.app_origin)
    if app_origin.netloc and app_origin.netloc.lower() == host_header:
        if scheme != app_origin.scheme.lower():
            return False

    return True


def _session_is_valid(session: dict[str, Any] | None) -> bool:
    if not isinstance(session, dict) or not session.get("is_active", True):
        return False
    expires_at = session.get("expires_at")
    if not isinstance(expires_at, datetime):
        return False
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    return expires_at > datetime.now(timezone.utc)


def _parse_uuid(raw_id: str) -> str | None:
    try:
        return str(uuid.UUID(raw_id))
    except (ValueError, TypeError):
        return None


def _sanitize_download_filename(raw_name: str) -> str:
    base = os.path.basename(str(raw_name).replace("\\", "/")).strip()
    stem = base[:-4] if base.lower().endswith(".pdf") else base
    safe_stem = _SAFE_DOWNLOAD_STEM_RE.sub("_", stem).strip("._-")
    if not safe_stem:
        safe_stem = "document"
    return f"{safe_stem[:100]}.pdf"


async def _read_json_body(
    request: web.Request,
    *,
    max_bytes: int = _MAX_JSON_BODY_BYTES,
    allow_empty: bool = False,
) -> tuple[dict[str, Any] | None, web.Response | None]:
    content_length = request.headers.get("Content-Length")
    if content_length is not None:
        try:
            declared = int(content_length)
        except ValueError:
            return None, _json_response({"error": "Invalid Content-Length"}, status=400)
        if declared > max_bytes:
            return None, _json_response({"error": "Request body too large"}, status=413)

    buf = bytearray()
    async for chunk in request.content.iter_chunked(16384):
        if len(buf) + len(chunk) > max_bytes:
            return None, _json_response({"error": "Request body too large"}, status=413)
        buf.extend(chunk)

    if allow_empty and not buf.strip():
        return {}, None

    try:
        parsed = json.loads(buf.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None, _json_response({"error": "Invalid JSON payload"}, status=400)

    if not isinstance(parsed, dict):
        return None, _json_response({"error": "JSON payload must be an object"}, status=400)

    return parsed, None


async def _read_part_bytes(
    part: Any,
    *,
    max_bytes: int,
    chunk_size: int = 65536,
) -> tuple[bytes, bool]:
    """Read a multipart part up to max_bytes, returning (payload, exceeded)."""
    buf = bytearray()
    while True:
        chunk = await part.read_chunk(chunk_size)
        if not chunk:
            return bytes(buf), False
        if len(buf) + len(chunk) > max_bytes:
            return b"", True
        buf.extend(chunk)


def _validate_static_tail(raw_tail: str) -> list[str] | None:
    if not raw_tail or raw_tail.startswith("/") or raw_tail.endswith("/"):
        return None
    unquoted_tail = unquote(raw_tail)
    for candidate_str in (raw_tail, unquoted_tail):
        if "\x00" in candidate_str or "\\" in candidate_str:
            return None
        if any(seg in ("", ".", "..") for seg in candidate_str.split("/")):
            return None
    return raw_tail.split("/")


def _read_static_file(static_root: Path, relative_parts: list[str]) -> tuple[bytes, str] | None:
    if not relative_parts:
        return None
    root_prefix = str(static_root).rstrip(os.sep) + os.sep
    candidate = static_root
    for segment in relative_parts:
        if not segment or segment in (".", "..") or "\\" in segment or "/" in segment or "\x00" in segment:
            return None
        candidate = candidate / segment
        if candidate.is_symlink():
            return None

    try:
        resolved = candidate.resolve()
    except OSError:
        return None

    if not str(resolved).startswith(root_prefix) or not resolved.is_file():
        return None

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(resolved, flags)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as handle:
        data = handle.read()

    content_type = _STATIC_CONTENT_TYPES.get(resolved.suffix.lower(), "application/octet-stream")
    return data, content_type


def _build_static_response(data: bytes, content_type: str) -> web.Response:
    charset = "utf-8" if content_type in _TEXT_CONTENT_TYPES else None
    return web.Response(status=200, body=data, content_type=content_type, charset=charset)


@web.middleware
async def security_headers_middleware(
    request: web.Request,
    handler: web.Handler,
) -> web.StreamResponse:
    is_api = _is_api_path(request.path)
    config = request.app[CONFIG_KEY]
    try:
        response = await handler(request)
    except web.HTTPException as exc:
        if not is_api:
            _apply_security_headers(exc, is_api=False)
            raise
        headers = {}
        if exc.status == 405:
            headers["Allow"] = exc.headers.get("Allow", "GET, POST")
        message = (
            "Request body too large"
            if exc.status == 413
            else (exc.reason or "Request failed")
        )
        response = _json_response({"error": message}, status=exc.status, headers=headers)
    except Exception as exc:
        if _is_database_error(exc):
            logger.error(
                "Unhandled database error processing %s %s: %s",
                request.method,
                request.path,
                type(exc).__name__,
            )
        else:
            logger.error(
                "Unhandled error processing %s %s: %s (%s)",
                request.method,
                request.path,
                type(exc).__name__,
                _sanitize_log_message(str(exc), config),
            )
        response = _json_response({"error": "Internal server error"}, status=500)

    _apply_security_headers(response, is_api=is_api)
    return response


@web.middleware
async def method_allowlist_middleware(
    request: web.Request,
    handler: web.Handler,
) -> web.StreamResponse:
    if request.method not in _ALLOWED_METHODS:
        return _json_response(
            {"error": "Method not allowed"},
            status=405,
            headers={"Allow": "GET, POST"},
        )
    return await handler(request)


@web.middleware
async def origin_and_rate_limit_middleware(
    request: web.Request,
    handler: web.Handler,
) -> web.StreamResponse:
    config = request.app[CONFIG_KEY]
    if request.method == "POST" and not _is_same_origin(request, config):
        return _json_response({"error": "Cross-origin request forbidden"}, status=403)

    if _is_api_path(request.path):
        api_limiter = request.app[API_LIMITER_KEY]
        if not api_limiter.allow(_client_ip(request)):
            return _json_response(
                {"error": "Too many requests"},
                status=429,
                headers={"Retry-After": "60"},
            )

    return await handler(request)


@web.middleware
async def auth_and_csrf_middleware(
    request: web.Request,
    handler: web.Handler,
) -> web.StreamResponse:
    if not _is_api_path(request.path):
        return await handler(request)

    if (request.method, request.path) in _PUBLIC_API_ENDPOINTS:
        return await handler(request)

    config = request.app[CONFIG_KEY]
    db = request.app[DB_KEY]
    raw_token = request.cookies.get(session_cookie_name(config.secure_cookies))
    if not raw_token or len(raw_token) > _MAX_SESSION_TOKEN_CHARS:
        return _json_response({"error": "Authentication required"}, status=401)

    session = await asyncio.to_thread(db.get_session_by_token_hash, hash_token(raw_token))
    if not _session_is_valid(session):
        return _json_response({"error": "Authentication required"}, status=401)

    assert session is not None
    request[SESSION_KEY] = session

    if request.method == "POST":
        csrf_header = request.headers.get("X-CSRF-Token", "")
        expected_csrf = str(session.get("csrf_token") or "")
        if (
            not csrf_header
            or not expected_csrf
            or not constant_time_equals(csrf_header, expected_csrf)
        ):
            return _json_response({"error": "Invalid or missing CSRF token"}, status=403)

    return await handler(request)


async def handle_health(_request: web.Request) -> web.Response:
    return _json_response({"status": "ok"})


async def handle_login(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None

    username = payload.get("username")
    password = payload.get("password")
    if (
        not isinstance(username, str)
        or not isinstance(password, str)
        or not username.strip()
        or not password
        or len(username) > 256
        or len(password) > 4096
    ):
        return _json_response({"error": "Username and password are required"}, status=400)

    clean_username = username.strip()
    ip = _client_ip(request)
    login_limiter = request.app[LOGIN_LIMITER_KEY]
    login_ip_limiter = request.app[LOGIN_IP_LIMITER_KEY]
    if not login_limiter.allow(f"{ip}:{clean_username.lower()}") or not login_ip_limiter.allow(ip):
        return _json_response(
            {"error": "Too many login attempts; please try again later"},
            status=429,
            headers={"Retry-After": "60"},
        )

    db = request.app[DB_KEY]
    config = request.app[CONFIG_KEY]
    user = await asyncio.to_thread(db.get_user_by_username, clean_username)
    if user is None or not user.get("is_active", True):
        dummy_hash = await asyncio.to_thread(_get_dummy_password_hash)
        await asyncio.to_thread(verify_password, dummy_hash, password)
        return _json_response({"error": "Invalid credentials"}, status=401)

    if not await asyncio.to_thread(verify_password, str(user.get("password_hash") or ""), password):
        return _json_response({"error": "Invalid credentials"}, status=401)

    raw_token = generate_token(32)
    csrf_token = generate_token(32)
    ttl_seconds = config.session_ttl_hours * 3600
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds)
    await asyncio.to_thread(
        db.create_session,
        int(user["id"]),
        hash_token(raw_token),
        csrf_token,
        expires_at,
    )

    response = _json_response({"username": user["username"], "csrf_token": csrf_token})
    response.set_cookie(
        session_cookie_name(config.secure_cookies),
        raw_token,
        max_age=ttl_seconds,
        path="/",
        secure=config.secure_cookies,
        httponly=True,
        samesite="Strict",
    )
    return response


async def handle_logout(request: web.Request) -> web.Response:
    session = request[SESSION_KEY]
    config = request.app[CONFIG_KEY]
    await asyncio.to_thread(request.app[DB_KEY].delete_user_sessions, int(session["user_id"]))
    response = _json_response({"status": "ok"})
    response.del_cookie(
        session_cookie_name(config.secure_cookies),
        path="/",
        secure=config.secure_cookies,
        httponly=True,
        samesite="Strict",
    )
    return response


async def handle_me(request: web.Request) -> web.Response:
    session = request[SESSION_KEY]
    return _json_response({"username": session["username"], "csrf_token": session["csrf_token"]})


async def handle_config_nextcloud(request: web.Request) -> web.Response:
    config = request.app[CONFIG_KEY]
    db = request.app[DB_KEY]
    payload: dict[str, Any] = {
        "nextcloud_url": config.nextcloud_url,
        "nextcloud_tax_path": config.nextcloud_tax_path,
        "sync_interval_seconds": config.nextcloud_sync_interval_seconds,
        "llm_fallback_enabled": config.llm_fallback_enabled,
        "llm_fallback_model": config.llm_fallback_model,
        "latest_sync_run": await asyncio.to_thread(db.get_latest_sync_run),
    }
    if request.query.get("check") == "1":
        payload["connection"] = await request.app[NC_CLIENT_KEY].test_connection()
    return _json_response(payload)


async def handle_sync(request: web.Request) -> web.Response:
    result = await request.app[SYNC_SERVICE_KEY].sync_from_nextcloud("manual")
    status = 502 if result.get("status") == "error" else 200
    return _json_response(result, status=status)


async def handle_upload(request: web.Request) -> web.Response:
    if not request.content_type.lower().startswith("multipart/"):
        return _json_response({"error": "Expected multipart/form-data request"}, status=400)

    file_bytes: bytes | None = None
    filename: str | None = None
    raw_tax_year: str | None = None
    parts_seen = 0

    try:
        reader = await request.multipart()
        while (part := await reader.next()) is not None:
            parts_seen += 1
            if parts_seen > _MAX_MULTIPART_PARTS:
                return _json_response({"error": "Too many multipart fields"}, status=400)

            if part.name == "tax_year":
                field_bytes, exceeded = await _read_part_bytes(
                    part, max_bytes=_MAX_MULTIPART_FIELD_BYTES, chunk_size=1024
                )
                if exceeded:
                    return _json_response({"error": "tax_year field too large"}, status=400)
                raw_tax_year = field_bytes.decode("utf-8", errors="strict")
            elif part.name == "file":
                if file_bytes is not None:
                    return _json_response({"error": "Multiple file parts are not allowed"}, status=400)
                filename = part.filename or ""
                file_bytes, exceeded = await _read_part_bytes(part, max_bytes=MAX_PDF_BYTES)
                if exceeded:
                    return _json_response(
                        {"error": f"PDF exceeds maximum allowed size of {MAX_PDF_BYTES} bytes"},
                        status=413,
                    )
            else:
                _, exceeded = await _read_part_bytes(
                    part, max_bytes=_MAX_MULTIPART_FIELD_BYTES * 16, chunk_size=4096
                )
                if exceeded:
                    return _json_response({"error": "Unexpected form field too large"}, status=400)
    except (AssertionError, ValueError, UnicodeDecodeError, ClientError):
        return _json_response({"error": "Malformed multipart upload"}, status=400)

    if file_bytes is None or not filename or not filename.strip():
        return _json_response({"error": "Missing PDF file upload"}, status=400)

    if raw_tax_year is None or not raw_tax_year.strip():
        return _json_response({"error": "tax_year is required"}, status=400)
    try:
        tax_year = int(raw_tax_year.strip())
    except ValueError:
        return _json_response({"error": "tax_year must be a valid integer"}, status=400)
    if not (2000 <= tax_year <= 2099):
        return _json_response({"error": "tax_year must be between 2000 and 2099"}, status=400)

    try:
        doc = await request.app[SYNC_SERVICE_KEY].upload_from_ui(filename, file_bytes, tax_year)
    except PdfValidationError as exc:
        status = 413 if "exceeds maximum" in str(exc).lower() else 400
        return _json_response({"error": str(exc)}, status=status)
    except ValueError as exc:
        return _json_response({"error": str(exc)}, status=400)
    except NextcloudConflictError as exc:
        return _json_response({"error": str(exc)}, status=409)
    except NextcloudError as exc:
        return _json_response({"error": str(exc)}, status=502)

    return _json_response(doc, status=200)


async def handle_list_documents(request: web.Request) -> web.Response:
    raw_year = request.query.get("tax_year", "").strip()
    tax_year: int | None = None
    if raw_year:
        try:
            tax_year = int(raw_year)
        except ValueError:
            return _json_response({"error": "Invalid tax_year parameter"}, status=400)
        if not (2000 <= tax_year <= 2099):
            return _json_response({"error": "tax_year must be between 2000 and 2099"}, status=400)

    raw_status = request.query.get("status", "").strip()
    status_filter: str | None = None
    if raw_status:
        if raw_status not in _ALLOWED_DOC_STATUSES:
            return _json_response({"error": "Invalid status parameter"}, status=400)
        status_filter = raw_status

    raw_archived = request.query.get("include_archived", "").strip().lower()
    include_archived = False
    if raw_archived:
        if raw_archived in ("1", "true", "yes"):
            include_archived = True
        elif raw_archived in ("0", "false", "no"):
            include_archived = False
        else:
            return _json_response({"error": "Invalid include_archived parameter"}, status=400)

    docs = await asyncio.to_thread(
        request.app[DB_KEY].list_documents,
        tax_year=tax_year,
        status=status_filter,
        include_archived=include_archived,
    )
    return _json_response({"documents": docs})


async def handle_get_document(request: web.Request) -> web.Response:
    doc_id = _parse_uuid(request.match_info["doc_id"])
    if doc_id is None:
        return _json_response({"error": "Invalid document ID"}, status=400)

    db = request.app[DB_KEY]
    doc = await asyncio.to_thread(db.get_document, doc_id)
    if doc is None:
        return _json_response({"error": "Document not found"}, status=404)

    pages = await asyncio.to_thread(db.get_document_pages, doc_id)
    masked = request.query.get("reveal") != "1"
    rendered_pages = [
        {
            **page,
            "raw_text": mask_pii(str(page.get("raw_text") or "")) if masked else str(page.get("raw_text") or ""),
            "tables_json": (
                mask_pii_in_tables(page.get("tables_json") or [])
                if masked
                else (page.get("tables_json") or [])
            ),
        }
        for page in pages
    ]
    return _json_response({"document": doc, "pages": rendered_pages, "masked": masked})


async def handle_download_document(request: web.Request) -> web.Response:
    doc_id = _parse_uuid(request.match_info["doc_id"])
    if doc_id is None:
        return _json_response({"error": "Invalid document ID"}, status=400)

    doc = await asyncio.to_thread(request.app[DB_KEY].get_document, doc_id)
    if doc is None:
        return _json_response({"error": "Document not found"}, status=404)

    try:
        pdf_bytes = await asyncio.to_thread(
            request.app[PDF_CACHE_KEY].read, doc["cache_filename"]
        )
    except (ValueError, FileNotFoundError, OSError):
        return _json_response({"error": "Cached PDF not found"}, status=404)

    safe_filename = _sanitize_download_filename(doc.get("original_filename", "document.pdf"))
    return web.Response(
        status=200,
        body=pdf_bytes,
        content_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{safe_filename}"',
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
    )


async def handle_reextract_document(request: web.Request) -> web.Response:
    doc_id = _parse_uuid(request.match_info["doc_id"])
    if doc_id is None:
        return _json_response({"error": "Invalid document ID"}, status=400)

    try:
        updated = await asyncio.to_thread(
            request.app[SYNC_SERVICE_KEY].reextract_document, doc_id
        )
    except LookupError:
        return _json_response({"error": "Document not found"}, status=404)
    except PdfValidationError as exc:
        return _json_response({"error": str(exc)}, status=400)
    except (ValueError, FileNotFoundError, OSError):
        return _json_response({"error": "Cached PDF not found"}, status=404)

    return _json_response({"document": updated})


async def handle_update_tax_year(request: web.Request) -> web.Response:
    doc_id = _parse_uuid(request.match_info["doc_id"])
    if doc_id is None:
        return _json_response({"error": "Invalid document ID"}, status=400)

    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None

    if "tax_year" not in payload:
        return _json_response({"error": "tax_year is required"}, status=400)

    tax_year = payload["tax_year"]
    if tax_year is not None and (
        isinstance(tax_year, bool) or not isinstance(tax_year, int) or not (2000 <= tax_year <= 2099)
    ):
        return _json_response(
            {"error": "tax_year must be an integer between 2000 and 2099"},
            status=400,
        )

    db = request.app[DB_KEY]
    if not await asyncio.to_thread(db.update_document_tax_year, doc_id, tax_year):
        return _json_response({"error": "Document not found"}, status=404)

    updated_doc = await asyncio.to_thread(db.get_document, doc_id)
    return _json_response({"document": updated_doc})


# --- Phase 2 Helpers & Routes ---

_ALLOWED_OWNERS = frozenset({"user", "spouse", "joint"})
_ALLOWED_WRAPPERS = frozenset(
    {"taxable", "hsa", "tax_deferred_401k_ira", "roth", "529", "credit_card"}
)
_ALLOWED_JURISDICTIONS = frozenset({"federal", "california", "new_york", *ALL_STATE_CODES})
_ALLOWED_VEST_STATUSES = frozenset({"vested", "projected"})


def _parse_pos_int(raw: str) -> int | None:
    try:
        val = int(raw)
    except (ValueError, TypeError):
        return None
    return val if val > 0 else None


def _parse_tax_year_param(raw: str) -> int | None:
    try:
        val = int(raw)
    except (ValueError, TypeError):
        return None
    return val if 2000 <= val <= 2099 else None


def _parse_tax_engine_year_param(raw: str) -> int | None:
    """Return a year supported by the Phase 2 tax engine (2025+)."""
    tax_year = _parse_tax_year_param(raw)
    return tax_year if tax_year is not None and tax_year >= 2025 else None


def _is_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def _parse_optional_date(raw: Any) -> date | None:
    if raw is None or raw == "":
        return None
    if not isinstance(raw, str):
        raise ValueError("Date must be an ISO YYYY-MM-DD string")
    return date.fromisoformat(raw.strip()[:10])


def _parse_decimal_str(raw: Any) -> Decimal | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, bool):
        raise ValueError("Numeric value cannot be boolean")
    return Decimal(str(raw))


async def handle_parse_document(request: web.Request) -> web.Response:
    doc_id = _parse_uuid(request.match_info["doc_id"])
    if doc_id is None:
        return _json_response({"error": "Invalid document ID"}, status=400)
    payload, err_resp = await _read_json_body(request, allow_empty=True)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    use_llm = bool(payload.get("use_llm", False))
    try:
        result = await request.app[PARSE_SERVICE_KEY].parse_document(doc_id, use_llm=use_llm)
    except LookupError:
        return _json_response({"error": "Document not found"}, status=404)
    return _json_response(result)


async def handle_parse_all(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request, allow_empty=True)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    raw_year = payload.get("tax_year")
    tax_year: int | None = None
    if raw_year is not None:
        if not _is_int(raw_year) or not (2000 <= raw_year <= 2099):
            return _json_response({"error": "tax_year must be between 2000 and 2099"}, status=400)
        tax_year = raw_year
    result = await request.app[PARSE_SERVICE_KEY].parse_all_documents(
        tax_year=tax_year,
        force=bool(payload.get("force", False)),
        use_llm=bool(payload.get("use_llm", False)),
    )
    return _json_response(result)


async def handle_list_document_line_items(request: web.Request) -> web.Response:
    doc_id = _parse_uuid(request.match_info["doc_id"])
    if doc_id is None:
        return _json_response({"error": "Invalid document ID"}, status=400)
    db = request.app[DB_KEY]
    doc = await asyncio.to_thread(db.get_document, doc_id)
    if doc is None:
        return _json_response({"error": "Document not found"}, status=404)
    masked = request.query.get("reveal") != "1"
    items = await asyncio.to_thread(db.list_line_items, document_id=doc_id, active_docs_only=False)
    rendered = [
        {
            **item,
            "raw_line": mask_pii(str(item.get("raw_line") or "")) if masked else str(item.get("raw_line") or ""),
        }
        for item in items
    ]
    return _json_response({"document": doc, "line_items": rendered, "masked": masked})


async def handle_override_line_item(request: web.Request) -> web.Response:
    item_id = _parse_pos_int(request.match_info["item_id"])
    if item_id is None:
        return _json_response({"error": "Invalid line item ID"}, status=400)
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None

    amount_cents = payload.get("amount_cents")
    if amount_cents is not None and not _is_int(amount_cents):
        return _json_response({"error": "amount_cents must be an integer"}, status=400)

    category = payload.get("category")
    if category is not None and (not isinstance(category, str) or not category.strip()):
        return _json_response({"error": "category must be a non-empty string"}, status=400)

    for bool_key in ("taxable_fed", "taxable_ca", "taxable_ny", "taxable_fica", "exclude"):
        if bool_key in payload and payload[bool_key] is not None and not isinstance(payload[bool_key], bool):
            return _json_response({"error": f"{bool_key} must be a boolean"}, status=400)

    reason = payload.get("reason", "")
    if not isinstance(reason, str):
        return _json_response({"error": "reason must be a string"}, status=400)

    session = request[SESSION_KEY]
    updated = await asyncio.to_thread(
        request.app[DB_KEY].override_line_item,
        item_id,
        user_id=int(session["user_id"]),
        amount_cents=amount_cents,
        category=category,
        taxable_fed=payload.get("taxable_fed"),
        taxable_ca=payload.get("taxable_ca"),
        taxable_ny=payload.get("taxable_ny"),
        taxable_fica=payload.get("taxable_fica"),
        exclude=payload.get("exclude"),
        reason=reason,
    )
    if updated is None:
        return _json_response({"error": "Line item not found"}, status=404)
    if updated.get("tax_year"):
        await request.app[PARSE_SERVICE_KEY].reconcile_year(int(updated["tax_year"]))
        updated = await asyncio.to_thread(request.app[DB_KEY].get_line_item, item_id) or updated
    return _json_response({"line_item": updated})


async def handle_confirm_line_item(request: web.Request) -> web.Response:
    item_id = _parse_pos_int(request.match_info["item_id"])
    if item_id is None:
        return _json_response({"error": "Invalid line item ID"}, status=400)
    session = request[SESSION_KEY]
    updated = await asyncio.to_thread(
        request.app[DB_KEY].confirm_line_item,
        item_id,
        user_id=int(session["user_id"]),
    )
    if updated is None:
        return _json_response({"error": "Line item not found"}, status=404)
    return _json_response({"line_item": updated})


async def handle_list_accounts(request: web.Request) -> web.Response:
    accounts = await asyncio.to_thread(request.app[DB_KEY].list_accounts, active_only=False)
    return _json_response({"accounts": accounts})


async def handle_upsert_account(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    institution = str(payload.get("institution") or "").strip()
    account_label = str(payload.get("account_label") or "").strip()
    owner = str(payload.get("owner") or "joint").strip()
    tax_wrapper = str(payload.get("tax_wrapper") or "taxable").strip()
    if not institution or not account_label:
        return _json_response({"error": "institution and account_label are required"}, status=400)
    if owner not in _ALLOWED_OWNERS or tax_wrapper not in _ALLOWED_WRAPPERS:
        return _json_response({"error": "Invalid owner or tax_wrapper"}, status=400)
    assumptions = payload.get("assumptions_json") or {}
    if not isinstance(assumptions, dict):
        return _json_response({"error": "assumptions_json must be an object"}, status=400)

    acct = await asyncio.to_thread(
        request.app[DB_KEY].upsert_account,
        institution=institution,
        account_label=account_label,
        account_last4=str(payload.get("account_last4") or "").strip()[:12],
        owner=owner,
        tax_wrapper=tax_wrapper,
        plan_number=str(payload.get("plan_number") or "").strip()[:24],
        assumptions_json=assumptions,
    )
    return _json_response({"account": acct})


async def handle_update_account(request: web.Request) -> web.Response:
    account_id = _parse_pos_int(request.match_info["account_id"])
    if account_id is None:
        return _json_response({"error": "Invalid account ID"}, status=400)
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    owner = payload.get("owner")
    if owner is not None and owner not in _ALLOWED_OWNERS:
        return _json_response({"error": "Invalid owner"}, status=400)
    tax_wrapper = payload.get("tax_wrapper")
    if tax_wrapper is not None and tax_wrapper not in _ALLOWED_WRAPPERS:
        return _json_response({"error": "Invalid tax_wrapper"}, status=400)
    assumptions = payload.get("assumptions_json")
    if assumptions is not None and not isinstance(assumptions, dict):
        return _json_response({"error": "assumptions_json must be an object"}, status=400)
    updated = await asyncio.to_thread(
        request.app[DB_KEY].update_account,
        account_id,
        account_label=payload.get("account_label"),
        owner=owner,
        tax_wrapper=tax_wrapper,
        assumptions_json=assumptions,
        is_active=payload.get("is_active"),
    )
    if updated is None:
        return _json_response({"error": "Account not found"}, status=404)
    return _json_response({"account": updated})


async def handle_list_label_mappings(request: web.Request) -> web.Response:
    inst = request.query.get("institution", "").strip() or None
    mappings = await asyncio.to_thread(request.app[DB_KEY].list_label_mappings, inst)
    return _json_response({"label_mappings": mappings})


async def handle_upsert_label_mapping(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    inst = str(payload.get("institution") or "").strip()
    raw_label = str(payload.get("raw_label") or "").strip()
    mapped_cat = str(payload.get("mapped_category") or "").strip()
    if not inst or not raw_label or not mapped_cat:
        return _json_response(
            {"error": "institution, raw_label, and mapped_category are required"},
            status=400,
        )
    mapping = await asyncio.to_thread(
        request.app[DB_KEY].upsert_label_mapping,
        institution=inst,
        raw_label=raw_label,
        mapped_category=mapped_cat,
        taxable_fed=bool(payload.get("taxable_fed", True)),
        taxable_ca=bool(payload.get("taxable_ca", True)),
        taxable_ny=bool(payload.get("taxable_ny", False)),
        taxable_fica=bool(payload.get("taxable_fica", False)),
        explanation=str(payload.get("explanation") or ""),
    )
    return _json_response({"label_mapping": mapping})


async def handle_auto_filing_preview(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request, allow_empty=True)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    doc_ids = payload.get("doc_ids")
    if doc_ids is not None and not isinstance(doc_ids, list):
        return _json_response({"error": "doc_ids must be an array"}, status=400)
    previews = await request.app[AUTO_FILER_KEY].preview_moves(doc_ids=doc_ids)
    return _json_response({"previews": previews})


async def handle_auto_filing_apply(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    doc_ids = payload.get("doc_ids")
    if doc_ids is not None and not isinstance(doc_ids, list):
        return _json_response({"error": "doc_ids must be an array"}, status=400)
    session = request[SESSION_KEY]
    try:
        result = await request.app[AUTO_FILER_KEY].apply_moves(
            doc_ids=doc_ids,
            initiated_by=str(session.get("username") or "user"),
        )
    except NextcloudError as exc:
        return _json_response({"error": str(exc)}, status=502)
    return _json_response(result)


async def handle_auto_filing_history(request: web.Request) -> web.Response:
    logs = await asyncio.to_thread(request.app[DB_KEY].list_move_logs, 100)
    return _json_response({"moves": logs})


async def handle_auto_filing_undo(request: web.Request) -> web.Response:
    move_id = _parse_pos_int(request.match_info["move_id"])
    if move_id is None:
        return _json_response({"error": "Invalid move ID"}, status=400)
    session = request[SESSION_KEY]
    try:
        result = await request.app[AUTO_FILER_KEY].undo_move(
            move_id,
            initiated_by=str(session.get("username") or "user"),
        )
    except LookupError:
        return _json_response({"error": "Move record not found"}, status=404)
    except ValueError as exc:
        return _json_response({"error": str(exc)}, status=400)
    except NextcloudError as exc:
        return _json_response({"error": str(exc)}, status=502)
    return _json_response(result)


def _collect_repo_detected_states(docs: list[dict[str, Any]], grants: list[dict[str, Any]]) -> list[str]:
    detected: set[str] = set()
    for d in docs:
        dmeta = d.get("parse_metadata_json") or {}
        if isinstance(dmeta, dict):
            for st_raw in dmeta.get("detected_states") or []:
                norm = normalize_state_code(st_raw)
                if norm:
                    detected.add(norm)
    for g in grants:
        if int(g.get("ny_workdays") or 0) > 0 or float(g.get("ny_allocation_pct") or 0) > 0:
            detected.add("NY")
        allocs = g.get("state_allocations_json") or {}
        if isinstance(allocs, dict):
            for raw_st, pct in allocs.items():
                if float(pct or 0) > 0:
                    norm = normalize_state_code(raw_st)
                    if norm:
                        detected.add(norm)
    return sorted(detected)


async def handle_get_household_settings(request: web.Request) -> web.Response:
    db = request.app[DB_KEY]
    settings = (
        await asyncio.to_thread(db.get_household_settings)
        if callable(getattr(db, "get_household_settings", None))
        else dict(DEFAULT_HOUSEHOLD_SETTINGS)
    )
    docs = await asyncio.to_thread(db.list_documents, include_archived=False)
    grants = await asyncio.to_thread(db.list_rsu_grants) if callable(getattr(db, "list_rsu_grants", None)) else []
    detected = _collect_repo_detected_states(docs, grants)
    resolution = resolve_active_states(
        detected_states=detected,
        state_settings=settings.get("state_settings"),
    )
    return _json_response(
        {
            "settings": settings,
            "state_catalog": [STATE_CATALOG[k] for k in ALL_STATE_CODES],
            **resolution,
        }
    )


async def handle_update_household_settings(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    raw_settings = payload.get("settings", payload)
    try:
        validated = validate_household_settings_payload(raw_settings)
    except ValueError as exc:
        return _json_response({"error": str(exc)}, status=400)

    db = request.app[DB_KEY]
    if callable(getattr(db, "save_household_settings", None)):
        saved = await asyncio.to_thread(db.save_household_settings, validated)
    else:
        saved = validated
    docs = await asyncio.to_thread(db.list_documents, include_archived=False)
    grants = await asyncio.to_thread(db.list_rsu_grants) if callable(getattr(db, "list_rsu_grants", None)) else []
    detected = _collect_repo_detected_states(docs, grants)
    resolution = resolve_active_states(
        detected_states=detected,
        state_settings=saved.get("state_settings"),
    )
    return _json_response(
        {
            "settings": saved,
            "state_catalog": [STATE_CATALOG[k] for k in ALL_STATE_CODES],
            **resolution,
        }
    )


async def handle_tax_summary(request: web.Request) -> web.Response:
    tax_year = _parse_tax_engine_year_param(request.match_info["tax_year"])
    if tax_year is None:
        return _json_response(
            {"error": "Invalid or unsupported tax_year; tax engine supports 2025-2099"},
            status=400,
        )

    raw_price = request.query.get("scenario_price_cents", "").strip()
    scenario_price: int | None = None
    if raw_price:
        try:
            scenario_price = int(raw_price)
            if scenario_price < 0:
                raise ValueError("negative")
        except ValueError:
            return _json_response({"error": "Invalid scenario_price_cents"}, status=400)

    schedule_ai = request.query.get("schedule_ai", "").strip() in ("1", "true")
    include_projected = request.query.get("include_projected_rsus", "1").strip() not in ("0", "false")
    raw_fed_rate = request.query.get("rsu_fed_rate", "").strip()
    try:
        rsu_fed_rate = Decimal(raw_fed_rate) if raw_fed_rate else Decimal("0.22")
        if not (Decimal("0") <= rsu_fed_rate <= Decimal("0.50")):
            raise ValueError("out of range")
    except Exception:
        return _json_response({"error": "Invalid rsu_fed_rate"}, status=400)

    summary = await asyncio.to_thread(
        request.app[TAX_SUMMARY_SERVICE_KEY].get_year_summary,
        tax_year,
        scenario_price_cents=scenario_price,
        schedule_ai=schedule_ai,
        rsu_fed_rate=rsu_fed_rate,
        include_projected_rsus=include_projected,
    )
    return _json_response(summary)


async def handle_tax_waterfall(request: web.Request) -> web.Response:
    tax_year = _parse_tax_engine_year_param(request.match_info["tax_year"])
    if tax_year is None:
        return _json_response(
            {"error": "Invalid or unsupported tax_year; tax engine supports 2025-2099"},
            status=400,
        )
    waterfall = await asyncio.to_thread(
        request.app[TAX_SUMMARY_SERVICE_KEY].get_waterfall, tax_year
    )
    return _json_response(waterfall)


async def handle_line_item_provenance(request: web.Request) -> web.Response:
    item_id = _parse_pos_int(request.match_info["item_id"])
    if item_id is None:
        return _json_response({"error": "Invalid line item ID"}, status=400)
    masked = request.query.get("reveal") != "1"
    prov = await asyncio.to_thread(
        request.app[TAX_SUMMARY_SERVICE_KEY].get_line_item_provenance,
        item_id,
        masked=masked,
    )
    if prov is None:
        return _json_response({"error": "Line item not found"}, status=404)
    return _json_response(prov)


async def handle_get_tax_config(request: web.Request) -> web.Response:
    tax_year = _parse_tax_year_param(request.match_info["tax_year"])
    if tax_year is None:
        return _json_response({"error": "Invalid tax_year"}, status=400)
    row = await asyncio.to_thread(request.app[DB_KEY].get_tax_config, tax_year)
    cfg = (
        row["config_json"]
        if row and isinstance(row.get("config_json"), dict) and row["config_json"]
        else get_default_tax_config(tax_year)
    )
    return _json_response({"tax_year": tax_year, "config": cfg, "is_default": row is None})


async def handle_update_tax_config(request: web.Request) -> web.Response:
    tax_year = _parse_tax_year_param(request.match_info["tax_year"])
    if tax_year is None:
        return _json_response({"error": "Invalid tax_year"}, status=400)
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    raw_cfg = payload.get("config", payload)
    if not isinstance(raw_cfg, dict):
        return _json_response({"error": "config must be an object"}, status=400)
    try:
        validated = validate_tax_config({**raw_cfg, "tax_year": tax_year})
    except ValueError as exc:
        return _json_response({"error": str(exc)}, status=400)
    row = await asyncio.to_thread(request.app[DB_KEY].upsert_tax_config, tax_year, validated)
    return _json_response({"tax_year": tax_year, "config": row["config_json"]})


async def handle_get_prior_year(request: web.Request) -> web.Response:
    tax_year = _parse_tax_year_param(request.match_info["tax_year"])
    if tax_year is None:
        return _json_response({"error": "Invalid tax_year"}, status=400)
    row = await asyncio.to_thread(request.app[DB_KEY].get_prior_year_return, tax_year)
    return _json_response({"tax_year": tax_year, "prior_year_return": row})


async def handle_upsert_prior_year(request: web.Request) -> web.Response:
    tax_year = _parse_tax_year_param(request.match_info["tax_year"])
    if tax_year is None:
        return _json_response({"error": "Invalid tax_year"}, status=400)
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    int_fields = (
        "fed_agi_cents",
        "fed_total_tax_cents",
        "ca_agi_cents",
        "ca_total_tax_cents",
        "ny_agi_cents",
        "ny_total_tax_cents",
        "fed_cap_loss_carryforward_cents",
        "ca_cap_loss_carryforward_cents",
    )
    for field_name in int_fields:
        if field_name in payload and not _is_int(payload[field_name]):
            return _json_response({"error": f"{field_name} must be an integer"}, status=400)
    if "state_returns_json" in payload and not isinstance(payload["state_returns_json"], dict):
        return _json_response({"error": "state_returns_json must be an object"}, status=400)
    row = await asyncio.to_thread(request.app[DB_KEY].upsert_prior_year_return, tax_year, payload)
    return _json_response({"prior_year_return": row})


async def handle_list_estimated_payments(request: web.Request) -> web.Response:
    tax_year = _parse_tax_year_param(request.match_info["tax_year"])
    if tax_year is None:
        return _json_response({"error": "Invalid tax_year"}, status=400)
    payments = await asyncio.to_thread(request.app[DB_KEY].list_estimated_payments, tax_year)
    return _json_response({"estimated_payments": payments})


async def handle_create_estimated_payment(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    tax_year = payload.get("tax_year")
    if not _is_int(tax_year) or not (2000 <= tax_year <= 2099):
        return _json_response({"error": "Invalid tax_year"}, status=400)
    jurisdiction_raw = str(payload.get("jurisdiction") or "").strip()
    if jurisdiction_raw.lower() == "federal":
        jurisdiction = "federal"
    elif jurisdiction_raw.lower() in ("california", "new_york"):
        jurisdiction = jurisdiction_raw.lower()
    else:
        st_code = normalize_state_code(jurisdiction_raw)
        jurisdiction = st_code if st_code in ALL_STATE_CODES else jurisdiction_raw
    if jurisdiction not in _ALLOWED_JURISDICTIONS:
        return _json_response({"error": "Invalid jurisdiction"}, status=400)
    amount_cents = payload.get("amount_cents")
    if not _is_int(amount_cents) or amount_cents < 0:
        return _json_response({"error": "amount_cents must be a non-negative integer"}, status=400)
    try:
        pmt_date = _parse_optional_date(payload.get("payment_date"))
    except ValueError:
        return _json_response({"error": "Invalid payment_date"}, status=400)
    if pmt_date is None:
        return _json_response({"error": "payment_date is required"}, status=400)
    quarter = payload.get("quarter")
    if quarter is not None and (not _is_int(quarter) or not (1 <= quarter <= 4)):
        return _json_response({"error": "quarter must be 1..4"}, status=400)
    row = await asyncio.to_thread(
        request.app[DB_KEY].create_estimated_payment,
        tax_year=tax_year,
        jurisdiction=jurisdiction,
        payment_date=pmt_date,
        amount_cents=amount_cents,
        quarter=quarter,
        notes=payload.get("notes"),
    )
    return _json_response({"estimated_payment": row})


async def handle_delete_estimated_payment(request: web.Request) -> web.Response:
    payment_id = _parse_pos_int(request.match_info["payment_id"])
    if payment_id is None:
        return _json_response({"error": "Invalid payment ID"}, status=400)
    deleted = await asyncio.to_thread(request.app[DB_KEY].delete_estimated_payment, payment_id)
    if not deleted:
        return _json_response({"error": "Estimated payment not found"}, status=404)
    return _json_response({"status": "ok"})


async def handle_list_rsu_grants(request: web.Request) -> web.Response:
    db = request.app[DB_KEY]
    grants = await asyncio.to_thread(db.list_rsu_grants)
    vests = await asyncio.to_thread(db.list_rsu_vests)
    vests_by_grant: dict[int, list[dict[str, Any]]] = {}
    for v in vests:
        vests_by_grant.setdefault(int(v["grant_id"]), []).append(v)
    enriched = []
    for g in grants:
        ca_pct, ny_pct = compute_grant_allocation(g)
        enriched.append(
            {
                **g,
                "effective_ca_pct": str(ca_pct),
                "effective_ny_pct": str(ny_pct),
                "vests": vests_by_grant.get(int(g["id"]), []),
            }
        )
    return _json_response({"grants": enriched})


async def handle_upsert_rsu_grant(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    grant_label = str(payload.get("grant_label") or "").strip()
    if not grant_label:
        return _json_response({"error": "grant_label is required"}, status=400)
    owner = str(payload.get("owner") or "user").strip()
    if owner not in ("user", "spouse"):
        return _json_response({"error": "owner must be user or spouse"}, status=400)
    try:
        compute_grant_allocation(payload)
        grant_dt = _parse_optional_date(payload.get("grant_date"))
    except ValueError as exc:
        return _json_response({"error": str(exc)}, status=400)

    if "state_allocations_json" in payload and not isinstance(payload["state_allocations_json"], dict):
        return _json_response({"error": "state_allocations_json must be an object"}, status=400)

    grant = await asyncio.to_thread(
        request.app[DB_KEY].upsert_rsu_grant,
        {**payload, "grant_label": grant_label, "owner": owner, "grant_date": grant_dt},
    )
    return _json_response({"grant": grant})


async def handle_update_rsu_grant(request: web.Request) -> web.Response:
    grant_id = _parse_pos_int(request.match_info["grant_id"])
    if grant_id is None:
        return _json_response({"error": "Invalid grant ID"}, status=400)
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    existing = await asyncio.to_thread(request.app[DB_KEY].get_rsu_grant, grant_id)
    if existing is None:
        return _json_response({"error": "RSU grant not found"}, status=404)
    merged = {**existing, **payload}
    try:
        compute_grant_allocation(merged)
        if "grant_date" in payload:
            payload["grant_date"] = _parse_optional_date(payload.get("grant_date"))
    except ValueError as exc:
        return _json_response({"error": str(exc)}, status=400)
    updated = await asyncio.to_thread(request.app[DB_KEY].update_rsu_grant, grant_id, payload)
    return _json_response({"grant": updated})


async def handle_upsert_rsu_vest(request: web.Request) -> web.Response:
    grant_id = _parse_pos_int(request.match_info["grant_id"])
    if grant_id is None:
        return _json_response({"error": "Invalid grant ID"}, status=400)
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    try:
        vest_date = _parse_optional_date(payload.get("vest_date"))
        shares = _parse_decimal_str(payload.get("shares"))
    except (ValueError, Exception):
        return _json_response({"error": "Invalid vest_date or shares"}, status=400)
    if vest_date is None or shares is None or shares < 0:
        return _json_response({"error": "vest_date and non-negative shares are required"}, status=400)
    status = str(payload.get("status") or "projected").strip()
    if status not in _ALLOWED_VEST_STATUSES:
        return _json_response({"error": "Invalid vest status"}, status=400)

    grant = await asyncio.to_thread(request.app[DB_KEY].get_rsu_grant, grant_id)
    if grant is None:
        return _json_response({"error": "RSU grant not found"}, status=404)
    vest = await asyncio.to_thread(
        request.app[DB_KEY].upsert_rsu_vest,
        {**payload, "grant_id": grant_id, "vest_date": vest_date, "shares": shares, "status": status},
    )
    return _json_response({"vest": vest})


async def handle_update_rsu_vest(request: web.Request) -> web.Response:
    vest_id = _parse_pos_int(request.match_info["vest_id"])
    if vest_id is None:
        return _json_response({"error": "Invalid vest ID"}, status=400)
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    if "status" in payload and payload["status"] not in _ALLOWED_VEST_STATUSES:
        return _json_response({"error": "Invalid vest status"}, status=400)
    try:
        if "vest_date" in payload:
            payload["vest_date"] = _parse_optional_date(payload["vest_date"])
        if "shares" in payload:
            s = _parse_decimal_str(payload["shares"])
            if s is None or s < 0:
                raise ValueError("shares")
            payload["shares"] = s
        for int_key in (
            "actual_fmv_cents",
            "actual_gross_cents",
            "sale_price_cents",
            "total_taxes_cents",
        ):
            if int_key in payload and payload[int_key] is not None:
                if not _is_int(payload[int_key]) or payload[int_key] < 0:
                    raise ValueError(int_key)
    except (ValueError, Exception):
        return _json_response({"error": "Invalid vest update field"}, status=400)
    updated = await asyncio.to_thread(request.app[DB_KEY].update_rsu_vest, vest_id, payload)
    if updated is None:
        return _json_response({"error": "RSU vest not found"}, status=404)
    return _json_response({"vest": updated})


async def handle_delete_rsu_vest(request: web.Request) -> web.Response:
    vest_id = _parse_pos_int(request.match_info["vest_id"])
    if vest_id is None:
        return _json_response({"error": "Invalid vest ID"}, status=400)
    deleted = await asyncio.to_thread(request.app[DB_KEY].delete_rsu_vest, vest_id)
    if not deleted:
        return _json_response({"error": "RSU vest not found"}, status=404)
    return _json_response({"status": "ok"})


async def handle_withholding_plan(request: web.Request) -> web.Response:
    payload, err_resp = await _read_json_body(request)
    if err_resp is not None:
        return err_resp
    assert payload is not None
    try:
        plan = await asyncio.to_thread(
            request.app[TAX_SUMMARY_SERVICE_KEY].run_withholding_plan, payload
        )
    except (ValueError, TypeError, ArithmeticError) as exc:
        return _json_response({"error": str(exc)}, status=400)
    return _json_response(plan)


async def handle_index(request: web.Request) -> web.Response:
    loaded = await asyncio.to_thread(_read_static_file, request.app[STATIC_ROOT_KEY], ["index.html"])
    if loaded is None:
        return web.Response(status=404, text="Not found")
    data, content_type = loaded
    return _build_static_response(data, content_type)


async def handle_favicon(_request: web.Request) -> web.Response:
    """Avoid a noisy browser-generated 404 when no branded icon is configured."""
    return web.Response(status=204)


async def handle_static(request: web.Request) -> web.Response:
    parts = _validate_static_tail(request.match_info.get("tail", ""))
    if parts is None:
        return web.Response(status=404, text="Not found")
    loaded = await asyncio.to_thread(_read_static_file, request.app[STATIC_ROOT_KEY], parts)
    if loaded is None:
        return web.Response(status=404, text="Not found")
    data, content_type = loaded
    return _build_static_response(data, content_type)


def _register_background_sync(app: web.Application) -> None:
    async def _on_startup(target_app: web.Application) -> None:
        stop_event = asyncio.Event()
        target_app[BG_STOP_EVENT_KEY] = stop_event
        target_app[BG_TASK_KEY] = asyncio.create_task(
            target_app[SYNC_SERVICE_KEY].run_background_loop(
                target_app[CONFIG_KEY].nextcloud_sync_interval_seconds,
                stop_event,
            )
        )

    async def _on_cleanup(target_app: web.Application) -> None:
        stop_event = target_app.get(BG_STOP_EVENT_KEY)
        task = target_app.get(BG_TASK_KEY)
        if stop_event is not None:
            stop_event.set()
        if task is not None:
            try:
                await asyncio.wait_for(task, timeout=5.0)
            except asyncio.TimeoutError:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    app.on_startup.append(_on_startup)
    app.on_cleanup.append(_on_cleanup)


def create_app(
    config: AppConfig,
    db: Any,
    sync_service: SyncService,
    pdf_cache: SafePdfCache,
    nextcloud_client: Any,
    static_dir: str | Path | None = None,
    start_background_sync: bool = False,
    login_rate_limiter: SlidingWindowRateLimiter | None = None,
    api_rate_limiter: SlidingWindowRateLimiter | None = None,
    parse_service: ParseService | None = None,
    auto_filer: AutoFiler | None = None,
    tax_summary_service: TaxSummaryService | None = None,
) -> web.Application:
    """Create the hardened aiohttp web application for w2fu."""
    # TODO(security): OAuth2/OIDC SSO and MFA (TOTP/WebAuthn) are deferred to a future phase;
    # Phase 1 protects all non-public endpoints with Argon2id login, hardened sessions, CSRF,
    # same-origin enforcement, and sliding-window rate limiting behind TLS reverse proxy.
    if static_dir is None:
        env_static = os.environ.get("STATIC_DIR", "").strip()
        resolved_static_root = (
            Path(env_static).resolve()
            if env_static
            else (Path(__file__).resolve().parent.parent / "static").resolve()
        )
    else:
        resolved_static_root = Path(static_dir).resolve()

    app = web.Application(
        client_max_size=MAX_PDF_BYTES + 2 * 1024 * 1024,
        middlewares=[
            security_headers_middleware,
            method_allowlist_middleware,
            origin_and_rate_limit_middleware,
            auth_and_csrf_middleware,
        ],
    )
    app[CONFIG_KEY] = config
    app[DB_KEY] = db
    app[SYNC_SERVICE_KEY] = sync_service
    app[PARSE_SERVICE_KEY] = parse_service or ParseService(
        db,
        ParserRegistry(),
        OllamaTier2Parser(config),
        AccountRegistry(db),
    )
    app[AUTO_FILER_KEY] = auto_filer or AutoFiler(db, nextcloud_client)
    app[TAX_SUMMARY_SERVICE_KEY] = tax_summary_service or TaxSummaryService(db)
    app[PDF_CACHE_KEY] = pdf_cache
    app[NC_CLIENT_KEY] = nextcloud_client
    app[STATIC_ROOT_KEY] = resolved_static_root
    app[API_LIMITER_KEY] = api_rate_limiter or SlidingWindowRateLimiter(120, 60)
    app[LOGIN_LIMITER_KEY] = login_rate_limiter or SlidingWindowRateLimiter(10, 60)
    app[LOGIN_IP_LIMITER_KEY] = SlidingWindowRateLimiter(30, 60)

    app.router.add_get("/api/health", handle_health, allow_head=False)
    app.router.add_post("/api/auth/login", handle_login)
    app.router.add_post("/api/auth/logout", handle_logout)
    app.router.add_get("/api/auth/me", handle_me, allow_head=False)
    app.router.add_get("/api/config/nextcloud", handle_config_nextcloud, allow_head=False)
    app.router.add_get("/api/settings/household", handle_get_household_settings, allow_head=False)
    app.router.add_post("/api/settings/household", handle_update_household_settings)
    app.router.add_post("/api/sync", handle_sync)
    app.router.add_post("/api/documents/upload", handle_upload)
    app.router.add_get("/api/documents", handle_list_documents, allow_head=False)
    app.router.add_get("/api/documents/{doc_id}", handle_get_document, allow_head=False)
    app.router.add_get("/api/documents/{doc_id}/download", handle_download_document, allow_head=False)
    app.router.add_post("/api/documents/{doc_id}/reextract", handle_reextract_document)
    app.router.add_post("/api/documents/{doc_id}/tax-year", handle_update_tax_year)
    app.router.add_post("/api/documents/{doc_id}/parse", handle_parse_document)
    app.router.add_post("/api/documents/parse-all", handle_parse_all)
    app.router.add_get("/api/documents/{doc_id}/line-items", handle_list_document_line_items, allow_head=False)
    app.router.add_post("/api/line-items/{item_id}/override", handle_override_line_item)
    app.router.add_post("/api/line-items/{item_id}/confirm", handle_confirm_line_item)
    app.router.add_get("/api/line-items/{item_id}/provenance", handle_line_item_provenance, allow_head=False)
    app.router.add_get("/api/accounts", handle_list_accounts, allow_head=False)
    app.router.add_post("/api/accounts", handle_upsert_account)
    app.router.add_post("/api/accounts/{account_id}/update", handle_update_account)
    app.router.add_get("/api/label-mappings", handle_list_label_mappings, allow_head=False)
    app.router.add_post("/api/label-mappings", handle_upsert_label_mapping)
    app.router.add_post("/api/auto-filing/preview", handle_auto_filing_preview)
    app.router.add_post("/api/auto-filing/apply", handle_auto_filing_apply)
    app.router.add_get("/api/auto-filing/history", handle_auto_filing_history, allow_head=False)
    app.router.add_post("/api/auto-filing/{move_id}/undo", handle_auto_filing_undo)
    app.router.add_get("/api/tax/{tax_year}/summary", handle_tax_summary, allow_head=False)
    app.router.add_get("/api/tax/{tax_year}/waterfall", handle_tax_waterfall, allow_head=False)
    app.router.add_get("/api/tax-configs/{tax_year}", handle_get_tax_config, allow_head=False)
    app.router.add_post("/api/tax-configs/{tax_year}", handle_update_tax_config)
    app.router.add_get("/api/prior-year/{tax_year}", handle_get_prior_year, allow_head=False)
    app.router.add_post("/api/prior-year/{tax_year}", handle_upsert_prior_year)
    app.router.add_get("/api/estimated-payments/{tax_year}", handle_list_estimated_payments, allow_head=False)
    app.router.add_post("/api/estimated-payments", handle_create_estimated_payment)
    app.router.add_post("/api/estimated-payments/{payment_id}/delete", handle_delete_estimated_payment)
    app.router.add_get("/api/rsu/grants", handle_list_rsu_grants, allow_head=False)
    app.router.add_post("/api/rsu/grants", handle_upsert_rsu_grant)
    app.router.add_post("/api/rsu/grants/{grant_id}/update", handle_update_rsu_grant)
    app.router.add_post("/api/rsu/grants/{grant_id}/vests", handle_upsert_rsu_vest)
    app.router.add_post("/api/rsu/vests/{vest_id}/update", handle_update_rsu_vest)
    app.router.add_post("/api/rsu/vests/{vest_id}/delete", handle_delete_rsu_vest)
    app.router.add_post("/api/withholding/plan", handle_withholding_plan)
    app.router.add_get("/", handle_index, allow_head=False)
    app.router.add_get("/favicon.ico", handle_favicon, allow_head=False)
    app.router.add_get("/static/{tail:.*}", handle_static, allow_head=False)

    if start_background_sync:
        _register_background_sync(app)

    async def _close_db_on_cleanup(target_app: web.Application) -> None:
        close_fn = getattr(target_app[DB_KEY], "close", None)
        if callable(close_fn):
            await asyncio.to_thread(close_fn)

    app.on_cleanup.append(_close_db_on_cleanup)

    return app


def main() -> None:
    """Load configuration, wire dependencies, optionally seed admin user, and run aiohttp server."""
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    config = load_config()
    db = Database(config.database_dsn)

    admin_username = config.admin_username
    admin_password = config.admin_password
    if admin_username and admin_password:
        validate_password_policy(admin_password)
        db.ensure_admin_user(admin_username, hash_password(admin_password))
    elif admin_username and not admin_password:
        logger.info("Admin username configured without initial password; skipping admin user seeding")

    pdf_cache = SafePdfCache(config.cache_dir)
    nextcloud_client = NextcloudWebDavClient(
        config.nextcloud_url,
        config.nextcloud_username,
        config.nextcloud_app_password,
        config.nextcloud_tax_path,
    )
    parse_service = ParseService(
        db,
        ParserRegistry(),
        OllamaTier2Parser(config),
        AccountRegistry(db),
    )
    auto_filer = AutoFiler(db, nextcloud_client)
    tax_summary_service = TaxSummaryService(db)
    sync_service = SyncService(
        db,
        nextcloud_client,
        pdf_cache,
        nextcloud_app_password_for_redaction=config.nextcloud_app_password,
        parse_service=parse_service,
        auto_filer=auto_filer,
        auto_file_on_sync=config.auto_file_on_sync,
    )
    app = create_app(
        config,
        db,
        sync_service,
        pdf_cache,
        nextcloud_client,
        start_background_sync=True,
        parse_service=parse_service,
        auto_filer=auto_filer,
        tax_summary_service=tax_summary_service,
    )
    web.run_app(app, host=config.listen_host, port=config.listen_port)


if __name__ == "__main__":
    main()
