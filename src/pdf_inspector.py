from __future__ import annotations

from dataclasses import dataclass
import hashlib
import io
import os
from pathlib import Path
import re
import tempfile
from typing import Any
import uuid

import pdfplumber
import pypdf

MAX_PDF_BYTES = 25 * 1024 * 1024

_CACHE_FILENAME_RE = re.compile(r"^[0-9a-f]{32}\.pdf$", re.ASCII)


class PdfValidationError(ValueError):
    """Raised when a file fails extension, size, or PDF magic-header validation."""


@dataclass
class PdfInspectionResult:
    """Structured result of validating and extracting text/tables from a PDF."""

    sha256: str
    size_bytes: int
    extraction_status: str
    page_count: int
    text_char_count: int
    pages: list[dict[str, Any]]
    error_message: str | None = None


def validate_pdf_bytes(data: bytes, filename: str) -> str:
    """Validate PDF extension, non-empty size limit, and magic header; return hex SHA-256."""
    if not isinstance(filename, str) or Path(filename).suffix.lower() != ".pdf":
        raise PdfValidationError("Invalid file extension; expected a .pdf filename")

    if not isinstance(data, (bytes, bytearray)):
        raise PdfValidationError("PDF payload must be bytes")
    raw = bytes(data) if isinstance(data, bytearray) else data

    if len(raw) == 0:
        raise PdfValidationError("PDF file is empty (0 bytes)")
    if len(raw) > MAX_PDF_BYTES:
        raise PdfValidationError(
            f"PDF exceeds maximum allowed size of {MAX_PDF_BYTES} bytes"
        )
    if not raw.startswith(b"%PDF-"):
        raise PdfValidationError("Invalid PDF magic header; expected %PDF-")

    # TODO(security): Integrate malware/AV scanning (e.g., ClamAV / ICAP) before caching
    # or inspecting untrusted PDF uploads and Nextcloud sync payloads.
    # TODO(security): Add PDF Content Disarm and Reconstruction (CDR) to strip active
    # content (JavaScript, OpenAction, launch actions, embedded files) prior to storage.
    return hashlib.sha256(raw).hexdigest()


class SafePdfCache:
    """UUID-keyed local PDF cache with strict path-traversal protection and 0o600 storage."""

    def __init__(self, cache_dir: str | Path) -> None:
        self._root = Path(cache_dir).resolve()

    def _ensure_cache_dir(self) -> None:
        if not self._root.exists():
            self._root.mkdir(parents=True, exist_ok=True)
            os.chmod(self._root, 0o700)

    def resolve_path(self, cache_filename: str) -> Path:
        """Resolve a cache filename strictly within cache_dir or raise ValueError."""
        if not isinstance(cache_filename, str) or not cache_filename:
            raise ValueError("Invalid cache filename")
        if os.path.basename(cache_filename) != cache_filename:
            raise ValueError("Invalid cache filename: path separators are not permitted")
        if not _CACHE_FILENAME_RE.fullmatch(cache_filename):
            raise ValueError("Invalid cache filename: expected <uuid4_hex>.pdf")

        candidate = self._root / cache_filename
        if candidate.is_symlink():
            raise ValueError("Invalid cache filename: symlinks are not permitted")

        resolved = candidate.resolve()
        root_prefix = str(self._root).rstrip(os.sep) + os.sep
        if not str(resolved).startswith(root_prefix):
            raise ValueError("Invalid cache filename: escapes cache directory")
        return resolved

    def store(self, data: bytes) -> str:
        """Atomically write bytes to a new UUID-named .pdf file with 0o600 permissions."""
        if not isinstance(data, (bytes, bytearray)):
            raise TypeError("data must be bytes")
        raw = bytes(data) if isinstance(data, bytearray) else data

        self._ensure_cache_dir()
        cache_filename = f"{uuid.uuid4().hex}.pdf"
        target_path = self.resolve_path(cache_filename)

        tmp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                dir=self._root,
                prefix=".tmp-",
                suffix=".pdf",
                delete=False,
            ) as tmp_file:
                tmp_path = tmp_file.name
                tmp_file.write(raw)
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, target_path)
            tmp_path = None
        finally:
            if tmp_path is not None and os.path.exists(tmp_path):
                os.unlink(tmp_path)

        return cache_filename

    def read(self, cache_filename: str) -> bytes:
        """Read cached PDF bytes safely without following symlinks."""
        target_path = self.resolve_path(cache_filename)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(target_path, flags)
        with os.fdopen(fd, "rb") as handle:
            return handle.read()


def _strip_nul(text: str) -> str:
    return text.replace("\x00", "")


def _normalize_tables(raw_tables: list[Any] | None) -> list[list[list[str | None]]]:
    normalized: list[list[list[str | None]]] = []
    for table in raw_tables or []:
        if not table:
            continue
        rows: list[list[str | None]] = []
        for row in table:
            if row is None:
                continue
            rows.append([None if cell is None else _strip_nul(str(cell)) for cell in row])
        if rows:
            normalized.append(rows)
    return normalized


def _sanitize_error_message(exc: Exception) -> str:
    detail = " ".join(_strip_nul(str(exc)).split())
    summary = f"{type(exc).__name__}: {detail}" if detail else type(exc).__name__
    return summary[:300]


def inspect_pdf_bytes(data: bytes, filename: str) -> PdfInspectionResult:
    """Validate PDF bytes, check encryption, and extract per-page text and tables."""
    sha256 = validate_pdf_bytes(data, filename)
    size_bytes = len(data)

    try:
        reader = pypdf.PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            return PdfInspectionResult(
                sha256=sha256,
                size_bytes=size_bytes,
                extraction_status="encrypted_pdf",
                page_count=0,
                text_char_count=0,
                pages=[],
                error_message=None,
            )
    except Exception as exc:
        return PdfInspectionResult(
            sha256=sha256,
            size_bytes=size_bytes,
            extraction_status="error",
            page_count=0,
            text_char_count=0,
            pages=[],
            error_message=_sanitize_error_message(exc),
        )

    pages: list[dict[str, Any]] = []
    non_whitespace_chars = 0
    try:
        with pdfplumber.open(io.BytesIO(data)) as pdf:
            for page_number, page in enumerate(pdf.pages, start=1):
                raw_text = _strip_nul(page.extract_text() or "")
                tables_json = _normalize_tables(page.extract_tables())
                non_whitespace_chars += sum(1 for ch in raw_text if not ch.isspace())
                pages.append(
                    {
                        "page_number": page_number,
                        "raw_text": raw_text,
                        "tables_json": tables_json,
                    }
                )
    except Exception as exc:
        return PdfInspectionResult(
            sha256=sha256,
            size_bytes=size_bytes,
            extraction_status="error",
            page_count=0,
            text_char_count=0,
            pages=[],
            error_message=_sanitize_error_message(exc),
        )

    extraction_status = "scanned_no_text" if non_whitespace_chars == 0 else "extracted"
    return PdfInspectionResult(
        sha256=sha256,
        size_bytes=size_bytes,
        extraction_status=extraction_status,
        page_count=len(pages),
        text_char_count=non_whitespace_chars,
        pages=pages,
        error_message=None,
    )
