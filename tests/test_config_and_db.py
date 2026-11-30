import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch
import uuid

from src.config import AppConfig, load_config, normalize_nextcloud_path
from src.db import Database


class ConfigAndSchemaTests(unittest.TestCase):
    def test_load_config_requires_secrets_without_defaults(self):
        with self.assertRaisesRegex(ValueError, "DATABASE_PASSWORD"):
            load_config({})

    def test_load_config_requires_nextcloud_credentials_without_defaults(self):
        base = {
            "DATABASE_HOST": "postgres",
            "DATABASE_NAME": "w2fu",
            "DATABASE_USER": "w2fu_app",
            "DATABASE_PASSWORD": "strong-db-password",
        }
        with self.assertRaisesRegex(ValueError, "NEXTCLOUD_URL"):
            load_config(base)
        with self.assertRaisesRegex(ValueError, "NEXTCLOUD_USERNAME"):
            load_config({**base, "NEXTCLOUD_URL": "https://nextcloud.example.com"})
        with self.assertRaisesRegex(ValueError, "NEXTCLOUD_APP_PASSWORD"):
            load_config(
                {
                    **base,
                    "NEXTCLOUD_URL": "https://nextcloud.example.com",
                    "NEXTCLOUD_USERNAME": "alice",
                }
            )

    def test_normalize_nextcloud_path_rejects_traversal(self):
        self.assertEqual(normalize_nextcloud_path("Taxes/2026/"), "/Taxes/2026")
        self.assertEqual(normalize_nextcloud_path("/"), "/")
        self.assertEqual(normalize_nextcloud_path("///Taxes//2026///"), "/Taxes/2026")
        with self.assertRaisesRegex(ValueError, "traversal"):
            normalize_nextcloud_path("/Taxes/../etc")
        with self.assertRaisesRegex(ValueError, "traversal"):
            normalize_nextcloud_path("/Taxes/%2e%2e/etc")
        with self.assertRaises(ValueError):
            normalize_nextcloud_path("Taxes\\2026")
        with self.assertRaises(ValueError):
            normalize_nextcloud_path("")

    def test_load_config_parses_nextcloud_and_llm_env_vars(self):
        cfg = load_config(
            {
                "DATABASE_HOST": "postgres",
                "DATABASE_NAME": "w2fu",
                "DATABASE_USER": "w2fu_app",
                "DATABASE_PASSWORD": "strong-db-password",
                "NEXTCLOUD_URL": "https://nextcloud.example.com/",
                "NEXTCLOUD_USERNAME": "alice",
                "NEXTCLOUD_APP_PASSWORD": "app-pw",
                "NEXTCLOUD_TAX_PATH": "Taxes",
                "CACHE_DIR": "/tmp/tax-cache",
            }
        )
        self.assertIsInstance(cfg, AppConfig)
        self.assertEqual(cfg.nextcloud_url, "https://nextcloud.example.com")
        self.assertEqual(cfg.nextcloud_tax_path, "/Taxes")
        self.assertEqual(cfg.nextcloud_sync_interval_seconds, 300)
        self.assertFalse(cfg.llm_fallback_enabled)
        self.assertEqual(cfg.llm_fallback_model, "qwen2.5:7b")
        self.assertEqual(cfg.ollama_base_url, "http://ollama:11434")
        self.assertEqual(cfg.ollama_keep_alive, "5m")
        self.assertTrue(cfg.secure_cookies)
        self.assertEqual(cfg.listen_host, "127.0.0.1")
        self.assertEqual(cfg.listen_port, 8080)
        self.assertIn("postgresql://w2fu_app:", cfg.database_dsn)
        self.assertNotIn("strong-db-password", repr(cfg))
        self.assertNotIn("app-pw", repr(cfg))

    def test_load_config_enforces_https_unless_test_flag_set(self):
        base = {
            "DATABASE_HOST": "postgres",
            "DATABASE_NAME": "w2fu",
            "DATABASE_USER": "w2fu_app",
            "DATABASE_PASSWORD": "strong-db-password",
            "NEXTCLOUD_URL": "http://127.0.0.1:8999",
            "NEXTCLOUD_USERNAME": "alice",
            "NEXTCLOUD_APP_PASSWORD": "app-pw",
            "NEXTCLOUD_TAX_PATH": "/Taxes",
        }
        with self.assertRaisesRegex(ValueError, "https"):
            load_config(base)

        cfg = load_config(
            {
                **base,
                "ALLOW_HTTP_NEXTCLOUD_FOR_TESTS": "1",
                "ALLOW_INSECURE_TEST_COOKIES": "1",
            }
        )
        self.assertEqual(cfg.nextcloud_url, "http://127.0.0.1:8999")
        self.assertFalse(cfg.secure_cookies)

    def test_database_dsn_encodes_special_characters(self):
        cfg = load_config(
            {
                "DATABASE_HOST": "127.0.0.1",
                "DATABASE_PORT": "5433",
                "DATABASE_NAME": "w2fu",
                "DATABASE_USER": "w2fu_app",
                "DATABASE_PASSWORD": "p@ss:word/with?special#chars",
                "NEXTCLOUD_URL": "https://nextcloud.example.com",
                "NEXTCLOUD_USERNAME": "alice",
                "NEXTCLOUD_APP_PASSWORD": "app-pw",
                "NEXTCLOUD_TAX_PATH": "/Taxes",
            }
        )
        self.assertEqual(
            cfg.database_dsn,
            "postgresql://w2fu_app:p%40ss%3Aword%2Fwith%3Fspecial%23chars@127.0.0.1:5433/w2fu",
        )

    def test_migration_sql_contains_phase1_and_phase2_ready_tables(self):
        sql = Path("src/migrations/001_phase1_schema.sql").read_text(encoding="utf-8")
        for table in (
            "users",
            "sessions",
            "accounts",
            "documents",
            "document_pages",
            "sync_runs",
            "line_items",
            "tax_configs",
            "rsu_grants",
            "rsu_vests",
            "estimated_payments",
        ):
            self.assertIn(f"CREATE TABLE IF NOT EXISTS {table}", sql)

    def test_load_config_loads_app_admin_credentials_fallback(self):
        base = {
            "DATABASE_HOST": "postgres",
            "DATABASE_NAME": "w2fu",
            "DATABASE_USER": "w2fu_app",
            "DATABASE_PASSWORD": "strong-db-password",
            "NEXTCLOUD_URL": "https://nextcloud.example.com",
            "NEXTCLOUD_USERNAME": "alice",
            "NEXTCLOUD_APP_PASSWORD": "app-pw",
            "NEXTCLOUD_TAX_PATH": "/Taxes",
        }
        cfg = load_config(
            {
                **base,
                "ADMIN_USERNAME": "",
                "ADMIN_PASSWORD": "",
                "APP_ADMIN_USERNAME": "taxadmin",
                "APP_ADMIN_PASSWORD": "very-secret-admin-pw-123",
            }
        )
        self.assertEqual(cfg.admin_username, "taxadmin")
        self.assertEqual(cfg.admin_password, "very-secret-admin-pw-123")
        self.assertNotIn("very-secret-admin-pw-123", repr(cfg))

        override_cfg = load_config(
            {
                **base,
                "ADMIN_USERNAME": "primaryadmin",
                "ADMIN_PASSWORD": "primary-admin-password-123",
                "APP_ADMIN_USERNAME": "taxadmin",
                "APP_ADMIN_PASSWORD": "fallback-admin-password-123",
            }
        )
        self.assertEqual(override_cfg.admin_username, "primaryadmin")
        self.assertEqual(override_cfg.admin_password, "primary-admin-password-123")

    def test_database_repository_exposes_expected_methods(self):
        from src.db import Database

        db = Database("postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu")
        expected_methods = [
            "init_schema",
            "open",
            "close",
            "ensure_admin_user",
            "get_user_by_username",
            "create_session",
            "get_session_by_token_hash",
            "delete_user_sessions",
            "upsert_document",
            "get_document",
            "get_document_by_sha256",
            "get_document_by_nextcloud_path",
            "list_documents",
            "mark_missing_documents",
            "save_extraction",
            "get_document_pages",
            "update_document_tax_year",
            "create_sync_run",
            "finish_sync_run",
            "get_latest_sync_run",
        ]
        for method in expected_methods:
            self.assertTrue(callable(getattr(db, method, None)), f"Missing Database.{method}")

    def test_database_rejects_invalid_uuid_without_querying(self):
        with patch("src.db.ConnectionPool") as mock_pool_cls:
            db = Database("postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu")
            self.assertIsNone(db.get_document("not-a-uuid"))
            self.assertEqual(db.get_document_pages("not-a-uuid"), [])
            self.assertFalse(db.update_document_tax_year("not-a-uuid", 2026))
            with self.assertRaises(ValueError):
                db.save_extraction("not-a-uuid", [], "error", 0, 0)
            mock_pool_cls.assert_not_called()

    def test_database_pool_is_lazy_reentrant_and_uses_parameterized_queries(self):
        doc_uuid = uuid.uuid4()
        fake_row = {
            "id": doc_uuid,
            "sha256": "a" * 64,
            "nextcloud_path": "/Taxes/2026/pay.pdf",
            "original_filename": "pay.pdf",
        }
        mock_cur = MagicMock()
        mock_cur.fetchone.return_value = fake_row
        mock_cur.fetchall.return_value = [fake_row]
        mock_cur.rowcount = 1
        mock_conn = MagicMock()
        mock_conn.__enter__.return_value = mock_conn
        mock_conn.cursor.return_value.__enter__.return_value = mock_cur

        mock_pool = MagicMock()
        mock_pool.connection.return_value = mock_conn

        with patch("src.db.ConnectionPool", return_value=mock_pool) as mock_pool_cls:
            db = Database("postgresql://w2fu_app:pw@127.0.0.1:5432/w2fu")
            mock_pool_cls.assert_not_called()

            res = db.upsert_document(
                {
                    "sha256": "a" * 64,
                    "nextcloud_path": "/Taxes/2026/pay.pdf",
                    "original_filename": "pay.pdf",
                    "cache_filename": f"{uuid.uuid4().hex}.pdf",
                    "size_bytes": 100,
                    "tax_year": 2026,
                    "folder_path": "/2026",
                    "source": "nextcloud",
                }
            )
            mock_pool_cls.assert_called_once()
            self.assertIs(mock_pool_cls.call_args.kwargs["open"], False)
            mock_pool.open.assert_called_once_with(wait=False)
            self.assertEqual(res["id"], str(doc_uuid))
            self.assertEqual(mock_cur.execute.call_count, 2)
            upsert_sql = mock_cur.execute.call_args_list[1].args[0]
            self.assertIn("cache_filename = EXCLUDED.cache_filename", upsert_sql)

            docs = db.list_documents(tax_year=2026, status="active", include_archived=False)
            self.assertEqual(len(docs), 1)
            self.assertEqual(docs[0]["id"], str(doc_uuid))

            archived = db.mark_missing_documents({"/Taxes/2026/other.pdf"})
            self.assertEqual(archived, 1)

            sess_expires = datetime(2026, 12, 1, tzinfo=timezone.utc)
            mock_cur.fetchone.return_value = {
                "id": 1,
                "user_id": 1,
                "token_hash": "th",
                "csrf_token": "ct",
                "expires_at": sess_expires,
                "created_at": sess_expires,
            }
            sess = db.create_session(1, "th", "ct", sess_expires)
            self.assertEqual(sess["csrf_token"], "ct")

            # Close and verify reentrant reopen on next query
            db.close()
            mock_pool.close.assert_called_once()
            db.get_latest_sync_run()
            self.assertEqual(mock_pool_cls.call_count, 2)


if __name__ == "__main__":
    unittest.main()
