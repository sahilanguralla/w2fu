import io
import os
import re
import stat
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import pypdf
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from src.pdf_inspector import (
    MAX_PDF_BYTES,
    PdfInspectionResult,
    PdfValidationError,
    SafePdfCache,
    inspect_pdf_bytes,
    validate_pdf_bytes,
)


def make_blank_pdf_bytes(num_pages: int = 1) -> bytes:
    writer = pypdf.PdfWriter()
    for _ in range(num_pages):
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


def _add_content_page(writer: pypdf.PdfWriter, content_bytes: bytes) -> None:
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
    stream.set_data(content_bytes)
    page[NameObject("/Contents")] = writer._add_object(stream)


def make_text_pdf_bytes(text: str) -> bytes:
    escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    ops = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1")
    writer = pypdf.PdfWriter()
    _add_content_page(writer, ops)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def make_multipage_table_pdf_bytes() -> bytes:
    table_ops = b"""
    0.5 w
    50 680 300 60 re S
    50 710 m 350 710 l S
    200 680 m 200 740 l S
    BT /F1 10 Tf
    60 720 Td (Item) Tj
    ET
    BT /F1 10 Tf
    210 720 Td (Amount) Tj
    ET
    BT /F1 10 Tf
    60 690 Td (Wages) Tj
    ET
    BT /F1 10 Tf
    210 690 Td (1000.00) Tj
    ET
    """
    page2_ops = b"BT /F1 12 Tf 72 720 Td (Summary Page Two) Tj ET"
    writer = pypdf.PdfWriter()
    _add_content_page(writer, table_ops)
    _add_content_page(writer, page2_ops)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


class PdfInspectorTests(unittest.TestCase):
    def test_rejects_spoofed_and_oversized_pdf(self):
        with self.assertRaisesRegex(PdfValidationError, "magic"):
            validate_pdf_bytes(b"<html>not a pdf</html>", "fake.pdf")
        with self.assertRaisesRegex(PdfValidationError, "extension"):
            validate_pdf_bytes(b"%PDF-1.4\n...", "statement.exe")
        with self.assertRaisesRegex(PdfValidationError, "extension"):
            validate_pdf_bytes(b"%PDF-1.4\n...", ".pdf")
        with self.assertRaisesRegex(PdfValidationError, "empty"):
            validate_pdf_bytes(b"", "empty.pdf")
        with self.assertRaisesRegex(PdfValidationError, "size"):
            validate_pdf_bytes(b"%PDF-" + b"0" * (MAX_PDF_BYTES + 1), "huge.pdf")

    def test_validate_pdf_bytes_accepts_valid_pdf_and_uppercase_extension(self):
        pdf_bytes = make_blank_pdf_bytes()
        digest = validate_pdf_bytes(pdf_bytes, "Statement_2026.PDF")
        self.assertRegex(digest, r"^[0-9a-f]{64}$")

    def test_cache_rejects_path_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = SafePdfCache(os.path.join(tmp, "cache"))
            for bad_name in (
                "../outside.pdf",
                "sub/file.pdf",
                "/etc/passwd",
                "not-a-uuid.pdf",
                "0" * 32 + ".txt",
                "A" * 32 + ".pdf",
                "12345678-1234-1234-1234-1234567890ab.pdf",
                "",
            ):
                with self.assertRaises(ValueError, msg=f"Should reject {bad_name!r}"):
                    cache.resolve_path(bad_name)

            # Even if a symlink with a valid UUID name exists pointing outside, reject it.
            outside = os.path.join(tmp, "outside.pdf")
            with open(outside, "wb") as f:
                f.write(b"%PDF-1.4\n")
            os.makedirs(os.path.join(tmp, "cache"), mode=0o700, exist_ok=True)
            symlink_name = "a" * 32 + ".pdf"
            os.symlink(outside, os.path.join(tmp, "cache", symlink_name))
            with self.assertRaises(ValueError):
                cache.resolve_path(symlink_name)

    def test_cache_store_and_read_sets_restrictive_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = os.path.join(tmp, "nested", "pdf_cache")
            cache = SafePdfCache(cache_dir)
            payload = make_text_pdf_bytes("Tax Doc Payload")

            cache_filename = cache.store(payload)
            self.assertTrue(re.fullmatch(r"[0-9a-f]{32}\.pdf", cache_filename))

            dir_mode = stat.S_IMODE(os.stat(cache_dir).st_mode)
            self.assertEqual(dir_mode, 0o700)

            resolved = cache.resolve_path(cache_filename)
            file_mode = stat.S_IMODE(os.stat(resolved).st_mode)
            self.assertEqual(file_mode, 0o600)
            self.assertEqual(file_mode & 0o111, 0)

            self.assertEqual(cache.read(cache_filename), payload)
            with self.assertRaises(FileNotFoundError):
                cache.read("b" * 32 + ".pdf")

    def test_flags_scanned_and_encrypted_pdf(self):
        res = inspect_pdf_bytes(make_blank_pdf_bytes(), "scan.pdf")
        self.assertIsInstance(res, PdfInspectionResult)
        self.assertEqual(res.extraction_status, "scanned_no_text")
        self.assertEqual(res.page_count, 1)
        self.assertEqual(res.text_char_count, 0)
        self.assertEqual(len(res.pages), 1)
        self.assertEqual(res.pages[0]["page_number"], 1)
        self.assertIsNone(res.error_message)

        res_enc = inspect_pdf_bytes(make_encrypted_pdf_bytes("secret"), "locked.pdf")
        self.assertEqual(res_enc.extraction_status, "encrypted_pdf")
        self.assertEqual(res_enc.page_count, 0)
        self.assertEqual(res_enc.text_char_count, 0)
        self.assertEqual(res_enc.pages, [])

    def test_extracts_text_from_digital_pdf(self):
        res = inspect_pdf_bytes(make_text_pdf_bytes("Employer 401k Match 500.00"), "payslip.pdf")
        self.assertEqual(res.extraction_status, "extracted")
        self.assertEqual(res.page_count, 1)
        self.assertGreater(res.text_char_count, 0)
        self.assertIn("401k Match", res.pages[0]["raw_text"])
        self.assertEqual(res.pages[0]["page_number"], 1)
        self.assertIsInstance(res.pages[0]["tables_json"], list)
        self.assertIsNone(res.error_message)

    def test_extracts_tables_and_multipage_pdf(self):
        res = inspect_pdf_bytes(make_multipage_table_pdf_bytes(), "w2_multi.pdf")
        self.assertEqual(res.extraction_status, "extracted")
        self.assertEqual(res.page_count, 2)
        self.assertEqual([p["page_number"] for p in res.pages], [1, 2])
        self.assertEqual(res.pages[0]["tables_json"], [[["Item", "Amount"], ["Wages", "1000.00"]]])
        self.assertIn("Summary Page Two", res.pages[1]["raw_text"])

    def test_corrupt_pdf_returns_error_status_cleanly(self):
        corrupt = b"%PDF-1.4\nthis is not a valid pdf xref or object stream"
        res = inspect_pdf_bytes(corrupt, "broken.pdf")
        self.assertEqual(res.extraction_status, "error")
        self.assertEqual(res.page_count, 0)
        self.assertEqual(res.text_char_count, 0)
        self.assertEqual(res.pages, [])
        self.assertIsNotNone(res.error_message)
        self.assertTrue(len(res.error_message) > 0)

    def test_strips_nul_bytes_from_extracted_text_tables_and_errors(self):
        fake_page = MagicMock()
        fake_page.extract_text.return_value = "Wages\x00 1000\x00.00"
        fake_page.extract_tables.return_value = [[["Box\x001", "Amount\x00"], ["W\x002", None]]]
        fake_pdf = MagicMock()
        fake_pdf.pages = [fake_page]
        fake_pdf.__enter__.return_value = fake_pdf
        fake_pdf.__exit__.return_value = False

        pdf_bytes = make_blank_pdf_bytes()
        with patch("src.pdf_inspector.pdfplumber.open", return_value=fake_pdf):
            res = inspect_pdf_bytes(pdf_bytes, "nul.pdf")

        self.assertEqual(res.extraction_status, "extracted")
        self.assertEqual(res.pages[0]["raw_text"], "Wages 1000.00")
        self.assertNotIn("\x00", res.pages[0]["raw_text"])
        self.assertEqual(res.pages[0]["tables_json"], [[["Box1", "Amount"], ["W2", None]]])

        # Pure NUL + whitespace becomes scanned_no_text with 0 chars
        fake_page.extract_text.return_value = "\x00  \n\x00"
        fake_page.extract_tables.return_value = []
        with patch("src.pdf_inspector.pdfplumber.open", return_value=fake_pdf):
            res_empty = inspect_pdf_bytes(pdf_bytes, "nul_only.pdf")
        self.assertEqual(res_empty.extraction_status, "scanned_no_text")
        self.assertEqual(res_empty.text_char_count, 0)
        self.assertNotIn("\x00", res_empty.pages[0]["raw_text"])

        # NUL bytes in exception messages are also stripped
        with patch(
            "src.pdf_inspector.pdfplumber.open",
            side_effect=RuntimeError("bad\x00stream"),
        ):
            res_err = inspect_pdf_bytes(pdf_bytes, "nul_err.pdf")
        self.assertEqual(res_err.extraction_status, "error")
        self.assertEqual(res_err.error_message, "RuntimeError: badstream")


if __name__ == "__main__":
    unittest.main()
