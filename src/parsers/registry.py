from __future__ import annotations

from typing import Any

from src.parsers.base import BaseParser, ParsedDocumentResult
from src.parsers.cal_employee_connect import CalEmployeeConnectPayslipParser
from src.parsers.forms_1099 import (
    AppleSavings1099IntParser,
    Chase1099IntParser,
    FidelityConsolidated1099Parser,
    WealthfrontConsolidated1099Parser,
)
from src.parsers.shareworks import Shareworks1099BParser, ShareworksQuarterlyParser
from src.parsers.statements_other import AppleCardStatementParser, FidelityNetBenefits401kParser
from src.parsers.workday_payslip import WorkdayPayslipParser
from src.parsers.w2_and_returns import PriorYearReturnParser, W2Parser

DEFAULT_TIER1_PARSERS: tuple[BaseParser, ...] = (
    WorkdayPayslipParser(),
    CalEmployeeConnectPayslipParser(),
    ShareworksQuarterlyParser(),
    Shareworks1099BParser(),
    AppleSavings1099IntParser(),
    Chase1099IntParser(),
    FidelityConsolidated1099Parser(),
    WealthfrontConsolidated1099Parser(),
    FidelityNetBenefits401kParser(),
    AppleCardStatementParser(),
    W2Parser(),
    PriorYearReturnParser(),
)


class ParserRegistry:
    """Versioned registry selecting the highest-confidence Tier 1 parser for a PDF."""

    def __init__(self, parsers: tuple[BaseParser, ...] | list[BaseParser] | None = None) -> None:
        self.parsers: tuple[BaseParser, ...] = (
            tuple(parsers) if parsers is not None else DEFAULT_TIER1_PARSERS
        )

    def parse_document(
        self,
        pages: list[dict[str, Any]],
        filename: str,
        *,
        extraction_status: str = "extracted",
        label_mappings: list[dict[str, Any]] | None = None,
        min_confidence: float = 0.65,
    ) -> ParsedDocumentResult:
        if extraction_status == "scanned_no_text":
            return ParsedDocumentResult(
                parser_name="none",
                parser_version="1.0",
                doc_category="unreadable_scan",
                doc_owner=None,
                tax_year=None,
                institution="Unknown",
                confidence=0.0,
                parse_status="unreadable_scan",
                warnings=[
                    {
                        "code": "unreadable_scan",
                        "severity": "error",
                        "message": "Unreadable Scan — Manual Entry Needed (PDF has zero extractable text characters).",
                    }
                ],
                suggested_folder_category="Needs Review",
            )

        if extraction_status in ("encrypted_pdf", "error"):
            return ParsedDocumentResult(
                parser_name="none",
                parser_version="1.0",
                doc_category="unclassified",
                doc_owner=None,
                tax_year=None,
                institution="Unknown",
                confidence=0.0,
                parse_status="error",
                warnings=[
                    {
                        "code": f"extraction_{extraction_status}",
                        "severity": "error",
                        "message": f"Cannot parse PDF with extraction_status={extraction_status}.",
                    }
                ],
                suggested_folder_category="Needs Review",
            )

        best_parser: BaseParser | None = None
        best_score = 0.0
        for parser in self.parsers:
            score = float(parser.can_parse(pages, filename))
            if score > best_score:
                best_score = score
                best_parser = parser

        if best_parser is None or best_score < min_confidence:
            return ParsedDocumentResult(
                parser_name="unmatched",
                parser_version="1.0",
                doc_category="unclassified",
                doc_owner=None,
                tax_year=None,
                institution="Unknown",
                confidence=best_score,
                parse_status="unmatched",
                warnings=[
                    {
                        "code": "no_tier1_match",
                        "severity": "warning",
                        "message": "Statement did not match any deterministic Tier 1 parser.",
                    }
                ],
                suggested_folder_category="Needs Review",
            )

        return best_parser.parse(pages, filename, label_mappings=label_mappings)
