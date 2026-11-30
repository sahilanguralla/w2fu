from __future__ import annotations

from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock

from aiohttp.test_utils import TestClient, TestServer

from src.config import load_config
from src.pdf_inspector import SafePdfCache
from src.sync_service import SyncService
from src.webapp import create_app
try:
    from tests.test_phase2a_api import InMemoryPhase2Db
except ImportError:
    from test_phase2a_api import InMemoryPhase2Db


class Phase2BApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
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
        self.db = InMemoryPhase2Db()
        self.db.add_user("alice", "super-secure-password-123")
        self.nc = AsyncMock()
        self.nc.tax_path = "/Taxes"
        self.cache = SafePdfCache(self.tmpdir.name)
        self.sync = SyncService(self.db, self.nc, self.cache)
        self.app = create_app(
            self.cfg,
            self.db,
            self.sync,
            self.cache,
            self.nc,
            static_dir=Path("static"),
        )
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()

    async def asyncTearDown(self):
        await self.client.close()
        self.tmpdir.cleanup()

    async def _login(self) -> str:
        resp = await self.client.post(
            "/api/auth/login",
            json={"username": "alice", "password": "super-secure-password-123"},
        )
        self.assertEqual(resp.status, 200)
        return (await resp.json())["csrf_token"]

    async def test_tax_engine_routes_reject_pre_2025_years_cleanly(self):
        await self._login()

        for suffix in ("summary", "waterfall"):
            with self.subTest(suffix=suffix):
                response = await self.client.get(f"/api/tax/2024/{suffix}")
                self.assertEqual(response.status, 400)
                payload = await response.json()
                self.assertIn("supports 2025-2099", payload["error"])

    async def test_end_to_end_2025_1099b_2026_summary_waterfall_rsu_and_withholding_planner(self):
        csrf = await self._login()

        # Seed 2025 Shareworks Noncovered 1099-B + Fidelity 1099-DIV
        d_1099b = self.db.seed_document(
            filename="Form 1099 - RSU 2025 - Alice Example.pdf",
            nextcloud_path="/Taxes/2025/Form 1099-B.pdf",
            tax_year=2025,
            pages=[
                {
                    "page_number": 1,
                    "raw_text": "STOCK PLAN ACCOUNT\nFORM 1099 FOR 2025\nPlan Number: PLAN-001\nAccount number: ****2002\nVisit www.shareworks.com/login\n",
                    "tables_json": [],
                },
                {
                    "page_number": 3,
                    "raw_text": (
                        "CONSOLIDATED TAX SUMMARY FOR 2025\n"
                        "1d. PROCEEDS $62,000.00\n"
                        "NONCOVERED SECURITIES $62,000.00\n"
                        "1e. COST OR OTHER BASIS OF COVERED SECURITIES $0.00\n"
                        "1g. WASH SALE LOSS DISALLOWED $450.00\n"
                    ),
                    "tables_json": [],
                },
                {
                    "page_number": 12,
                    "raw_text": "Total Short Term – Noncovered Securities $40,000.00 $39,500.00 $300.00\n",
                    "tables_json": [],
                },
                {
                    "page_number": 15,
                    "raw_text": "Total Long Term – Noncovered Securities $22,000.00 $14,000.00 $150.00\n",
                    "tables_json": [],
                },
            ],
        )
        d_fid = self.db.seed_document(
            filename="Form 1099 - Fidelity.pdf",
            nextcloud_path="/Taxes/2025/Fidelity.pdf",
            tax_year=2025,
            pages=[
                {
                    "page_number": 1,
                    "raw_text": (
                        "2025 TAX REPORTING STATEMENT\nFIDELITY BROKERAGE SERVICES LLC\n"
                        "ALICE EXAMPLE Account No. Z00-112233\n"
                        "Form 1099-DIV 2025\n1a Total Ordinary Dividends....24.50\n"
                        "1b Qualified Dividends....15.00\n7 Foreign Tax Paid....1.20\n"
                    ),
                    "tables_json": [],
                }
            ],
        )

        # Seed 2026 Spouse payslip + Fidelity 401(k) + Apple Card (excluded)
        self.db.seed_document(
            filename="Oct 2026 Payslip - Bob Example.pdf",
            nextcloud_path="/Taxes/2026/Spouse.pdf",
            tax_year=2026,
            pages=[
                {
                    "page_number": 1,
                    "raw_text": "\n".join(
                        [
                            "(THIS IS A COPY GENERATED 10-14-2026 BY CAL EMPLOYEE CONNECT)",
                            "STATE CONTROLLER",
                            "B EXAMPLE SOC SEC NO 0001",
                            "AGY/UNIT UNIT-102 PAY PERIOD 09/26 DIRECT DEP # 00-001122",
                            "TAX YEAR 26 ISSUE DATE 10/01/26 BANK TRANSIT ****5555",
                            "ST M00 FD M OTHIN 0.00 DED 0.00 DEP 0.00",
                            "9850.00 9050.00 3450.00 6400.00",
                            "88650.00",
                            "REGULAR 9700.00 FEDERAL TAX 1120.00",
                            "COBEN CASH 150.00 STATE TAX 480.00",
                            "*RETIREMENT 750.00",
                            "SOC SEC 610.70",
                            "MEDICARE 142.83",
                            "FED TAX ADJ 400.00",
                            "*PARKING 50.00",
                            "*VISION-VSP 10.00",
                            "*BENEFITAMT 10.00-",
                        ]
                    ),
                    "tables_json": [],
                }
            ],
        )
        self.db.seed_document(
            filename="401k.pdf",
            nextcloud_path="/Taxes/2026/401k.pdf",
            tax_year=2026,
            pages=[
                {
                    "page_number": 1,
                    "raw_text": "Fidelity NetBenefits - Statement Details\nAcme Corp, Inc. 401(k) Plan\nALICE EXAMPLE\nStatement Period: 07/01/2026 to 09/30/2026\nEnding Balance $78,500.00\n",
                    "tables_json": [],
                }
            ],
        )
        self.db.seed_document(
            filename="apple_card.pdf",
            nextcloud_path="/Taxes/2026/AppleCard.pdf",
            tax_year=2026,
            pages=[
                {
                    "page_number": 1,
                    "raw_text": "Apple Card Co-Owners\nAlice Example\nBob Example\nOct 1 — Oct 31, 2026\nTotal Balance $415.25\nApple Card is issued by Goldman Sachs Bank USA\n",
                    "tables_json": [],
                }
            ],
        )

        r_all = await self.client.post("/api/documents/parse-all", headers={"X-CSRF-Token": csrf}, json={"force": True})
        self.assertEqual(r_all.status, 200)

        # 2025 summary uses true adjusted capital gain (+$8,950.00 = 895000 cents, NOT $62,000.00!)
        r_2025 = await self.client.get("/api/tax/2025/summary")
        self.assertEqual(r_2025.status, 200)
        s2025 = await r_2025.json()
        self.assertEqual(s2025["inputs_summary"]["short_term_cap_gain_cents"], 80000)
        self.assertEqual(s2025["inputs_summary"]["long_term_cap_gain_cents"], 815000)
        self.assertEqual(s2025["inputs_summary"]["ordinary_dividends_cents"], 2450)
        self.assertEqual(s2025["inputs_summary"]["qualified_dividends_cents"], 1500)
        self.assertEqual(s2025["inputs_summary"]["foreign_tax_credit_cents"], 120)
        self.assertTrue(any(w["code"] == "noncovered_1099b_trap" for w in s2025["reconciliation_warnings"]))

        # Add RSU grant + projected 2027 vest + test 2026 summary, waterfall, provenance, payments, and planner
        r_grant = await self.client.post(
            "/api/rsu/grants",
            headers={"X-CSRF-Token": csrf},
            json={
                "grant_label": "GRANT-001",
                "ticker": "ACME",
                "assumed_share_price_cents": 8000,
                "ny_workdays": 30,
                "total_workdays": 100,
                "owner": "user",
            },
        )
        self.assertEqual(r_grant.status, 200)
        grant_id = (await r_grant.json())["grant"]["id"]

        r_vest = await self.client.post(
            f"/api/rsu/grants/{grant_id}/vests",
            headers={"X-CSRF-Token": csrf},
            json={"vest_date": "2027-02-16", "shares": "100", "status": "projected"},
        )
        self.assertEqual(r_vest.status, 200)

        r_pmt = await self.client.post(
            "/api/estimated-payments",
            headers={"X-CSRF-Token": csrf},
            json={"tax_year": 2026, "jurisdiction": "federal", "payment_date": "2026-04-15", "amount_cents": 500000, "quarter": 1},
        )
        self.assertEqual(r_pmt.status, 200)

        r_2026 = await self.client.get("/api/tax/2026/summary")
        self.assertEqual(r_2026.status, 200)
        s2026 = await r_2026.json()
        # 401(k) and Apple Card excluded; Spouse missing-month warning present
        self.assertEqual(s2026["inputs_summary"]["spouse_fed_wages_cents"], 905000)
        self.assertEqual(s2026["inputs_summary"]["fed_withheld_cents"], 112000 + 40000)
        self.assertTrue(any(w["code"] == "missing_monthly_payslips" for w in s2026["reconciliation_warnings"]))

        # Waterfall & Provenance Drawer
        r_wf = await self.client.get("/api/tax/2025/waterfall")
        self.assertEqual(r_wf.status, 200)
        wf = await r_wf.json()
        first_item_id = next(s["items"][0]["id"] for s in wf["stages"] if s["items"])
        r_prov = await self.client.get(f"/api/line-items/{first_item_id}/provenance")
        self.assertEqual(r_prov.status, 200)
        self.assertTrue((await r_prov.json())["masked"])

        # Withholding plan for 2027
        r_plan = await self.client.post(
            "/api/withholding/plan",
            headers={"X-CSRF-Token": csrf},
            json={
                "target_year": 2027,
                "source_year": 2026,
                "user_annual_salary_cents": 15600000,
                "rsu_fed_supp_rate": "0.22",
            },
        )
        self.assertEqual(r_plan.status, 200)
        plan_data = await r_plan.json()
        self.assertEqual(plan_data["target_year"], 2027)
        self.assertIn("baselines", plan_data)
        self.assertIn("user_w4_step4c_per_check_cents", plan_data["targets"]["safe_harbor"]["federal"])
        self.assertIn("user_de4_extra_per_check_cents", plan_data["targets"]["safe_harbor"]["california"])
        self.assertIn("user_w4_step4c_per_check_cents", plan_data["targets"]["zero_april_balance"]["federal"])

        # Schedule AI populated dated_events & non-zero annualized Q1 tax
        r_ai = await self.client.get("/api/tax/2026/summary?schedule_ai=1")
        self.assertEqual(r_ai.status, 200)
        ai_data = await r_ai.json()
        fed_ai = ai_data["quarterly"]["jurisdictions"]["federal"]["schedule_ai"]
        self.assertTrue(ai_data["quarterly"]["schedule_ai_enabled"])
        self.assertTrue(fed_ai["has_dated_events"])
        self.assertEqual(fed_ai["quarters"][-1]["annualized_agi_cents"], 905000)

        # Invalid numeric decimal rate returns 400 rather than 500
        r_bad_rate = await self.client.post(
            "/api/withholding/plan",
            headers={"X-CSRF-Token": csrf},
            json={"target_year": 2027, "source_year": 2026, "rsu_fed_supp_rate": "not-a-number"},
        )
        self.assertEqual(r_bad_rate.status, 400)

        # Optional JSON body endpoints accept empty body cleanly
        r_empty_preview = await self.client.post(
            "/api/auto-filing/preview",
            headers={"X-CSRF-Token": csrf},
        )
        self.assertEqual(r_empty_preview.status, 200)


if __name__ == "__main__":
    unittest.main()
