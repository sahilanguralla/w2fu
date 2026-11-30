from datetime import datetime, timedelta, timezone
import os
import re
import unittest
import uuid

import psycopg

from src.db import Database


def _safe_identifier(name: str) -> str:
    if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", name):
        raise ValueError(f"Unsafe SQL identifier: {name!r}")
    return name


@unittest.skipUnless(
    os.getenv("RUN_POSTGRES_TESTS") == "1",
    "Set RUN_POSTGRES_TESTS=1 with POSTGRES_ADMIN_DSN and POSTGRES_APP_DSN to run live PostgreSQL tests.",
)
class PostgresIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.admin_dsn = os.environ["POSTGRES_ADMIN_DSN"]
        self.app_dsn = os.environ["POSTGRES_APP_DSN"]
        self.app_user = _safe_identifier(os.getenv("DATABASE_USER", "w2fu_app"))
        self.schema = _safe_identifier(f"test_tax_{uuid.uuid4().hex[:12]}")

        with psycopg.connect(self.admin_dsn, autocommit=True) as conn:
            conn.execute(f"CREATE SCHEMA {self.schema}")
            conn.execute(f"SET search_path TO {self.schema}")
            for mig in ("src/migrations/001_phase1_schema.sql", "src/migrations/002_phase2_schema.sql"):
                with open(mig, "r", encoding="utf-8") as fh:
                    conn.execute(fh.read())
            # Re-run 002 to assert idempotency
            with open("src/migrations/002_phase2_schema.sql", "r", encoding="utf-8") as fh:
                conn.execute(fh.read())
            conn.execute(f"GRANT USAGE ON SCHEMA {self.schema} TO {self.app_user}")
            conn.execute(
                f"GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA {self.schema} TO {self.app_user}"
            )
            conn.execute(
                f"GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA {self.schema} TO {self.app_user}"
            )

        sep = "&" if "?" in self.app_dsn else "?"
        self.scoped_app_dsn = f"{self.app_dsn}{sep}options=-csearch_path%3D{self.schema}"
        self.db = Database(self.scoped_app_dsn)

    def tearDown(self):
        self.db.close()
        with psycopg.connect(self.admin_dsn, autocommit=True) as conn:
            conn.execute(f"DROP SCHEMA IF EXISTS {self.schema} CASCADE")

    def test_crud_and_least_privilege_denies_drop_table(self):
        # 1. User + session lifecycle
        user = self.db.ensure_admin_user("admin", "$argon2id$v=19$m=65536,t=3,p=4$fake$hash")
        self.assertEqual(user["username"], "admin")
        fetched_user = self.db.get_user_by_username("admin")
        self.assertIsNotNone(fetched_user)

        expires = datetime.now(timezone.utc) + timedelta(hours=1)
        sess = self.db.create_session(user["id"], "tokhash123", "csrf123", expires)
        self.assertEqual(sess["csrf_token"], "csrf123")
        active_sess = self.db.get_session_by_token_hash("tokhash123")
        self.assertIsNotNone(active_sess)
        self.assertEqual(active_sess["username"], "admin")

        self.db.delete_user_sessions(user["id"])
        self.assertIsNone(self.db.get_session_by_token_hash("tokhash123"))

        # 2. Document upsert, extraction (including NUL stripping), cache_filename conflict update,
        # tax year update, and archiving
        initial_cache = f"{uuid.uuid4().hex}.pdf"
        doc = self.db.upsert_document(
            {
                "sha256": "a" * 64,
                "nextcloud_path": "/Taxes/2026/pay.pdf",
                "nextcloud_etag": '"e1"',
                "original_filename": "pay.pdf",
                "cache_filename": initial_cache,
                "size_bytes": 1234,
                "tax_year": 2026,
                "folder_path": "/2026",
                "source": "nextcloud",
                "status": "active",
            }
        )
        self.assertIsNotNone(self.db.get_document(doc["id"]))
        self.assertIsNotNone(self.db.get_document_by_sha256("a" * 64))
        self.assertIsNotNone(self.db.get_document_by_nextcloud_path("/Taxes/2026/pay.pdf"))

        # Verify ON CONFLICT (sha256) DO UPDATE updates cache_filename
        refreshed_cache = f"{uuid.uuid4().hex}.pdf"
        doc_conflict = self.db.upsert_document(
            {
                "sha256": "a" * 64,
                "nextcloud_path": "/Taxes/2026/pay_renamed.pdf",
                "nextcloud_etag": '"e2"',
                "original_filename": "pay_renamed.pdf",
                "cache_filename": refreshed_cache,
                "size_bytes": 1234,
                "tax_year": 2026,
                "folder_path": "/2026",
                "source": "nextcloud",
                "status": "active",
            }
        )
        self.assertEqual(doc_conflict["id"], doc["id"])
        self.assertEqual(doc_conflict["cache_filename"], refreshed_cache)

        # Verify save_extraction strips \x00 NUL bytes from text, tables, and error_message
        self.db.save_extraction(
            doc["id"],
            [
                {
                    "page_number": 1,
                    "raw_text": "Hello\x00 401k",
                    "tables": [[["Item\x00", "Amt\x00"]]],
                }
            ],
            extraction_status="extracted",
            page_count=1,
            text_char_count=10,
            error_message="warn\x00ing",
        )
        pages = self.db.get_document_pages(doc["id"])
        self.assertEqual(len(pages), 1)
        self.assertEqual(pages[0]["raw_text"], "Hello 401k")
        self.assertEqual(pages[0]["tables_json"], [[["Item", "Amt"]]])
        self.assertEqual(self.db.get_document(doc["id"])["extraction_error"], "warning")

        # Verify save_extraction rolls back atomically on DB/constraint error (page_number=0 violates CHECK >= 1)
        with self.assertRaises(psycopg.Error):
            self.db.save_extraction(
                doc["id"],
                [{"page_number": 0, "raw_text": "bad", "tables": []}],
                extraction_status="error",
                page_count=0,
                text_char_count=0,
                error_message="failed",
            )
        after_rollback = self.db.get_document(doc["id"])
        self.assertEqual(after_rollback["extraction_status"], "extracted")
        self.assertEqual(len(self.db.get_document_pages(doc["id"])), 1)

        self.assertTrue(self.db.update_document_tax_year(doc["id"], 2025))
        self.assertEqual(self.db.get_document(doc["id"])["tax_year"], 2025)

        # Insert second doc and verify mark_missing_documents with non-empty present_paths
        doc2 = self.db.upsert_document(
            {
                "sha256": "b" * 64,
                "nextcloud_path": "/Taxes/2025/keep.pdf",
                "nextcloud_etag": '"k1"',
                "original_filename": "keep.pdf",
                "cache_filename": f"{uuid.uuid4().hex}.pdf",
                "size_bytes": 555,
                "tax_year": 2025,
                "folder_path": "/2025",
                "source": "nextcloud",
                "status": "active",
            }
        )
        archived_nonempty = self.db.mark_missing_documents({"/Taxes/2025/keep.pdf"})
        self.assertEqual(archived_nonempty, 1)
        self.assertEqual(
            self.db.get_document(doc["id"])["status"],
            "archived_missing_in_nextcloud",
        )
        self.assertEqual(self.db.get_document(doc2["id"])["status"], "active")

        archived_count = self.db.mark_missing_documents(set())
        self.assertEqual(archived_count, 1)
        self.assertEqual(self.db.list_documents(include_archived=False), [])
        self.assertEqual(len(self.db.list_documents(include_archived=True)), 2)

        # 3. Sync runs
        run_id = self.db.create_sync_run("manual")
        self.db.finish_sync_run(run_id, "success", {"added": 1})
        latest = self.db.get_latest_sync_run()
        self.assertIsNotNone(latest)
        self.assertEqual(latest["status"], "success")

        # 4. Phase 2 CRUD under w2fu_app role (accounts, line items + override audit, mappings, moves, RSU, payments)
        acct = self.db.upsert_account(
            institution="Apple Card",
            account_label="Apple Card Co-Owners",
            account_last4="",
            owner="joint",
            tax_wrapper="credit_card",
        )
        self.assertEqual(acct["tax_wrapper"], "credit_card")
        self.db.save_document_parse(
            doc2["id"],
            doc_owner="joint",
            doc_category="credit_card",
            institution="Apple Card",
            parser_name="apple_card",
            parser_version="1.0",
            parse_status="parsed",
            parse_metadata_json={"balance_cents": 41525},
            account_id=acct["id"],
            tax_year=2025,
        )
        items = self.db.replace_document_line_items(
            doc2["id"],
            [
                {
                    "account_id": acct["id"],
                    "tax_year": 2025,
                    "page_number": 1,
                    "category": "credit_card_balance",
                    "label": "Balance",
                    "raw_line": "Total Balance $415.25",
                    "amount_cents": 41525,
                    "owner": "joint",
                    "taxable_fed": False,
                    "taxable_ca": False,
                    "taxable_ny": False,
                    "amount_scope": "informational",
                }
            ],
        )
        self.assertEqual(len(items), 1)
        overridden = self.db.override_line_item(
            items[0]["id"],
            user_id=user["id"],
            amount_cents=50000,
            reason="Test override",
        )
        self.assertEqual(overridden["amount_cents"], 50000)
        self.assertEqual(len(self.db.list_line_item_audit(items[0]["id"])), 1)

        grant = self.db.upsert_rsu_grant({"grant_label": "GRANT-001", "ticker": "ACME"})
        vest = self.db.upsert_rsu_vest(
            {
                "grant_id": grant["id"],
                "vest_date": datetime(2026, 7, 16).date(),
                "shares": 95,
                "status": "vested",
                "reconciled_document_id": doc2["id"],
            }
        )
        self.assertEqual(vest["grant_id"], grant["id"])
        pmt = self.db.create_estimated_payment(
            tax_year=2026,
            jurisdiction="federal",
            payment_date=datetime(2026, 4, 15).date(),
            amount_cents=250000,
            quarter=1,
        )
        self.assertEqual(len(self.db.list_estimated_payments(2026)), 1)
        self.assertTrue(self.db.delete_estimated_payment(pmt["id"]))

        # 5. Least privilege check: w2fu_app must NOT be able to DROP or CREATE TABLE
        with psycopg.connect(self.scoped_app_dsn) as conn:
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                conn.execute("DROP TABLE documents")
            conn.rollback()
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                conn.execute("CREATE TABLE should_fail (id int)")


if __name__ == "__main__":
    unittest.main()
