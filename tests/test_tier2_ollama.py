from __future__ import annotations

import asyncio
import json
import unittest
from typing import Any

from aiohttp import web

from src.config import AppConfig
from src.parsers.tier2_ollama import OllamaTier2Parser


def _make_config(
    *,
    llm_fallback_enabled: bool = True,
    ollama_base_url: str = "http://127.0.0.1:11434",
    llm_fallback_model: str = "qwen2.5:7b",
    ollama_keep_alive: str = "5m",
) -> AppConfig:
    return AppConfig(
        database_host="postgres",
        database_port=5432,
        database_name="w2fu",
        database_user="w2fu_app",
        database_password="test-db-password",
        nextcloud_url="https://cloud.example.com",
        nextcloud_username="w2fu",
        nextcloud_app_password="test-nc-password",
        nextcloud_tax_path="/Taxes",
        llm_fallback_enabled=llm_fallback_enabled,
        ollama_base_url=ollama_base_url,
        llm_fallback_model=llm_fallback_model,
        ollama_keep_alive=ollama_keep_alive,
    )


class _MockOllamaServer:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.status_code: int = 200
        self.raw_response_body: bytes | None = None
        self.chat_content: Any = ""
        self.delay_seconds: float = 0.0
        self._runner: web.AppRunner | None = None
        self.base_url: str = ""

    async def start(self) -> None:
        app = web.Application()
        app.router.add_post("/api/chat", self._handle_chat)
        self._runner = web.AppRunner(app)
        await self._runner.setup()
        site = web.TCPSite(self._runner, "127.0.0.1", 0)
        await site.start()
        sockets = site._server.sockets  # type: ignore[attr-defined]
        port = sockets[0].getsockname()[1]
        self.base_url = f"http://127.0.0.1:{port}"

    async def stop(self) -> None:
        if self._runner is not None:
            await self._runner.cleanup()
            self._runner = None

    async def _handle_chat(self, request: web.Request) -> web.Response:
        body_bytes = await request.read()
        self.requests.append(json.loads(body_bytes.decode("utf-8")))
        if self.delay_seconds > 0:
            await asyncio.sleep(self.delay_seconds)
        if self.status_code >= 400:
            return web.Response(
                status=self.status_code,
                text="Internal Ollama failure for secret-host",
            )
        if self.raw_response_body is not None:
            return web.Response(
                status=self.status_code,
                body=self.raw_response_body,
                content_type="application/json",
            )
        content_str = (
            self.chat_content
            if isinstance(self.chat_content, str)
            else json.dumps(self.chat_content)
        )
        return web.json_response(
            {
                "model": "qwen2.5:7b",
                "message": {"role": "assistant", "content": content_str},
                "done": True,
            }
        )


class OllamaTier2ParserTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.server = _MockOllamaServer()
        await self.server.start()

    async def asyncTearDown(self) -> None:
        await self.server.stop()

    async def test_disabled_config_refuses_outbound_call(self) -> None:
        cfg = _make_config(
            llm_fallback_enabled=False,
            ollama_base_url=self.server.base_url,
        )
        parser = OllamaTier2Parser(cfg)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Wages $1,000.00"}],
            "statement.pdf",
        )

        self.assertEqual(len(self.server.requests), 0)
        self.assertEqual(result.parser_name, "tier2_ollama")
        self.assertEqual(result.parser_version, "1.0")
        self.assertEqual(result.doc_category, "unclassified")
        self.assertIsNone(result.doc_owner)
        self.assertIsNone(result.tax_year)
        self.assertEqual(result.institution, "Unknown")
        self.assertEqual(result.confidence, 0.0)
        self.assertEqual(result.parse_status, "unmatched")
        self.assertEqual(result.line_items, [])
        self.assertTrue(
            any(w.get("code") == "llm_disabled" for w in result.warnings)
        )

    async def test_pii_stripped_and_request_payload_formatted(self) -> None:
        self.server.chat_content = {
            "tax_year": 2025,
            "doc_category": "paystub",
            "doc_owner": "user",
            "institution": "Acme Corp",
            "summary_total_dollars": 5200.00,
            "line_items": [
                {
                    "page_number": 1,
                    "category": "wage_regular",
                    "label": "Salary Pay",
                    "raw_line": "Salary Pay 02/16/2026 - 02/28/2026 $5,200.00",
                    "amount_dollars": 5200.00,
                    "taxable_fed": True,
                    "taxable_ca": True,
                    "taxable_ny": False,
                    "taxable_fica": True,
                    "explanation": "Regular semi-monthly salary",
                }
            ],
        }
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)

        pages = [
            {
                "page_number": 1,
                "raw_text": (
                    "1234 Market Street, Apt 5\n"
                    "San Francisco, CA 94105\n"
                    "SSN: 123-45-6789\n"
                    "Account No. Z00-112233\n"
                    "Account ACCT0001\n"
                    "Email: taxpayer.person@example.com\n"
                    "Salary Pay 02/16/2026 - 02/28/2026 $5,200.00\n"
                ),
            }
        ]
        result = await parser.parse(pages, "paystub.pdf")

        self.assertEqual(len(self.server.requests), 1)
        req = self.server.requests[0]
        self.assertEqual(req["model"], "qwen2.5:7b")
        self.assertIs(req["stream"], False)
        self.assertEqual(req["format"], "json")
        self.assertEqual(req["keep_alive"], "5m")
        self.assertEqual(req["options"], {"temperature": 0})

        prompt_text = "\n".join(m["content"] for m in req["messages"])
        for sensitive in (
            "123-45-6789",
            "Z00-112233",
            "ACCT0001",
            "taxpayer.person@example.com",
            "1234 Market Street",
            "94105",
        ):
            self.assertNotIn(sensitive, prompt_text)
        self.assertIn("Salary Pay 02/16/2026 - 02/28/2026 $5,200.00", prompt_text)
        self.assertEqual(result.parse_status, "needs_confirmation")
        self.assertEqual(len(result.line_items), 1)

    async def test_valid_verbatim_and_whitespace_normalized_items_yield_needs_confirmation(self) -> None:
        self.server.chat_content = {
            "tax_year": 2025,
            "doc_category": "1099_div",
            "doc_owner": "joint",
            "institution": "Fidelity",
            "summary_total_dollars": 1250.75,
            "line_items": [
                {
                    "page_number": 1,
                    "category": "dividend_ordinary",
                    "label": "Total Ordinary Dividends",
                    "raw_line": "1a Total Ordinary Dividends $1,000.50",
                    "amount_dollars": 1000.50,
                    "taxable_fed": True,
                    "taxable_ca": True,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "Box 1a ordinary dividends",
                },
                {
                    "page_number": 2,
                    "category": "interest_us_treasury",
                    "label": "US Treasury Interest",
                    "raw_line": "3 Interest on U.S. Savings Bonds and Treasury Obligations $250.25",
                    "amount_dollars": 250.25,
                    "taxable_fed": True,
                    "taxable_ca": False,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "Box 3 state-exempt US Treasury interest",
                },
            ],
        }
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)
        pages = [
            {
                "page_number": 1,
                "raw_text": "Fidelity 1099-DIV\n1a Total Ordinary Dividends $1,000.50\n",
            },
            {
                "page_number": 2,
                "raw_text": "Fidelity 1099-INT\n3   Interest on U.S. Savings Bonds   and Treasury Obligations   $250.25\n",
            },
        ]
        result = await parser.parse(pages, "fidelity_1099.pdf")

        self.assertEqual(result.parse_status, "needs_confirmation")
        self.assertEqual(result.tax_year, 2025)
        self.assertEqual(result.doc_category, "1099_div")
        self.assertEqual(result.doc_owner, "joint")
        self.assertEqual(result.institution, "Fidelity")
        self.assertEqual(len(result.line_items), 2)
        self.assertEqual(result.warnings, [])

        item1, item2 = result.line_items
        self.assertEqual(item1.parser_tier, "tier2")
        self.assertEqual(item1.confidence_status, "needs_confirmation")
        self.assertEqual(item1.amount_cents, 100050)
        self.assertEqual(item1.category, "dividend_ordinary")
        self.assertEqual(item1.owner, "joint")

        self.assertEqual(item2.parser_tier, "tier2")
        self.assertEqual(item2.confidence_status, "needs_confirmation")
        self.assertEqual(item2.amount_cents, 25025)
        self.assertTrue(item2.taxable_fed)
        self.assertFalse(item2.taxable_ca)

    async def test_hallucinated_quote_and_altered_digits_are_rejected(self) -> None:
        self.server.chat_content = {
            "tax_year": 2025,
            "doc_category": "1099_int",
            "doc_owner": "user",
            "institution": "Chase",
            "summary_total_dollars": 150.00,
            "line_items": [
                {
                    "page_number": 1,
                    "category": "interest_taxable",
                    "label": "Real Interest",
                    "raw_line": "Interest Income $150.00",
                    "amount_dollars": 150.00,
                    "taxable_fed": True,
                    "taxable_ca": True,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "Real line",
                },
                {
                    "page_number": 1,
                    "category": "interest_taxable",
                    "label": "Altered Digits",
                    "raw_line": "Interest Income $950.00",
                    "amount_dollars": 950.00,
                    "taxable_fed": True,
                    "taxable_ca": True,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "Hallucinated digit change",
                },
                {
                    "page_number": 1,
                    "category": "dividend_ordinary",
                    "label": "Invented Line",
                    "raw_line": "Phantom Dividend $500.00",
                    "amount_dollars": 500.00,
                    "taxable_fed": True,
                    "taxable_ca": True,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "Does not exist in PDF",
                },
            ],
        }
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Chase Bank\nInterest Income $150.00\n"}],
            "chase.pdf",
        )

        self.assertEqual(result.parse_status, "needs_confirmation")
        self.assertEqual(len(result.line_items), 1)
        self.assertEqual(result.line_items[0].amount_cents, 15000)
        rejected_warnings = [
            w for w in result.warnings if w.get("code") == "hallucinated_quote_rejected"
        ]
        self.assertEqual(len(rejected_warnings), 2)

    async def test_unknown_category_coerced_to_other_informational(self) -> None:
        self.server.chat_content = {
            "tax_year": 2025,
            "doc_category": "misc",
            "doc_owner": "spouse",
            "institution": "Vanguard",
            "summary_total_dollars": 42.00,
            "line_items": [
                {
                    "page_number": 1,
                    "category": "invented_tax_category",
                    "label": "Special Fee",
                    "raw_line": "Special Fee $42.00",
                    "amount_dollars": 42.00,
                    "taxable_fed": False,
                    "taxable_ca": False,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "Unknown category test",
                }
            ],
        }
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Special Fee $42.00"}],
            "vanguard.pdf",
        )

        self.assertEqual(len(result.line_items), 1)
        self.assertEqual(result.line_items[0].category, "other_informational")
        self.assertEqual(result.line_items[0].parser_tier, "tier2")
        self.assertEqual(result.line_items[0].confidence_status, "needs_confirmation")
        self.assertTrue(
            any(w.get("code") == "unknown_category_coerced" for w in result.warnings)
        )

    async def test_arithmetic_mismatch_triggers_warning(self) -> None:
        self.server.chat_content = {
            "tax_year": 2025,
            "doc_category": "1099_int",
            "doc_owner": "user",
            "institution": "Ally Bank",
            "summary_total_dollars": 500.00,
            "line_items": [
                {
                    "page_number": 1,
                    "category": "interest_taxable",
                    "label": "Interest",
                    "raw_line": "Interest $400.00",
                    "amount_dollars": 400.00,
                    "taxable_fed": True,
                    "taxable_ca": True,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "Interest line",
                }
            ],
        }
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Ally Bank\nTotal $500.00\nInterest $400.00"}],
            "ally.pdf",
        )

        self.assertEqual(result.parse_status, "needs_confirmation")
        self.assertEqual(len(result.line_items), 1)
        self.assertTrue(
            any(w.get("code") == "tier2_arithmetic_mismatch" for w in result.warnings)
        )

    async def test_malformed_json_returns_error_status(self) -> None:
        self.server.chat_content = "{not valid json!!!"
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Wages $100.00"}],
            "doc.pdf",
        )

        self.assertEqual(result.parse_status, "error")
        self.assertEqual(result.line_items, [])
        self.assertTrue(len(result.warnings) >= 1)

    async def test_http_500_returns_error_status(self) -> None:
        self.server.status_code = 500
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Wages $100.00"}],
            "doc.pdf",
        )

        self.assertEqual(result.parse_status, "error")
        self.assertEqual(result.line_items, [])
        self.assertTrue(len(result.warnings) >= 1)

    async def test_timeout_returns_error_status(self) -> None:
        self.server.delay_seconds = 1.5
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg, timeout_seconds=1)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Wages $100.00"}],
            "doc.pdf",
        )

        self.assertEqual(result.parse_status, "error")
        self.assertEqual(result.line_items, [])
        self.assertTrue(len(result.warnings) >= 1)

    async def test_network_connection_error_returns_error_status(self) -> None:
        await self.server.stop()
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg, timeout_seconds=2)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Wages $100.00"}],
            "doc.pdf",
        )

        self.assertEqual(result.parse_status, "error")
        self.assertEqual(result.line_items, [])
        self.assertTrue(len(result.warnings) >= 1)

    async def test_arithmetic_within_100_cents_does_not_warn_and_label_mappings_apply(self) -> None:
        self.server.chat_content = {
            "tax_year": 2025,
            "doc_category": "1099_int",
            "doc_owner": "user",
            "institution": "Ally Bank",
            "summary_total_dollars": 100.50,
            "line_items": [
                {
                    "page_number": 1,
                    "category": "interest_taxable",
                    "label": "Treasury Promo",
                    "raw_line": "Treasury Promo $100.00",
                    "amount_dollars": 100.00,
                    "taxable_fed": True,
                    "taxable_ca": True,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "Initial classification",
                }
            ],
        }
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)
        result = await parser.parse(
            [{"page_number": 1, "raw_text": "Ally Bank\nTreasury Promo $100.00"}],
            "ally.pdf",
            label_mappings=[
                {
                    "id": 7,
                    "institution": "Ally Bank",
                    "raw_label": "Treasury Promo",
                    "mapped_category": "interest_us_treasury",
                    "taxable_fed": True,
                    "taxable_ca": False,
                    "taxable_ny": False,
                    "taxable_fica": False,
                    "explanation": "User-confirmed US Treasury exemption",
                }
            ],
        )

        self.assertEqual(result.parse_status, "needs_confirmation")
        self.assertEqual(result.warnings, [])
        self.assertEqual(len(result.line_items), 1)
        item = result.line_items[0]
        self.assertEqual(item.category, "interest_us_treasury")
        self.assertFalse(item.taxable_ca)
        self.assertEqual(item.parser_tier, "tier2")
        self.assertEqual(item.confidence_status, "needs_confirmation")
        self.assertEqual(item.source_metadata.get("custom_label_mapping_id"), 7)

    async def test_page_capping_limits_to_8_pages_and_4000_chars(self) -> None:
        self.server.chat_content = {
            "tax_year": 2025,
            "doc_category": "statement",
            "doc_owner": "user",
            "institution": "Bank",
            "summary_total_dollars": None,
            "line_items": [],
        }
        cfg = _make_config(ollama_base_url=self.server.base_url)
        parser = OllamaTier2Parser(cfg)
        pages = [
            {"page_number": i, "raw_text": f"Page {i} " + ("X" * 5000)}
            for i in range(1, 12)
        ]
        result = await parser.parse(pages, "long.pdf")

        self.assertEqual(result.parse_status, "needs_confirmation")
        prompt_text = "\n".join(m["content"] for m in self.server.requests[0]["messages"])
        self.assertIn("Page 8 ", prompt_text)
        self.assertNotIn("Page 9 ", prompt_text)
        self.assertLess(prompt_text.count("X"), 8 * 4001)


if __name__ == "__main__":
    unittest.main()
