from __future__ import annotations

import asyncio
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock

from aiohttp.test_utils import TestServer

from src.config import load_config
from src.nextcloud_client import NextcloudWebDavClient
from src.pdf_inspector import SafePdfCache
from src.security import strip_pii_for_llm
from src.sync_service import SyncService
from src.webapp import create_app


class Phase2DbAndSecurityTests(unittest.TestCase):
    def test_migration_002_extends_schema_idempotently(self):
        sql = Path("src/migrations/002_phase2_schema.sql").read_text(encoding="utf-8")
        for token in (
            "credit_card",
            "plan_number",
            "doc_owner",
            "doc_category",
            "parse_status",
            "reconciliation_status",
            "source_metadata_json",
            "label_mappings",
            "line_item_overrides_audit",
            "nextcloud_move_log",
            "prior_year_returns",
            "ny_workdays",
            "total_workdays",
        ):
            self.assertIn(token, sql)

    def test_load_config_parses_auto_file_on_sync(self):
        base_env = {
            "DATABASE_PASSWORD": "strong-db-password",
            "NEXTCLOUD_URL": "https://nextcloud.example.com",
            "NEXTCLOUD_USERNAME": "w2fu",
            "NEXTCLOUD_APP_PASSWORD": "app-password",
            "NEXTCLOUD_TAX_PATH": "/Taxes",
        }
        cfg_default = load_config(base_env)
        self.assertFalse(cfg_default.auto_file_on_sync)
        cfg_enabled = load_config({**base_env, "AUTO_FILE_ON_SYNC": "true"})
        self.assertTrue(cfg_enabled.auto_file_on_sync)

    def test_strip_pii_for_llm_redacts_ssn_alnum_accounts_emails_and_addresses(self):
        raw = (
            "Alice Example\n"
            "123 Example Street, Apt 4\n"
            "Springfield, CA 90001\n"
            "SSN 123-45-6789 Tax ID XXX-XX-4321 SOC SEC NO 0001\n"
            "Account No. Z00-112233 Account ACCT0001 Account Number: CS****1001\n"
            "Direct Dep # 00-123456 BANK TRANSIT ****5555 Chase Account ******8888\n"
            "Email: alice@example.com\n"
            "Salary Pay 02/16/2026 - 02/28/2026 $5,200.00 Federal Withholding $845.10\n"
        )
        stripped = strip_pii_for_llm(raw)
        for sensitive in (
            "123-45-6789",
            "4321",
            "0001",
            "Z00-112233",
            "ACCT0001",
            "1001",
            "123456",
            "5555",
            "8888",
            "alice@example.com",
            "123 Example",
            "90001",
        ):
            self.assertNotIn(sensitive, stripped)
        self.assertIn("Salary Pay", stripped)
        self.assertIn("02/16/2026 - 02/28/2026", stripped)
        self.assertIn("$5,200.00", stripped)
        self.assertIn("$845.10", stripped)

    def test_webapp_cleanup_stops_background_sync_before_closing_db(self):
        events: list[str] = []
        cfg = load_config(
            {
                "DATABASE_PASSWORD": "strong-db-password",
                "NEXTCLOUD_URL": "https://nextcloud.example.com",
                "NEXTCLOUD_USERNAME": "w2fu",
                "NEXTCLOUD_APP_PASSWORD": "app-password",
                "NEXTCLOUD_TAX_PATH": "/Taxes",
                "ALLOW_INSECURE_TEST_COOKIES": "1",
                "APP_ORIGIN": "http://127.0.0.1:8080",
            }
        )

        class RecordingDb:
            def close(self):
                events.append("db_closed")

        class RecordingSyncService(SyncService):
            async def run_background_loop(self, interval_seconds: int, stop_event: asyncio.Event) -> None:
                await stop_event.wait()
                events.append("bg_sync_stopped")

        with tempfile.TemporaryDirectory() as tmpdir:
            nc = NextcloudWebDavClient(
                cfg.nextcloud_url,
                cfg.nextcloud_username,
                cfg.nextcloud_app_password,
                cfg.nextcloud_tax_path,
            )
            cache = SafePdfCache(tmpdir)
            db = RecordingDb()
            sync_service = RecordingSyncService(db, nc, cache)
            app = create_app(
                cfg,
                db,
                sync_service,
                cache,
                nc,
                static_dir=Path("static"),
                start_background_sync=True,
            )

            async def _exercise():
                server = TestServer(app)
                await server.start_server()
                await asyncio.sleep(0.01)
                await server.close()

            asyncio.run(_exercise())

        self.assertEqual(events, ["bg_sync_stopped", "db_closed"])


if __name__ == "__main__":
    unittest.main()
