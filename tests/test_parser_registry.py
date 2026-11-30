from __future__ import annotations

import unittest

from src.parsers.registry import ParserRegistry


class ParserRegistryTests(unittest.TestCase):
    def test_scanned_and_encrypted_pdfs_return_explicit_non_zero_statuses(self):
        registry = ParserRegistry()
        scan = registry.parse_document(
            [{"page_number": 1, "raw_text": "", "tables_json": []}],
            "scan.pdf",
            extraction_status="scanned_no_text",
        )
        self.assertEqual(scan.parse_status, "unreadable_scan")
        self.assertEqual(scan.suggested_folder_category, "Needs Review")

        enc = registry.parse_document([], "locked.pdf", extraction_status="encrypted_pdf")
        self.assertEqual(enc.parse_status, "error")

    def test_unrecognized_pdf_returns_unmatched(self):
        registry = ParserRegistry()
        res = registry.parse_document(
            [{"page_number": 1, "raw_text": "Random utility bill $45.00", "tables_json": []}],
            "utility.pdf",
            extraction_status="extracted",
        )
        self.assertEqual(res.parse_status, "unmatched")
        self.assertEqual(res.suggested_folder_category, "Needs Review")


if __name__ == "__main__":
    unittest.main()
