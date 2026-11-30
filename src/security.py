from __future__ import annotations

from collections import deque
import hashlib
import hmac
import re
import secrets
import threading
import time

from argon2 import PasswordHasher, Type
from argon2.exceptions import Argon2Error

MIN_PASSWORD_LENGTH = 12

SESSION_COOKIE_NAME = "__Host-w2fu_session"

SECURITY_HEADERS: dict[str, str] = {
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self'; "
        "img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; "
        "base-uri 'self'; form-action 'self'"
    ),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}

_PASSWORD_HASHER = PasswordHasher(type=Type.ID)

_SSN_RE = re.compile(r"(?<!\d)(?<!\d-)(\d{3})([- ])(\d{2})\2(\d{4})(?!\2\d)(?!\d)")
_MASKED_SSN_RE = re.compile(
    r"(?:(?:\*{3}|X{3})[- ]?(?:\*{2}|X{2})[- ]?\d{4}|SOC\s+SEC\s+NO\s+\d{4})",
    re.IGNORECASE,
)
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_MASKED_LAST4_RE = re.compile(r"(?:\*{2,}|X{2,})[- ]?[A-Za-z0-9]{4}\b")
_ALNUM_ACCOUNT_RE = re.compile(
    r"\b(?:(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z]\d{2}-\d{5,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{7,16})\b"
)
_ACCOUNT_LABEL_RE = re.compile(
    r"((?:Account(?:\s+(?:No\.?|Number|#))?|Direct\s+Dep\s*#|BANK\s+TRANSIT|Chase\s+Account|Employee\s+ID)\s*:?\s*)([A-Za-z0-9*-]{4,24})",
    re.IGNORECASE,
)
_STREET_ADDRESS_RE = re.compile(
    r"(?im)^\s*\d{1,6}\s+[A-Za-z0-9.\s]{2,45}\b(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Drive|Dr|Lane|Ln|Way|Court|Ct)\b.*$"
)
_CITY_STATE_ZIP_RE = re.compile(
    r"\b[A-Za-z][A-Za-z\s]{1,25},?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?\b"
)
_GROUPED_ACCOUNT_RE = re.compile(
    r"(?<![\d.$])(?<!\d-)(?<!\d,)(\d{2,8}([- ])\d{2,8}(?:\2\d{2,8})*)(?!\d)(?!-\d)(?!\.\d)(?!,\d)"
)
_ACCOUNT_NUMBER_RE = re.compile(
    r"(?<![\d.$])(?<!\d,)(\d{8,16})(?!\d)(?!\.\d)(?!,\d)"
)
_EXCLUDED_GROUP_SHAPES = frozenset(
    {
        (4, 2, 2),  # YYYY-MM-DD dates
        (2, 2, 4),  # MM-DD-YYYY / DD-MM-YYYY dates
        (3, 3, 4),  # US telephone numbers
    }
)


def session_cookie_name(secure: bool) -> str:
    """Return the session cookie name appropriate for HTTPS or local HTTP tests."""
    return SESSION_COOKIE_NAME if secure else "w2fu_session"


def validate_password_policy(password: str) -> None:
    """Validate minimum password length without restricting character sets or length >= 128."""
    # TODO(security): Add leaked-password check (e.g., k-anonymity / HIBP or local bloom filter)
    # when external/offline breach corpus checking is enabled in a later phase.
    # TODO(security): MFA (TOTP/WebAuthn) and OAuth/OIDC SSO are deferred to a future phase;
    # keep password auth hardened with Argon2id + per-IP/account rate limiting in Phase 1.
    if not isinstance(password, str):
        raise ValueError("Password must be a string")
    if len(password) < MIN_PASSWORD_LENGTH:
        raise ValueError(f"Password must be at least {MIN_PASSWORD_LENGTH} characters long")


def hash_password(password: str) -> str:
    """Hash a password using Argon2id."""
    if not isinstance(password, str):
        raise ValueError("Password must be a string")
    return _PASSWORD_HASHER.hash(password)


def verify_password(password_hash: str, password: str) -> bool:
    """Verify a password against an Argon2id hash, returning False on mismatch or invalid hash."""
    if not password_hash or not isinstance(password_hash, str) or not isinstance(password, str):
        return False
    try:
        return bool(_PASSWORD_HASHER.verify(password_hash, password))
    except (Argon2Error, ValueError, TypeError):
        return False


def generate_token(nbytes: int = 32) -> str:
    """Generate a cryptographically random URL-safe token for sessions or CSRF."""
    if nbytes <= 0:
        raise ValueError("nbytes must be positive")
    return secrets.token_urlsafe(nbytes)


def hash_token(token: str) -> str:
    """Hash a raw bearer/session token with SHA-256 hex for database storage and lookup."""
    if not isinstance(token, str):
        raise ValueError("Token must be a string")
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def constant_time_equals(a: str, b: str) -> bool:
    """Compare two strings in constant time without failing on non-ASCII characters."""
    if not isinstance(a, str) or not isinstance(b, str):
        return False
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def _mask_grouped_account(match: re.Match[str]) -> str:
    raw = match.group(1)
    sep = match.group(2)
    groups = raw.split(sep)
    shapes = tuple(len(group) for group in groups)
    digits = "".join(groups)
    total_digits = len(digits)

    if total_digits < 10 or total_digits > 16:
        return raw
    if len(groups) == 2 and sep == " ":
        return raw
    if shapes in _EXCLUDED_GROUP_SHAPES:
        return raw
    return f"****{digits[-4:]}"


def mask_pii(text: str) -> str:
    """Mask SSNs and unambiguous 8-16 digit account/routing numbers while preserving currency and dates."""
    if not text:
        return text
    masked = _SSN_RE.sub(lambda m: f"***-**-{m.group(4)}", text)
    masked = _GROUPED_ACCOUNT_RE.sub(_mask_grouped_account, masked)
    masked = _ACCOUNT_NUMBER_RE.sub(lambda m: f"****{m.group(1)[-4:]}", masked)
    return masked


def mask_pii_in_tables(tables: list[list[list[str | None]]]) -> list[list[list[str | None]]]:
    """Return a copy of extracted PDF tables with PII masked in every non-None cell."""
    return [
        [[mask_pii(cell) if cell is not None else None for cell in row] for row in table]
        for table in tables
    ]


def strip_pii_for_llm(text: str) -> str:
    """Aggressively redact SSNs, account numbers, emails, and addresses before local LLM calls."""
    if not text:
        return text
    redacted = _SSN_RE.sub("[REDACTED_SSN]", text)
    redacted = _MASKED_SSN_RE.sub("[REDACTED_SSN]", redacted)
    redacted = _EMAIL_RE.sub("[REDACTED_EMAIL]", redacted)
    redacted = _ACCOUNT_LABEL_RE.sub(r"\1[REDACTED_ACCOUNT]", redacted)
    redacted = _MASKED_LAST4_RE.sub("[REDACTED_ACCOUNT]", redacted)
    redacted = _ALNUM_ACCOUNT_RE.sub("[REDACTED_ACCOUNT]", redacted)
    redacted = _GROUPED_ACCOUNT_RE.sub(
        lambda m: "[REDACTED_ACCOUNT]" if _mask_grouped_account(m).startswith("****") else m.group(1),
        redacted,
    )
    redacted = _ACCOUNT_NUMBER_RE.sub("[REDACTED_ACCOUNT]", redacted)
    redacted = _STREET_ADDRESS_RE.sub("[REDACTED_ADDRESS]", redacted)
    redacted = _CITY_STATE_ZIP_RE.sub("[REDACTED_LOCATION]", redacted)
    return redacted


class SlidingWindowRateLimiter:
    """Thread-safe in-memory sliding-window rate limiter keyed by client/account identifier."""

    def __init__(self, max_requests: int, window_seconds: int) -> None:
        if max_requests <= 0:
            raise ValueError("max_requests must be positive")
        if window_seconds <= 0:
            raise ValueError("window_seconds must be positive")
        self._max_requests = max_requests
        self._window_seconds = float(window_seconds)
        self._events: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def allow(self, key: str, now: float | None = None) -> bool:
        """Record a request if under the sliding-window limit and return whether it is allowed."""
        ts = time.monotonic() if now is None else float(now)
        cutoff = ts - self._window_seconds

        with self._lock:
            bucket = self._events.get(key)
            if bucket is None:
                bucket = deque()
                self._events[key] = bucket

            while bucket and bucket[0] <= cutoff:
                bucket.popleft()

            if len(bucket) >= self._max_requests:
                return False

            bucket.append(ts)
            return True
