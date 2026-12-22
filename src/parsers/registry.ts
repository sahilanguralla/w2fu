import type {
  DocumentPageRecord,
  ExtractionStatus,
  LabelMappingRecord,
} from '../../shared/types.js';
import { type BaseParser, type ParsedDocumentResult, createParsedDocumentResult } from './base.js';
import { CalEmployeeConnectPayslipParser } from './cal-employee-connect.js';
import { FidelityInvestmentReportParser } from './fidelity-statement.js';
import {
  AppleSavings1099IntParser,
  Chase1099IntParser,
  FidelityConsolidated1099Parser,
  WealthfrontConsolidated1099Parser,
} from './forms-1099.js';
import { Shareworks1099BParser, ShareworksQuarterlyParser } from './shareworks.js';
import { AppleCardStatementParser, FidelityNetBenefits401kParser } from './statements-other.js';
import { PriorYearReturnParser, W2Parser } from './w2-and-returns.js';
import { WorkdayPayslipParser } from './workday-payslip.js';

export const DEFAULT_TIER1_PARSERS: readonly BaseParser[] = [
  new WorkdayPayslipParser(),
  new CalEmployeeConnectPayslipParser(),
  new ShareworksQuarterlyParser(),
  new Shareworks1099BParser(),
  new AppleSavings1099IntParser(),
  new Chase1099IntParser(),
  new FidelityConsolidated1099Parser(),
  new FidelityInvestmentReportParser(),
  new WealthfrontConsolidated1099Parser(),
  new FidelityNetBenefits401kParser(),
  new AppleCardStatementParser(),
  new W2Parser(),
  new PriorYearReturnParser(),
];

/** Versioned registry selecting the highest-confidence Tier 1 parser for a PDF. */
export class ParserRegistry {
  readonly parsers: readonly BaseParser[];

  constructor(parsers?: readonly BaseParser[]) {
    this.parsers = parsers !== undefined ? [...parsers] : DEFAULT_TIER1_PARSERS;
  }

  parseDocument(
    pages: DocumentPageRecord[],
    filename: string,
    opts?: {
      extractionStatus?: ExtractionStatus;
      labelMappings?: LabelMappingRecord[] | null;
      minConfidence?: number;
    },
  ): ParsedDocumentResult {
    const extractionStatus = opts?.extractionStatus ?? 'extracted';
    const labelMappings = opts?.labelMappings;
    const minConfidence = opts?.minConfidence ?? 0.65;

    if (extractionStatus === 'scanned_no_text') {
      return createParsedDocumentResult({
        parserName: 'none',
        parserVersion: '1.0',
        docCategory: 'unreadable_scan',
        docOwner: null,
        taxYear: null,
        institution: 'Unknown',
        confidence: 0.0,
        parseStatus: 'unreadable_scan',
        warnings: [
          {
            code: 'unreadable_scan',
            severity: 'error',
            message:
              'Unreadable Scan — Manual Entry Needed (PDF has zero extractable text characters).',
          },
        ],
        suggestedFolderCategory: 'Needs Review',
      });
    }

    if (extractionStatus === 'encrypted_pdf' || extractionStatus === 'error') {
      return createParsedDocumentResult({
        parserName: 'none',
        parserVersion: '1.0',
        docCategory: 'unclassified',
        docOwner: null,
        taxYear: null,
        institution: 'Unknown',
        confidence: 0.0,
        parseStatus: 'error',
        warnings: [
          {
            code: `extraction_${extractionStatus}`,
            severity: 'error',
            message: `Cannot parse PDF with extraction_status=${extractionStatus}.`,
          },
        ],
        suggestedFolderCategory: 'Needs Review',
      });
    }

    let bestParser: BaseParser | null = null;
    let bestScore = 0.0;
    for (const parser of this.parsers) {
      const score = Number(parser.canParse(pages, filename));
      if (score > bestScore) {
        bestScore = score;
        bestParser = parser;
      }
    }

    if (bestParser === null || bestScore < minConfidence) {
      return createParsedDocumentResult({
        parserName: 'unmatched',
        parserVersion: '1.0',
        docCategory: 'unclassified',
        docOwner: null,
        taxYear: null,
        institution: 'Unknown',
        confidence: bestScore,
        parseStatus: 'unmatched',
        warnings: [
          {
            code: 'no_tier1_match',
            severity: 'warning',
            message: 'Statement did not match any deterministic Tier 1 parser.',
          },
        ],
        suggestedFolderCategory: 'Needs Review',
      });
    }

    return bestParser.parse(pages, filename, { labelMappings });
  }
}
