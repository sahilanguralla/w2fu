from __future__ import annotations

from datetime import date
import tempfile
import unittest
from unittest.mock import AsyncMock

from aiohttp.test_utils import TestClient, TestServer

from src.account_registry import infer_owner_from_text
from src.auto_filer import AutoFiler
from src.config import load_config
from src.parsers.w2_and_returns import W2Parser
from src.parsers.workday_payslip import WorkdayPayslipParser
from src.pdf_inspector import SafePdfCache
from src.state_registry import (
    DEFAULT_HOUSEHOLD_SETTINGS,
    NO_INCOME_TAX_STATES,
    compute_generic_state_tax,
    resolve_active_states,
    validate_household_settings_payload,
)
from src.sync_service import SyncService
from src.tax_engine import TaxInput, compute_annual_taxes, compute_quarterly_plan
from src.tax_tables import get_default_tax_config
from src.webapp import create_app


class MultiStateUnitTests(unittest.TestCase):
    def test_w2_auto_detects_no_tax_and_income_tax_states(self) -> None:
        parser = W2Parser()
        tx_pages = [
            {
                "page_number": 1,
                "raw_text": (
                    "Form W-2 Wage and Tax Statement 2026\n"
                    "Employer's name: Lone Star Systems\n"
                    "1 Wages, tips, other comp $180,000.00\n"
                    "2 Federal income tax withheld $28,000.00\n"
                    "15 State TX 16 State wages, tips, etc. $180,000.00\n"
                ),
                "tables_json": [],
            }
        ]
        res_tx = parser.parse(tx_pages, "tx_w2.pdf")
        self.assertEqual(res_tx.detected_states, ["TX"])
        self.assertEqual(res_tx.institution, "Lone Star Systems")

        il_pages = [
            {
                "page_number": 1,
                "raw_text": (
                    "Form W-2 Wage and Tax Statement 2026\n"
                    "Employer's name: Prairie Tech\n"
                    "1 Wages, tips, other comp $150,000.00\n"
                    "2 Federal income tax withheld $22,000.00\n"
                    "15 State IL 16 State wages, tips, etc. $150,000.00 17 State income tax $7,000.00\n"
                ),
                "tables_json": [],
            }
        ]
        res_il = parser.parse(il_pages, "il_w2.pdf")
        self.assertEqual(res_il.detected_states, ["IL"])
        cats = {item.category for item in res_il.line_items}
        self.assertIn("w2_box16_state_wages", cats)
        self.assertIn("withholding_state", cats)

    def test_workday_payslip_detects_non_ca_state_lines(self) -> None:
        parser = WorkdayPayslipParser()
        pages = [
            {
                "page_number": 1,
                "raw_text": "Cascade Widgets, Inc. Pay Period Begin 03/01/2026 Pay Period End 03/15/2026 Check Date 03/13/2026",
                "tables_json": [
                    [
                        ["Company", "Cascade Widgets, Inc.", "Pay Period Begin", "03/01/2026"],
                        ["Name", "Jordan Taylor", "Pay Period End", "03/15/2026"],
                    ],
                    [
                        ["Summary", "Current", "YTD"],
                        ["Gross Pay", "5,000.00", "25,000.00"],
                        ["Pre Tax Deductions", "0.00", "0.00"],
                        ["Employee Taxes", "1,400.00", "7,000.00"],
                        ["Post Tax Deductions", "0.00", "0.00"],
                        ["Net Pay", "3,600.00", "18,000.00"],
                    ],
                    [
                        ["Earnings", "Amount", "YTD"],
                        ["Salary Pay", "5,000.00", "25,000.00"],
                        ["Earnings", "5,000.00", "25,000.00"],
                    ],
                    [
                        ["Employee Taxes", "Current", "YTD"],
                        ["OASDI", "310.00", "1,550.00"],
                        ["Medicare", "72.50", "362.50"],
                        ["Federal Withholding", "800.00", "4,000.00"],
                        ["Work - IL", "217.50", "1,087.50"],
                        ["Employee Taxes", "1,400.00", "7,000.00"],
                    ],
                    [
                        ["Taxable Wages", "Current", "YTD"],
                        ["OASDI - Taxable Wages", "5,000.00", "25,000.00"],
                        ["Medicare - Taxable Wages", "5,000.00", "25,000.00"],
                        ["Federal Withholding - Taxable Wages", "5,000.00", "25,000.00"],
                        ["Work Taxable Wages - WA", "5,000.00", "25,000.00"],
                    ],
                ],
            }
        ]
        res = parser.parse(pages, "cascade.pdf")
        self.assertEqual(res.institution, "Cascade Widgets")
        self.assertEqual(res.detected_states, ["IL", "WA"])

    def test_no_income_tax_flat_and_custom_brackets_and_hidden_unused_states(self) -> None:
        cfg = get_default_tax_config(2026)

        # Zero states active when none detected or configured: CA and NY hidden
        res_none = compute_annual_taxes(
            TaxInput(tax_year=2026, user_fed_wages_cents=20000000, active_states=[]),
            cfg,
        )
        self.assertEqual(res_none["active_states"], [])
        self.assertEqual(res_none["states"], {})
        self.assertNotIn("california", res_none)
        self.assertNotIn("new_york", res_none)
        q_none = compute_quarterly_plan(res_none, None, [], cfg, as_of_date=date(2026, 6, 1))
        self.assertEqual(list(q_none["jurisdictions"].keys()), ["federal"])

        # Texas & Washington -> $0 state tax for all 9 no-tax states
        for st in sorted(NO_INCOME_TAX_STATES):
            out = compute_generic_state_tax(250000.0, "mfj", st)
            self.assertEqual(out["total_tax"], 0.0)
            self.assertFalse(out["has_income_tax"])

        res_tx = compute_annual_taxes(
            TaxInput(
                tax_year=2026,
                user_fed_wages_cents=20000000,
                active_states=["TX"],
                resident_state="TX",
                state_wages_cents={"TX": 20000000},
            ),
            cfg,
        )
        self.assertEqual(res_tx["active_states"], ["TX"])
        self.assertEqual(res_tx["states"]["TX"]["total_tax_cents"], 0)
        self.assertNotIn("california", res_tx)
        self.assertNotIn("new_york", res_tx)

        # Custom progressive brackets + standard deduction on NJ
        nj_cfg = {
            "NJ": {
                "rate_mode": "brackets",
                "standard_deduction": 2000.0,
                "brackets": [
                    {"up_to": 50000, "rate": 0.02},
                    {"up_to": None, "rate": 0.05},
                ],
            }
        }
        res_nj = compute_annual_taxes(
            TaxInput(
                tax_year=2026,
                user_fed_wages_cents=10200000,  # $102,000 -> $100k taxable -> 50k*2% + 50k*5% = $3,500
                active_states=["NJ"],
                resident_state="NJ",
                custom_state_configs=nj_cfg,
                state_withheld_cents={"NJ": 300000},
            ),
            cfg,
        )
        self.assertEqual(res_nj["states"]["NJ"]["total_tax_cents"], 350000)
        self.assertEqual(res_nj["states"]["NJ"]["balance_due_cents"], 50000)
        self.assertEqual(res_nj["combined"]["total_income_tax_cents"], res_nj["federal"]["total_tax_cents"] + 350000)

    def test_resolve_active_states_auto_vs_custom_and_owner_keywords(self) -> None:
        auto_res = resolve_active_states(
            detected_states=["CA"],
            state_settings={"mode": "auto", "resident_state": None, "non_resident_states": [], "custom_state_configs": {}},
        )
        self.assertEqual(auto_res["active_states"], ["CA"])
        self.assertEqual(auto_res["effective_resident_state"], "CA")

        custom_res = resolve_active_states(
            detected_states=["NY", "CA"],
            state_settings={"mode": "custom", "resident_state": "TX", "non_resident_states": ["IL"], "custom_state_configs": {}},
        )
        self.assertEqual(custom_res["active_states"], ["TX", "IL"])
        self.assertEqual(custom_res["detected_states"], ["CA", "NY"])

        custom_owners = {
            "owners": {
                "user": {"display_name": "Jordan", "keywords": ["jordan taylor", "cascade widgets"]},
                "spouse": {"display_name": "Alex", "keywords": ["alex taylor"]},
                "joint": {"display_name": "Household", "keywords": ["joint"]},
            }
        }
        self.assertEqual(infer_owner_from_text("Paystub for Cascade Widgets LLC", custom_owners), "user")
        self.assertEqual(infer_owner_from_text("1099-INT Alex Taylor", custom_owners), "spouse")
        self.assertEqual(infer_owner_from_text("Jordan Taylor and Alex Taylor", custom_owners), "joint")


class HouseholdSettingsLocalDb:
    """Minimal in-memory DB stub verifying /api/settings/household and auto-filer integration."""

    def __init__(self) -> None:
        self.users: dict[str, dict] = {}
        self.sessions: dict[str, dict] = {}
        self.household_settings = validate_household_settings_payload(DEFAULT_HOUSEHOLD_SETTINGS)
        self.docs: list[dict] = []

    def add_user(self, username: str, password: str) -> None:
        from src.security import hash_password

        self.users[username] = {
            "id": 1,
            "username": username,
            "role": "admin",
            "password_hash": hash_password(password),
            "is_active": True,
        }

    def get_user_by_username(self, username: str):
        return self.users.get(username)

    def create_session(self, user_id, token_hash, csrf_token, expires_at):
        row = {
            "id": 1,
            "user_id": user_id,
            "username": "alice",
            "role": "admin",
            "is_active": True,
            "token_hash": token_hash,
            "csrf_token": csrf_token,
            "expires_at": expires_at,
        }
        self.sessions[token_hash] = row
        return row

    def get_session_by_token_hash(self, token_hash: str):
        return self.sessions.get(token_hash)

    def revoke_session_by_token_hash(self, token_hash: str):
        self.sessions.pop(token_hash, None)

    def touch_session(self, token_hash: str):
        return None

    def revoke_session(self, token_hash: str):
        self.sessions.pop(token_hash, None)

    def list_documents(self, **_kwargs):
        return list(self.docs)

    def list_rsu_grants(self):
        return []

    def get_household_settings(self):
        return dict(self.household_settings)

    def save_household_settings(self, payload):
        self.household_settings = validate_household_settings_payload(payload)
        return dict(self.household_settings)


class HouseholdSettingsApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.cfg = load_config(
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
        self.db = HouseholdSettingsLocalDb()
        self.db.add_user("alice", "super-secure-password-123")
        self.nc = AsyncMock()
        self.nc.tax_path = "/Taxes"
        self.cache = SafePdfCache(self.tmpdir.name)
        self.sync = SyncService(self.db, self.nc, self.cache)
        self.app = create_app(self.cfg, self.db, self.sync, self.cache, self.nc)
        self.server = TestServer(self.app)
        self.client = TestClient(self.server)
        await self.client.start_server()

    async def asyncTearDown(self) -> None:
        await self.client.close()
        self.tmpdir.cleanup()

    async def test_household_settings_auth_csrf_validation_and_persistence(self) -> None:
        # Unauthenticated rejected
        r_unauth = await self.client.get("/api/settings/household")
        self.assertEqual(r_unauth.status, 401)

        r_login = await self.client.post(
            "/api/auth/login",
            json={"username": "alice", "password": "super-secure-password-123"},
        )
        self.assertEqual(r_login.status, 200)
        csrf = (await r_login.json())["csrf_token"]

        r_get = await self.client.get("/api/settings/household")
        self.assertEqual(r_get.status, 200)
        data = await r_get.json()
        self.assertEqual(data["settings"]["state_settings"]["mode"], "auto")
        self.assertEqual(len(data["state_catalog"]), 51)

        # Missing CSRF rejected
        r_no_csrf = await self.client.post("/api/settings/household", json={"filing_status": "single"})
        self.assertEqual(r_no_csrf.status, 403)

        # Invalid flat rate (> 0.25) rejected
        r_bad = await self.client.post(
            "/api/settings/household",
            headers={"X-CSRF-Token": csrf},
            json={
                "filing_status": "mfj",
                "state_settings": {
                    "mode": "custom",
                    "resident_state": "IL",
                    "non_resident_states": ["WA"],
                    "custom_state_configs": {"IL": {"rate_mode": "flat", "flat_rate": 0.9}},
                },
            },
        )
        self.assertEqual(r_bad.status, 400)

        # Valid update persists and updates AutoFiler folder display names
        r_save = await self.client.post(
            "/api/settings/household",
            headers={"X-CSRF-Token": csrf},
            json={
                "owners": {
                    "user": {"display_name": "Jordan Taylor", "keywords": ["jordan"]},
                    "spouse": {"display_name": "Alex Taylor", "keywords": ["alex"]},
                    "joint": {"display_name": "Joint", "keywords": ["joint"]},
                },
                "filing_status": "mfj",
                "state_settings": {
                    "mode": "custom",
                    "resident_state": "TX",
                    "non_resident_states": ["IL"],
                    "custom_state_configs": {"IL": {"rate_mode": "flat", "flat_rate": 0.0495}},
                },
                "nextcloud_tax_root": "/Taxes",
            },
        )
        self.assertEqual(r_save.status, 200)
        saved = await r_save.json()
        self.assertEqual(saved["active_states"], ["TX", "IL"])
        self.assertEqual(saved["roles"], {"TX": "resident", "IL": "non_resident"})

        filer = AutoFiler(self.db, self.nc)
        rel, action, _ = filer.build_target_relative_subpath(
            {
                "original_filename": "w2.pdf",
                "tax_year": 2026,
                "doc_owner": "user",
                "doc_category": "w2",
                "parse_status": "parsed",
                "extraction_status": "extracted",
                "parse_metadata_json": {"confidence": 0.98},
            }
        )
        self.assertEqual(action, "move")
        self.assertEqual(rel, "2026/Jordan Taylor/W-2/w2.pdf")
