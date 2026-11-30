from __future__ import annotations

from dataclasses import dataclass, field
import os
from typing import Mapping
from urllib.parse import quote_plus, unquote, urlparse


def normalize_nextcloud_path(raw: str) -> str:
    """Normalize and validate a Nextcloud WebDAV folder path against traversal."""
    if not isinstance(raw, str):
        raise ValueError("Nextcloud path must be a string")

    stripped = raw.strip()
    if not stripped:
        raise ValueError("Nextcloud path must not be empty")

    unquoted = unquote(stripped)
    for candidate in (stripped, unquoted):
        if "\x00" in candidate:
            raise ValueError("Invalid Nextcloud path: null byte not allowed")
        if "\\" in candidate:
            raise ValueError("Invalid Nextcloud path: backslash is not allowed")
        for segment in candidate.split("/"):
            if segment == "..":
                raise ValueError("Invalid Nextcloud path: path traversal ('..') is not allowed")

    segments = [seg for seg in stripped.split("/") if seg and seg != "."]
    if not segments:
        return "/"
    return "/" + "/".join(segments)


def _require_non_empty(env: Mapping[str, str], name: str) -> str:
    val = env.get(name, "").strip()
    if not val:
        raise ValueError(f"Required environment variable {name} is missing or empty")
    return val


def _parse_bool(raw: str | None, default: bool, name: str) -> bool:
    if raw is None or raw.strip() == "":
        return default
    lowered = raw.strip().lower()
    if lowered in ("1", "true", "yes", "on"):
        return True
    if lowered in ("0", "false", "no", "off"):
        return False
    raise ValueError(f"Invalid boolean value for {name}: {raw!r}")


def _parse_int(
    raw: str | None,
    default: int,
    name: str,
    *,
    min_value: int,
    max_value: int | None = None,
) -> int:
    if raw is None or raw.strip() == "":
        return default
    try:
        parsed = int(raw.strip())
    except ValueError as exc:
        raise ValueError(f"Invalid integer value for {name}: {raw!r}") from exc
    if parsed < min_value or (max_value is not None and parsed > max_value):
        raise ValueError(f"{name} out of allowed range: {parsed}")
    return parsed


def _validate_url(raw: str, name: str, allowed_schemes: tuple[str, ...]) -> str:
    cleaned = raw.strip().rstrip("/")
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in allowed_schemes:
        schemes_label = "/".join(allowed_schemes)
        raise ValueError(f"{name} must use {schemes_label} URL scheme")
    if not parsed.netloc:
        raise ValueError(f"{name} must include a valid host")
    if parsed.username or parsed.password:
        raise ValueError(f"{name} must not embed credentials in URL")
    return cleaned


@dataclass(frozen=True)
class AppConfig:
    database_host: str
    database_port: int
    database_name: str
    database_user: str
    database_password: str = field(repr=False)
    nextcloud_url: str
    nextcloud_username: str
    nextcloud_app_password: str = field(repr=False)
    nextcloud_tax_path: str
    nextcloud_sync_interval_seconds: int = 300
    cache_dir: str = "/data/cache"
    listen_host: str = "127.0.0.1"
    listen_port: int = 8080
    session_ttl_hours: int = 24
    secure_cookies: bool = True
    llm_fallback_enabled: bool = False
    ollama_base_url: str = "http://ollama:11434"
    llm_fallback_model: str = "qwen2.5:7b"
    ollama_keep_alive: str = "5m"
    auto_file_on_sync: bool = False
    admin_username: str | None = None
    admin_password: str | None = field(default=None, repr=False)
    app_origin: str = "https://w2fu.example.com"

    @property
    def database_dsn(self) -> str:
        user = quote_plus(self.database_user)
        password = quote_plus(self.database_password)
        dbname = quote_plus(self.database_name)
        return f"postgresql://{user}:{password}@{self.database_host}:{self.database_port}/{dbname}"


def load_config(env: Mapping[str, str] | None = None) -> AppConfig:
    """Load and strictly validate application configuration from environment variables."""
    source = os.environ if env is None else env

    database_password = _require_non_empty(source, "DATABASE_PASSWORD")
    database_host = source.get("DATABASE_HOST", "postgres").strip() or "postgres"
    if any(ch in database_host for ch in ("@", "/", "?", "#", " ")):
        raise ValueError("Invalid DATABASE_HOST")
    database_port = _parse_int(
        source.get("DATABASE_PORT"),
        5432,
        "DATABASE_PORT",
        min_value=1,
        max_value=65535,
    )
    database_name = source.get("DATABASE_NAME", "w2fu").strip() or "w2fu"
    database_user = source.get("DATABASE_USER", "w2fu_app").strip() or "w2fu_app"

    allow_http_nextcloud = source.get("ALLOW_HTTP_NEXTCLOUD_FOR_TESTS", "").strip() == "1"
    allowed_nc_schemes = ("https", "http") if allow_http_nextcloud else ("https",)

    nextcloud_url = _validate_url(
        _require_non_empty(source, "NEXTCLOUD_URL"),
        "NEXTCLOUD_URL",
        allowed_nc_schemes,
    )
    nextcloud_username = _require_non_empty(source, "NEXTCLOUD_USERNAME")
    nextcloud_app_password = _require_non_empty(source, "NEXTCLOUD_APP_PASSWORD")
    raw_tax_path = source.get("NEXTCLOUD_TAX_PATH", "/Taxes")
    nextcloud_tax_path = normalize_nextcloud_path(raw_tax_path)

    nextcloud_sync_interval_seconds = _parse_int(
        source.get("NEXTCLOUD_SYNC_INTERVAL_SECONDS"),
        300,
        "NEXTCLOUD_SYNC_INTERVAL_SECONDS",
        min_value=1,
    )

    cache_dir = source.get("CACHE_DIR", "/data/cache").strip() or "/data/cache"
    listen_host = source.get("LISTEN_HOST", "127.0.0.1").strip() or "127.0.0.1"
    listen_port = _parse_int(
        source.get("LISTEN_PORT"),
        8080,
        "LISTEN_PORT",
        min_value=1,
        max_value=65535,
    )
    session_ttl_hours = _parse_int(
        source.get("SESSION_TTL_HOURS"),
        24,
        "SESSION_TTL_HOURS",
        min_value=1,
        max_value=24 * 90,
    )

    raw_secure_cookies = source.get("SECURE_COOKIES")
    if source.get("ALLOW_INSECURE_TEST_COOKIES", "").strip() == "1":
        secure_cookies = False
    elif raw_secure_cookies is not None and raw_secure_cookies.strip() != "":
        secure_cookies = _parse_bool(raw_secure_cookies, True, "SECURE_COOKIES")
    else:
        secure_cookies = True

    llm_fallback_enabled = _parse_bool(
        source.get("LLM_FALLBACK_ENABLED"),
        False,
        "LLM_FALLBACK_ENABLED",
    )
    ollama_base_url = _validate_url(
        source.get("OLLAMA_BASE_URL", "http://ollama:11434"),
        "OLLAMA_BASE_URL",
        ("http", "https"),
    )
    llm_fallback_model = source.get("LLM_FALLBACK_MODEL", "qwen2.5:7b").strip() or "qwen2.5:7b"
    ollama_keep_alive = source.get("OLLAMA_KEEP_ALIVE", "5m").strip() or "5m"
    auto_file_on_sync = _parse_bool(
        source.get("AUTO_FILE_ON_SYNC"),
        False,
        "AUTO_FILE_ON_SYNC",
    )

    admin_username = (
        source.get("ADMIN_USERNAME", "").strip()
        or source.get("APP_ADMIN_USERNAME", "").strip()
        or None
    )
    admin_password = (
        source.get("ADMIN_PASSWORD", "")
        or source.get("APP_ADMIN_PASSWORD", "")
        or None
    )

    app_origin = _validate_url(
        source.get("APP_ORIGIN", "https://w2fu.example.com"),
        "APP_ORIGIN",
        ("https", "http") if not secure_cookies else ("https",),
    )

    return AppConfig(
        database_host=database_host,
        database_port=database_port,
        database_name=database_name,
        database_user=database_user,
        database_password=database_password,
        nextcloud_url=nextcloud_url,
        nextcloud_username=nextcloud_username,
        nextcloud_app_password=nextcloud_app_password,
        nextcloud_tax_path=nextcloud_tax_path,
        nextcloud_sync_interval_seconds=nextcloud_sync_interval_seconds,
        cache_dir=cache_dir,
        listen_host=listen_host,
        listen_port=listen_port,
        session_ttl_hours=session_ttl_hours,
        secure_cookies=secure_cookies,
        llm_fallback_enabled=llm_fallback_enabled,
        ollama_base_url=ollama_base_url,
        llm_fallback_model=llm_fallback_model,
        ollama_keep_alive=ollama_keep_alive,
        auto_file_on_sync=auto_file_on_sync,
        admin_username=admin_username,
        admin_password=admin_password,
        app_origin=app_origin,
    )
