import type {
  ArithmeticCheck,
  DocumentPageRecord,
  DomainWarning,
  FilingStatus,
  LabelMappingRecord,
  OwnerRole,
  PdfTable,
} from '../../shared/types.js';
import { inferOwnerFromText } from '../account-registry.js';
import { normalizeStateCode } from '../state-registry.js';
import {
  type BaseParser,
  type ParsedDocumentResult,
  type ParsedLineItem,
  applyLabelMapping,
  createParsedDocumentResult,
  createParsedLineItem,
  normalizeCidText,
  tryParseDollarsToCents,
} from './base.js';

const YEAR_RE = /\b(20\d{2})\b/;
// Matches monetary amounts in W-2 text/tables while rejecting bare small box numbers like "2" or "15".
const W2_AMOUNT_PATTERN =
  '(?:\\(?[+-]?\\$\\d+(?:,\\d{3})*(?:\\.\\d{2})?-?\\)?|\\(?[+-]?\\d{1,3}(?:,\\d{3})+(?:\\.\\d{2})?-?\\)?|\\(?[+-]?\\d+\\.\\d{2}-?\\)?)';
const W2_AMOUNT_RE_G = new RegExp(W2_AMOUNT_PATTERN, 'g');
const W2_AMOUNT_RE_STRICT = new RegExp(`^${W2_AMOUNT_PATTERN}$`);

interface NormalizedPage {
  pageNumber: number;
  text: string;
  tables: PdfTable[];
}

function normalizedPages(pages: DocumentPageRecord[]): NormalizedPage[] {
  return pages.map((p, idx) => ({
    pageNumber: Number(p.page_number || idx + 1),
    text: normalizeCidText(String(p.raw_text ?? '')),
    tables: Array.isArray(p.tables_json) ? p.tables_json : [],
  }));
}

function normalizeSpacedDecimals(text: string): string {
  // Join spaced decimals like "498,200 . 00" without merging adjacent whole-dollar columns like "-500. 79,500."
  return text.replace(/(\d)\s*\.\s*(\d{2})(?![\d,.])/g, '$1.$2');
}

function isBoilerplateEmployerLine(candidate: string): boolean {
  const low = candidate.trim().toLowerCase();
  if (!low || low.length < 2) return true;
  if (
    /^(?:c\s+)?employer(?:'|’)?s?\s*(?:name|address|identification|state|fed)/i.test(low) ||
    /^name,?\s*address/i.test(low) ||
    /^address,?\s*and\s+zip/i.test(low) ||
    /^(?:ein|fein|control\s+number|omb\s+no|dept\.?\s+of|form\s+w-2|copy\s+[a-z0-9])/i.test(low) ||
    /^\d{2}-\d{7}$/.test(low) ||
    /^[a-f]\s+employee/i.test(low) ||
    /^1\s+wages/i.test(low)
  ) {
    return true;
  }
  return false;
}

function cleanEmployerCandidate(raw: string): string {
  // Strip trailing merged box labels on the same horizontal text line
  const stripped = raw
    .replace(
      /\s{2,}(?:[1-6]\s+(?:Wages|Federal|Social|Medicare)|[a-f]\s+Employee|b\s+Employer|d\s+Control|OMB\s+No).*$/i,
      '',
    )
    .trim();
  return stripped.slice(0, 80);
}

interface W2BoxSpec {
  boxNum: string;
  labelRe: RegExp;
  category: string;
  label: string;
  taxableFed: boolean;
  taxableCa: boolean;
  taxableNy: boolean;
  taxableFica: boolean;
  jurisdiction: string;
  explanation: string;
}

const W2_BOX_SPECS: readonly W2BoxSpec[] = [
  {
    boxNum: '1',
    labelRe: /\b1\s+Wages,\s*tips,\s*other\s+comp(?:ensation|\.)?/i,
    category: 'w2_box1_wages',
    label: 'W-2 Box 1 Federal Taxable Wages',
    taxableFed: true,
    taxableCa: false,
    taxableNy: false,
    taxableFica: false,
    jurisdiction: 'fed',
    explanation: 'Federal taxable wages reported in Form W-2 Box 1 (supersedes payslip YTD).',
  },
  {
    boxNum: '2',
    labelRe: /\b2\s+Federal\s+income\s+tax\s+withheld/i,
    category: 'withholding_fed',
    label: 'W-2 Box 2 Federal Tax Withheld',
    taxableFed: false,
    taxableCa: false,
    taxableNy: false,
    taxableFica: false,
    jurisdiction: 'fed',
    explanation: 'Total Federal income tax withheld reported in Form W-2 Box 2.',
  },
  {
    boxNum: '3',
    labelRe: /\b3\s+Social\s+security\s+wages/i,
    category: 'w2_box3_ss_wages',
    label: 'W-2 Box 3 Social Security Wages',
    taxableFed: false,
    taxableCa: false,
    taxableNy: false,
    taxableFica: true,
    jurisdiction: 'fed',
    explanation: 'OASDI Social Security taxable wages (capped at annual wage base).',
  },
  {
    boxNum: '4',
    labelRe: /\b4\s+Social\s+security\s+tax\s+withheld/i,
    category: 'withholding_oasdi',
    label: 'W-2 Box 4 Social Security Tax Withheld',
    taxableFed: false,
    taxableCa: false,
    taxableNy: false,
    taxableFica: false,
    jurisdiction: 'fed',
    explanation: 'OASDI Social Security tax withheld (6.2% up to wage base).',
  },
  {
    boxNum: '5',
    labelRe: /\b5\s+Medicare\s+wages\s+and\s+tips/i,
    category: 'w2_box5_medicare_wages',
    label: 'W-2 Box 5 Medicare Wages',
    taxableFed: false,
    taxableCa: false,
    taxableNy: false,
    taxableFica: true,
    jurisdiction: 'fed',
    explanation: 'Medicare taxable wages (no cap; includes 401(k) deferrals and RSU income).',
  },
  {
    boxNum: '6',
    labelRe: /\b6\s+Medicare\s+tax\s+withheld/i,
    category: 'withholding_medicare',
    label: 'W-2 Box 6 Medicare Tax Withheld',
    taxableFed: false,
    taxableCa: false,
    taxableNy: false,
    taxableFica: false,
    jurisdiction: 'fed',
    explanation: 'Total Medicare tax withheld (1.45% base + 0.9% Additional Medicare over $200k).',
  },
];

const W2_BOX12_SPECS: Record<string, [string, string, boolean, string]> = {
  D: [
    'w2_box12_d',
    'W-2 Box 12 Code D (401(k))',
    false,
    'Pre-tax 401(k) elective deferrals (informational; excluded from Box 1).',
  ],
  W: [
    'w2_box12_w',
    'W-2 Box 12 Code W (HSA)',
    true,
    'Employer + pre-tax HSA contributions: excluded Federal, taxable in California (non-conformity).',
  ],
  DD: [
    'w2_box12_dd',
    'W-2 Box 12 Code DD (Health Coverage)',
    false,
    'Informational cost of employer-sponsored health coverage (non-taxable).',
  ],
  C: [
    'w2_box12_c',
    'W-2 Box 12 Code C (Group-Term Life)',
    false,
    'Taxable cost of group-term life insurance over $50,000 (already included in Boxes 1, 3, and 5).',
  ],
  E: [
    'w2_box12_e',
    'W-2 Box 12 Code E (403(b))',
    false,
    'Pre-tax 403(b) elective deferrals (informational; excluded from Box 1).',
  ],
  G: [
    'w2_box12_g',
    'W-2 Box 12 Code G (457(b))',
    false,
    'Pre-tax 457(b) deferred compensation contributions (informational).',
  ],
  AA: [
    'w2_box12_aa',
    'W-2 Box 12 Code AA (Roth 401(k))',
    false,
    'Designated Roth contributions under a section 401(k) plan (informational; already in Box 1).',
  ],
  BB: [
    'w2_box12_bb',
    'W-2 Box 12 Code BB (Roth 403(b))',
    false,
    'Designated Roth contributions under a section 403(b) plan (informational; already in Box 1).',
  ],
  V: [
    'w2_box12_v',
    'W-2 Box 12 Code V (NSO Exercise Income)',
    false,
    'Income from exercise of nonstatutory stock options (informational; already included in Box 1).',
  ],
};

interface W2CopySegment {
  pageNumber: number;
  text: string;
  tables: PdfTable[];
  copyPriority: number;
}

interface W2ExtractedStateRow {
  stateCode: string;
  wagesCents: number;
  taxCents: number;
  hasTax: boolean;
  rawLine: string;
  pageNumber: number;
}

/** Deterministic Tier 1 parser for IRS Form W-2 Wage and Tax Statements. */
export class W2Parser implements BaseParser {
  readonly name = 'form_w2';
  readonly version = '2.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const norm = normalizedPages(pages);
    const lower = norm
      .map((p) => p.text)
      .join('\n')
      .toLowerCase();
    if (
      (lower.includes('form w-2') || lower.includes('wage and tax statement')) &&
      !lower.includes('w-2g')
    ) {
      return 0.96;
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    _filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const labelMappings = opts?.labelMappings;
    const norm = normalizedPages(pages);
    const fullText = norm.map((p) => p.text).join('\n');
    const lower = fullText.toLowerCase();

    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';
    const institution = this.inferEmployer(norm, fullText, lower);
    const ym = /(?:Wage\s+and\s+Tax\s+Statement|Form\s+W-2)[^\n]*?(20\d{2})/i.exec(fullText);
    const yAny = ym ? null : YEAR_RE.exec(fullText);
    const taxYear = ym?.[1] ? Number(ym[1]) : yAny?.[1] ? Number(yAny[1]) : null;

    const segments = this.buildRankedCopySegments(norm);
    const primary = segments[0];
    const items: ParsedLineItem[] = [];
    const seenBoxes = new Set<string>();
    const seenBox12 = new Set<string>();
    const seenBox14 = new Set<string>();
    const seenStates = new Set<string>();
    const detectedStates: string[] = [];

    const addDetectedState = (st: string) => {
      if (!detectedStates.includes(st)) {
        detectedStates.push(st);
      }
    };

    const emitBoxesFromSegment = (seg: W2CopySegment) => {
      const boxHits = this.extractBoxes1To6(seg);
      for (const spec of W2_BOX_SPECS) {
        if (seenBoxes.has(spec.boxNum)) continue;
        const hit = boxHits.get(spec.boxNum);
        if (!hit) continue;
        seenBoxes.add(spec.boxNum);
        const item = createParsedLineItem({
          pageNumber: seg.pageNumber,
          category: spec.category,
          label: spec.label,
          rawLine: hit.rawLine,
          amountCents: hit.cents,
          owner,
          jurisdiction: spec.jurisdiction,
          taxableFed: spec.taxableFed,
          taxableCa: spec.taxableCa,
          taxableNy: spec.taxableNy,
          taxableFica: spec.taxableFica,
          amountScope: 'annual',
          explanation: spec.explanation,
        });
        items.push(applyLabelMapping(institution, spec.label, item, labelMappings));
      }
    };

    const emitBox12FromSegment = (seg: W2CopySegment) => {
      for (const entry of this.extractBox12(seg)) {
        const dedupKey = `${entry.code}:${entry.cents}`;
        if (seenBox12.has(dedupKey)) continue;
        seenBox12.add(dedupKey);
        const spec = W2_BOX12_SPECS[entry.code];
        if (!spec) continue;
        const [cat, lbl, tca, expl] = spec;
        const item = createParsedLineItem({
          pageNumber: seg.pageNumber,
          category: cat,
          label: lbl,
          rawLine: entry.rawLine,
          amountCents: entry.cents,
          owner,
          jurisdiction: tca ? 'ca' : 'all',
          taxableFed: false,
          taxableCa: tca,
          taxableNy: false,
          taxableFica: false,
          amountScope: 'informational',
          explanation: expl,
        });
        items.push(applyLabelMapping(institution, lbl, item, labelMappings));
      }
    };

    const emitBox14FromSegment = (seg: W2CopySegment) => {
      for (const entry of this.extractBox14(seg)) {
        const dedupKey = `${entry.tag}:${entry.cents}`;
        if (seenBox14.has(dedupKey)) continue;
        seenBox14.add(dedupKey);
        if (entry.isCasdi) {
          addDetectedState('CA');
          const item = createParsedLineItem({
            pageNumber: seg.pageNumber,
            category: 'withholding_casdi',
            label: `W-2 Box 14 ${entry.displayTag} (CA SDI)`,
            rawLine: entry.rawLine,
            amountCents: entry.cents,
            owner,
            jurisdiction: 'ca',
            stateCode: 'CA',
            taxableFed: false,
            taxableCa: false,
            taxableNy: false,
            taxableFica: false,
            amountScope: 'annual',
            explanation:
              'California State Disability Insurance (CASDI/VPDI) withheld from Form W-2 Box 14.',
          });
          items.push(applyLabelMapping(institution, item.label, item, labelMappings));
        } else {
          const item = createParsedLineItem({
            pageNumber: seg.pageNumber,
            category: 'w2_box14_informational',
            label: `W-2 Box 14 ${entry.displayTag}`,
            rawLine: entry.rawLine,
            amountCents: entry.cents,
            owner,
            jurisdiction: 'all',
            taxableFed: false,
            taxableCa: false,
            taxableNy: false,
            taxableFica: false,
            amountScope: 'informational',
            explanation: `Informational W-2 Box 14 entry (${entry.displayTag}); not added separately to taxable income.`,
          });
          items.push(applyLabelMapping(institution, item.label, item, labelMappings));
        }
      }
    };

    const emitStatesFromSegment = (seg: W2CopySegment) => {
      for (const row of this.extractStateRows(seg)) {
        const dedupKey = `${row.stateCode}:${row.wagesCents}:${row.taxCents}`;
        if (seenStates.has(dedupKey)) continue;
        seenStates.add(dedupKey);
        addDetectedState(row.stateCode);
        const stLower = row.stateCode.toLowerCase();
        const wageCat =
          row.stateCode === 'CA' || row.stateCode === 'NY'
            ? `w2_box16_${stLower}_wages`
            : 'w2_box16_state_wages';
        const whCat =
          row.stateCode === 'CA' || row.stateCode === 'NY'
            ? `withholding_${stLower}`
            : 'withholding_state';

        const wageItem = createParsedLineItem({
          pageNumber: row.pageNumber,
          category: wageCat,
          label: `W-2 Box 16 ${row.stateCode} State Wages`,
          rawLine: row.rawLine,
          amountCents: row.wagesCents,
          owner,
          jurisdiction: stLower,
          stateCode: row.stateCode,
          taxableFed: false,
          taxableCa: row.stateCode === 'CA',
          taxableNy: row.stateCode === 'NY',
          taxableFica: false,
          amountScope: 'annual',
          explanation: `${row.stateCode} state taxable wages reported on Form W-2 Box 16.`,
        });
        items.push(applyLabelMapping(institution, wageItem.label, wageItem, labelMappings));

        if (row.hasTax || row.taxCents > 0) {
          const whItem = createParsedLineItem({
            pageNumber: row.pageNumber,
            category: whCat,
            label: `W-2 Box 17 ${row.stateCode} State Tax Withheld`,
            rawLine: row.rawLine,
            amountCents: row.taxCents,
            owner,
            jurisdiction: stLower,
            stateCode: row.stateCode,
            taxableFed: false,
            taxableCa: false,
            taxableNy: false,
            taxableFica: false,
            amountScope: 'annual',
            explanation: `${row.stateCode} state income tax withheld reported on Form W-2 Box 17.`,
          });
          items.push(applyLabelMapping(institution, whItem.label, whItem, labelMappings));
        }
      }
    };

    if (primary) {
      emitBoxesFromSegment(primary);
      emitBox12FromSegment(primary);
      emitBox14FromSegment(primary);
      emitStatesFromSegment(primary);
    }

    // Scan secondary copies only for continuation states or any missing Box 1-6/12/14
    for (const seg of segments.slice(1)) {
      emitBoxesFromSegment(seg);
      emitBox12FromSegment(seg);
      emitBox14FromSegment(seg);
      emitStatesFromSegment(seg);
    }

    const { arithmeticChecks, warnings } = this.runArithmeticChecks(items);
    const yrSuffix = taxYear ? ` (${taxYear})` : '';
    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'w2',
      docOwner: owner,
      taxYear,
      institution,
      taxWrapper: 'taxable',
      confidence: 0.96,
      parseStatus: 'parsed',
      lineItems: items,
      detectedStates,
      warnings,
      arithmeticChecks,
      suggestedFolderCategory: 'W-2',
      suggestedFilename: `W-2 - ${institution}${yrSuffix}.pdf`,
    });
  }

  private buildRankedCopySegments(norm: NormalizedPage[]): W2CopySegment[] {
    const candidates: W2CopySegment[] = [];

    for (const page of norm) {
      const low = page.text.toLowerCase();
      const isInstructionOnly =
        (low.includes('instructions for employee') || low.includes('notice to employee')) &&
        !W2_BOX_SPECS[0]!.labelRe.test(page.text) &&
        page.tables.length === 0;
      if (isInstructionOnly) continue;

      // Split stacked multi-copy pages (e.g., 4-up PDFs extracted sequentially onto one page)
      const splitIndices: number[] = [];
      const copyHeaderRe = /(?:^|\n)(?=Form\s+W-2\s+Wage\s+and\s+Tax\s+Statement)/gi;
      for (const m of page.text.matchAll(copyHeaderRe)) {
        if (m.index !== undefined) {
          splitIndices.push(m.index);
        }
      }

      const chunks: string[] = [];
      if (splitIndices.length > 1) {
        for (let i = 0; i < splitIndices.length; i += 1) {
          const start = splitIndices[i]!;
          const end = i + 1 < splitIndices.length ? splitIndices[i + 1]! : page.text.length;
          const chunk = page.text.slice(start, end).trim();
          if (chunk) chunks.push(chunk);
        }
      } else {
        chunks.push(page.text);
      }

      for (let i = 0; i < chunks.length; i += 1) {
        const chunkText = chunks[i]!;
        const cLow = chunkText.toLowerCase();
        let copyPriority = 0;
        if (/\bcopy\s+b\b/i.test(cLow)) copyPriority = 40;
        else if (/\bcopy\s+2\b/i.test(cLow)) copyPriority = 30;
        else if (/\bcopy\s+c\b/i.test(cLow)) copyPriority = 20;
        else if (/\bcopy\s+a\b/i.test(cLow)) copyPriority = 10;

        candidates.push({
          pageNumber: page.pageNumber,
          text: chunkText,
          tables: i === 0 ? page.tables : [],
          copyPriority,
        });
      }
    }

    if (candidates.length === 0 && norm.length > 0) {
      return [
        {
          pageNumber: norm[0]!.pageNumber,
          text: norm[0]!.text,
          tables: norm[0]!.tables,
          copyPriority: 0,
        },
      ];
    }

    const scoreSegment = (seg: W2CopySegment): number => {
      const boxes = this.extractBoxes1To6(seg).size;
      const box12 = this.extractBox12(seg).length;
      const box14 = this.extractBox14(seg).length;
      const states = this.extractStateRows(seg).length;
      return (
        seg.copyPriority + boxes * 10 + Math.min(box12, 4) * 3 + Math.min(box14, 3) * 2 + states * 5
      );
    };

    return [...candidates].sort((a, b) => scoreSegment(b) - scoreSegment(a));
  }

  private extractBoxes1To6(seg: W2CopySegment): Map<string, { cents: number; rawLine: string }> {
    const out = new Map<string, { cents: number; rawLine: string }>();
    const lines = seg.text.split(/\r?\n/);

    // 1. Paired two-column stacked headers (e.g., "1 Wages...   2 Federal...\n220,000.00   44,000.00")
    const pairedDefs: Array<[string, RegExp, string, RegExp]> = [
      ['1', W2_BOX_SPECS[0]!.labelRe, '2', W2_BOX_SPECS[1]!.labelRe],
      ['3', W2_BOX_SPECS[2]!.labelRe, '4', W2_BOX_SPECS[3]!.labelRe],
      ['5', W2_BOX_SPECS[4]!.labelRe, '6', W2_BOX_SPECS[5]!.labelRe],
    ];

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      for (const [bLeft, reLeft, bRight, reRight] of pairedDefs) {
        const mL = reLeft.exec(line);
        const mR = reRight.exec(line);
        if (!mL || !mR || mL.index >= mR.index) continue;

        // Check if values are inline on the same line first
        const leftSlice = line.slice(mL.index + mL[0].length, mR.index);
        const rightSlice = line.slice(mR.index + mR[0].length);
        const leftInline = leftSlice.match(W2_AMOUNT_RE_G);
        const rightInline = rightSlice.match(W2_AMOUNT_RE_G);
        if (leftInline?.[0] && !out.has(bLeft)) {
          const cents = tryParseDollarsToCents(leftInline[0]);
          if (cents !== null) out.set(bLeft, { cents, rawLine: line.trim() });
        }
        if (rightInline?.[0] && !out.has(bRight)) {
          const cents = tryParseDollarsToCents(rightInline[0]);
          if (cents !== null) out.set(bRight, { cents, rawLine: line.trim() });
        }

        // Otherwise check the next non-empty line for two column values
        if (!out.has(bLeft) && !out.has(bRight)) {
          for (let j = i + 1; j < Math.min(lines.length, i + 3); j += 1) {
            const nextLine = lines[j]!.trim();
            if (!nextLine) continue;
            const amts = nextLine.match(W2_AMOUNT_RE_G);
            if (amts && amts.length >= 2) {
              const cL = tryParseDollarsToCents(amts[0]!);
              const cR = tryParseDollarsToCents(amts[1]!);
              if (cL !== null)
                out.set(bLeft, { cents: cL, rawLine: `${line.trim()} | ${nextLine}` });
              if (cR !== null)
                out.set(bRight, { cents: cR, rawLine: `${line.trim()} | ${nextLine}` });
            }
            break;
          }
        }
      }
    }

    // 2. tables_json cells (same-cell "label\nvalue", adjacent [label, value], or row-below value)
    for (const table of seg.tables) {
      for (let r = 0; r < table.length; r += 1) {
        const row = table[r] ?? [];
        for (let c = 0; c < row.length; c += 1) {
          const cell = normalizeCidText(String(row[c] ?? '')).trim();
          if (!cell) continue;
          for (const spec of W2_BOX_SPECS) {
            if (out.has(spec.boxNum)) continue;
            const m = spec.labelRe.exec(cell);
            if (!m) continue;
            const after = cell.slice(m.index + m[0].length);
            const inCell = after.match(W2_AMOUNT_RE_G);
            if (inCell?.[0]) {
              const cents = tryParseDollarsToCents(inCell[0]);
              if (cents !== null) {
                out.set(spec.boxNum, { cents, rawLine: cell.replace(/\s+/g, ' ') });
                continue;
              }
            }
            const rightCell = normalizeCidText(String(row[c + 1] ?? '')).trim();
            if (rightCell && W2_AMOUNT_RE_STRICT.test(rightCell)) {
              const cents = tryParseDollarsToCents(rightCell);
              if (cents !== null) {
                out.set(spec.boxNum, { cents, rawLine: `${cell} ${rightCell}` });
                continue;
              }
            }
            const belowCell = normalizeCidText(String(table[r + 1]?.[c] ?? '')).trim();
            if (belowCell && W2_AMOUNT_RE_STRICT.test(belowCell)) {
              const cents = tryParseDollarsToCents(belowCell);
              if (cents !== null) {
                out.set(spec.boxNum, { cents, rawLine: `${cell} ${belowCell}` });
              }
            }
          }
        }
      }
    }

    // 3. Single-line inline & stacked two-line fallback in text
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      for (const spec of W2_BOX_SPECS) {
        if (out.has(spec.boxNum)) continue;
        const m = spec.labelRe.exec(line);
        if (!m) continue;
        const tail = line.slice(m.index + m[0].length);
        // Stop before another numbered box label on the same line
        const nextBoxIdx = tail.search(/\s{2,}[2-9]\s+[A-Za-z]/);
        const boundedTail = nextBoxIdx !== -1 ? tail.slice(0, nextBoxIdx) : tail;
        const inlineAmts = boundedTail.match(W2_AMOUNT_RE_G);
        if (inlineAmts?.[0]) {
          const cents = tryParseDollarsToCents(inlineAmts[0]);
          if (cents !== null) {
            out.set(spec.boxNum, { cents, rawLine: line.trim() });
            continue;
          }
        }
        // Stacked two-line ("1 Wages, tips, other comp.\n210,000.00") when no second box label on line
        if (nextBoxIdx === -1 && i + 1 < lines.length) {
          const nextLine = lines[i + 1]!.trim();
          if (W2_AMOUNT_RE_STRICT.test(nextLine)) {
            const cents = tryParseDollarsToCents(nextLine);
            if (cents !== null) {
              out.set(spec.boxNum, { cents, rawLine: `${line.trim()} | ${nextLine}` });
            }
          }
        }
      }
    }

    return out;
  }

  private extractBox12(
    seg: W2CopySegment,
  ): Array<{ code: string; cents: number; rawLine: string }> {
    const results: Array<{ code: string; cents: number; rawLine: string }> = [];
    const codesAlt = 'DD|AA|BB|D|W|C|E|G|V';

    // Inline: "12a D $23,500.00" or "12b Code W 4,300.00"
    const inlineRe = new RegExp(
      `(?:^|\\s{2,}|\\n)\\s*12[a-d]?\\s+(?:Code\\s+)?(${codesAlt})\\s+(${W2_AMOUNT_PATTERN})`,
      'gim',
    );
    for (const m of seg.text.matchAll(inlineRe)) {
      const code = (m[1] ?? '').toUpperCase();
      const cents = m[2] ? tryParseDollarsToCents(m[2]) : null;
      if (code && cents !== null) {
        results.push({ code, cents, rawLine: m[0].trim() });
      }
    }

    // Stacked: "12a See instructions for box 12\nD 23,500.00" or "12b\nW 4,300.00" or "12a\nCode\nD\n23,500.00"
    const stackedRe = new RegExp(
      `(?:^|\\n)\\s*12[a-d](?:\\s+See\\s+instructions[^\\n]*)?\\s*\\n\\s*(?:Code\\s*\\n?\\s*)?(${codesAlt})\\s+(${W2_AMOUNT_PATTERN})`,
      'gim',
    );
    for (const m of seg.text.matchAll(stackedRe)) {
      const code = (m[1] ?? '').toUpperCase();
      const cents = m[2] ? tryParseDollarsToCents(m[2]) : null;
      if (code && cents !== null) {
        results.push({ code, cents, rawLine: m[0].replace(/\s+/g, ' ').trim() });
      }
    }

    // tables_json cells
    const cellRe = new RegExp(`12[a-d]?[\\s\\S]*?\\b(${codesAlt})\\s+(${W2_AMOUNT_PATTERN})`, 'i');
    for (const table of seg.tables) {
      for (const row of table) {
        for (let c = 0; c < row.length; c += 1) {
          const cell = normalizeCidText(String(row[c] ?? '')).trim();
          if (!cell || !/\b12[a-d]?\b/i.test(cell)) continue;
          const m = cellRe.exec(cell);
          if (m?.[1] && m[2]) {
            const cents = tryParseDollarsToCents(m[2]);
            if (cents !== null) {
              results.push({
                code: m[1].toUpperCase(),
                cents,
                rawLine: cell.replace(/\s+/g, ' '),
              });
              continue;
            }
          }
          // Adjacent cells: ["12a", "D", "23,500.00"]
          const nextCode = normalizeCidText(String(row[c + 1] ?? ''))
            .trim()
            .toUpperCase();
          const nextAmt = normalizeCidText(String(row[c + 2] ?? '')).trim();
          if (nextCode in W2_BOX12_SPECS && W2_AMOUNT_RE_STRICT.test(nextAmt)) {
            const cents = tryParseDollarsToCents(nextAmt);
            if (cents !== null) {
              results.push({ code: nextCode, cents, rawLine: `${cell} ${nextCode} ${nextAmt}` });
            }
          }
        }
      }
    }

    return results;
  }

  private extractBox14(
    seg: W2CopySegment,
  ): Array<{ tag: string; displayTag: string; cents: number; isCasdi: boolean; rawLine: string }> {
    const out: Array<{
      tag: string;
      displayTag: string;
      cents: number;
      isCasdi: boolean;
      rawLine: string;
    }> = [];

    const parseBox14Lines = (lines: string[]) => {
      const casdiRe = new RegExp(
        `\\b(CA[-_\\s]?SDI|CASDI|VPDI|VDI)\\b[^\\n$0-9]*?(${W2_AMOUNT_PATTERN})`,
        'gi',
      );
      const infoRe = new RegExp(
        `\\b(RSU|ESPP|(?:IRC\\s*)?414\\(?H\\)?)\\b[^\\n$0-9]*?(${W2_AMOUNT_PATTERN})`,
        'gi',
      );

      for (const raw of lines) {
        for (const m of raw.matchAll(casdiRe)) {
          const displayTag = (m[1] ?? '').trim().toUpperCase();
          const cents = m[2] ? tryParseDollarsToCents(m[2]) : null;
          if (cents !== null && cents > 0) {
            out.push({
              tag: 'CASDI',
              displayTag,
              cents,
              isCasdi: true,
              rawLine: raw.trim(),
            });
          }
        }
        for (const m of raw.matchAll(infoRe)) {
          const displayTag = (m[1] ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
          const normTag = displayTag.replace(/[^A-Z0-9]/g, '');
          const cents = m[2] ? tryParseDollarsToCents(m[2]) : null;
          if (cents !== null && cents > 0) {
            out.push({
              tag: normTag,
              displayTag,
              cents,
              isCasdi: false,
              rawLine: raw.trim(),
            });
          }
        }
      }
    };

    // Text Box 14 region ("14 Other" until "15 State" or next major section)
    const lines = seg.text.split(/\r?\n/);
    let inBox14 = false;
    const box14Lines: string[] = [];
    for (const line of lines) {
      if (/\b14\s+Other\b/i.test(line)) {
        inBox14 = true;
        box14Lines.push(line);
        continue;
      }
      if (inBox14) {
        if (/\b15\s+State\b|\bForm\s+W-2\b|\bCopy\s+[A-Z0-9]\b/i.test(line)) {
          inBox14 = false;
          continue;
        }
        if (line.trim()) {
          box14Lines.push(line);
        }
      }
    }
    parseBox14Lines(box14Lines);

    // tables_json cells mentioning "14 Other"
    for (const table of seg.tables) {
      for (let r = 0; r < table.length; r += 1) {
        const row = table[r] ?? [];
        for (let c = 0; c < row.length; c += 1) {
          const cell = normalizeCidText(String(row[c] ?? ''));
          if (/\b14\s+Other\b/i.test(cell)) {
            parseBox14Lines(cell.split(/\r?\n/));
            const below = normalizeCidText(String(table[r + 1]?.[c] ?? ''));
            if (below) parseBox14Lines(below.split(/\r?\n/));
          }
        }
      }
    }

    return out;
  }

  private extractStateRows(seg: W2CopySegment): W2ExtractedStateRow[] {
    const rows: W2ExtractedStateRow[] = [];

    // 1. Inline repeated headers: "15 State CA   16 State wages... $214,150.00   17 State income tax $18,500.00"
    const inlineStateRe = new RegExp(
      `15\\s+State\\s+([A-Z]{2})\\b[^\\n]*?16\\s+State\\s+wages[^\\n]*?(${W2_AMOUNT_PATTERN})(?:[^\\n]*?17\\s+State\\s+income\\s+tax[^\\n]*?(${W2_AMOUNT_PATTERN}))?`,
      'gi',
    );
    for (const m of seg.text.matchAll(inlineStateRe)) {
      const st = normalizeStateCode(m[1] ?? '');
      if (!st || !m[2]) continue;
      const wagesCents = tryParseDollarsToCents(m[2]);
      if (wagesCents === null) continue;
      const taxCents = m[3] ? (tryParseDollarsToCents(m[3]) ?? 0) : 0;
      rows.push({
        stateCode: st,
        wagesCents,
        taxCents,
        hasTax: m[3] !== undefined,
        rawLine: m[0].trim(),
        pageNumber: seg.pageNumber,
      });
    }

    // 2. Stacked tabular multi-state grid without repeated headers
    const lines = seg.text.split(/\r?\n/);
    let inStateGrid = false;
    for (const line of lines) {
      if (/\b15\s+State\b/i.test(line) && /\b16\s+State\s+wages/i.test(line)) {
        // If inlineStateRe didn't already match a state code on this header line, read following data rows
        inStateGrid = true;
        continue;
      }
      if (!inStateGrid) continue;
      const trimmed = line.trim();
      if (
        !trimmed ||
        /\b(?:Form\s+W-2|Copy\s+[A-Z0-9]|Department\s+of|Instructions)\b/i.test(trimmed)
      ) {
        inStateGrid = false;
        continue;
      }
      const mRow = /^([A-Z]{2})\b(.*)$/.exec(trimmed);
      if (!mRow?.[1]) {
        inStateGrid = false;
        continue;
      }
      const st = normalizeStateCode(mRow[1]);
      if (!st) {
        inStateGrid = false;
        continue;
      }
      const rest = mRow[2] ?? '';
      const amts = rest.match(W2_AMOUNT_RE_G);
      if (!amts || amts.length === 0) continue;
      const wagesCents = tryParseDollarsToCents(amts[0]!);
      if (wagesCents === null) continue;
      const hasTax = amts.length >= 2;
      const taxCents = hasTax ? (tryParseDollarsToCents(amts[1]!) ?? 0) : 0;
      rows.push({
        stateCode: st,
        wagesCents,
        taxCents,
        hasTax,
        rawLine: trimmed,
        pageNumber: seg.pageNumber,
      });
    }

    // 3. tables_json Box 15-17 grids
    for (const table of seg.tables) {
      for (let r = 0; r < table.length; r += 1) {
        const headerRow = (table[r] ?? []).map((c) => normalizeCidText(String(c ?? '')).trim());
        const stIdx = headerRow.findIndex((c) => /\b15\s+State\b/i.test(c));
        const wageIdx = headerRow.findIndex((c) => /\b16\s+State\s+wages/i.test(c));
        if (stIdx === -1 || wageIdx === -1) continue;
        const taxIdx = headerRow.findIndex((c) => /\b17\s+State\s+income\s+tax/i.test(c));

        for (let dr = r + 1; dr < table.length; dr += 1) {
          const dataRow = table[dr] ?? [];
          const stRaw = normalizeCidText(String(dataRow[stIdx] ?? '')).trim();
          const st = normalizeStateCode(stRaw);
          if (!st) break;
          const wageStr = normalizeCidText(String(dataRow[wageIdx] ?? '')).trim();
          const wageMatch = wageStr.match(W2_AMOUNT_RE_G);
          if (!wageMatch?.[0]) continue;
          const wagesCents = tryParseDollarsToCents(wageMatch[0]);
          if (wagesCents === null) continue;
          let taxCents = 0;
          let hasTax = false;
          if (taxIdx !== -1) {
            const taxStr = normalizeCidText(String(dataRow[taxIdx] ?? '')).trim();
            const taxMatch = taxStr.match(W2_AMOUNT_RE_G);
            if (taxMatch?.[0]) {
              const parsedTax = tryParseDollarsToCents(taxMatch[0]);
              if (parsedTax !== null) {
                taxCents = parsedTax;
                hasTax = true;
              }
            }
          }
          rows.push({
            stateCode: st,
            wagesCents,
            taxCents,
            hasTax,
            rawLine: dataRow.map((c) => String(c ?? '').trim()).join(' '),
            pageNumber: seg.pageNumber,
          });
        }
      }
    }

    return rows;
  }

  private runArithmeticChecks(items: ParsedLineItem[]): {
    arithmeticChecks: ArithmeticCheck[];
    warnings: DomainWarning[];
  } {
    const arithmeticChecks: ArithmeticCheck[] = [];
    const warnings: DomainWarning[] = [];

    const amountOf = (cat: string): number | null => {
      const found = items.find((i) => i.category === cat);
      return found ? found.amountCents : null;
    };

    const box1 = amountOf('w2_box1_wages');
    const box3 = amountOf('w2_box3_ss_wages');
    const box4 = amountOf('withholding_oasdi');
    const box5 = amountOf('w2_box5_medicare_wages');
    const box6 = amountOf('withholding_medicare');
    const box12d = amountOf('w2_box12_d');

    if (box12d !== null && box12d > 0 && box1 !== null && box5 !== null) {
      const passed = box5 >= box1;
      arithmeticChecks.push({
        check: 'w2_box5_ge_box1_with_401k',
        expected_cents: box1,
        actual_cents: box5,
        diff_cents: box5 - box1,
        passed,
      });
      if (!passed) {
        warnings.push({
          code: 'w2_box5_lt_box1',
          severity: 'warning',
          title: 'W-2 Medicare wages below Box 1 wages',
          message: `W-2 Box 5 Medicare wages (${box5}) are less than Box 1 wages (${box1}) despite pre-tax 401(k) deferrals (Box 12 D = ${box12d}).`,
        });
      }
    }

    if (box3 !== null && box3 > 0 && box4 !== null) {
      const expectedOasdi = Math.round(box3 * 0.062);
      const diff = box4 - expectedOasdi;
      const tolerance = Math.max(500, Math.round(expectedOasdi * 0.01));
      const passed = Math.abs(diff) <= tolerance;
      arithmeticChecks.push({
        check: 'w2_box4_oasdi_rate',
        expected_cents: expectedOasdi,
        actual_cents: box4,
        diff_cents: diff,
        passed,
      });
      if (!passed) {
        warnings.push({
          code: 'w2_oasdi_rate_mismatch',
          severity: 'warning',
          title: 'W-2 Box 4 OASDI withholding rate mismatch',
          message: `W-2 Box 4 OASDI withheld (${box4}) differs from expected 6.2% of Box 3 (${expectedOasdi}).`,
        });
      }
    }

    if (box5 !== null && box5 > 0 && box6 !== null) {
      const addlMedBase = Math.max(0, box5 - 20000000);
      const expectedMed = Math.round(box5 * 0.0145) + Math.round(addlMedBase * 0.009);
      const diff = box6 - expectedMed;
      const tolerance = Math.max(500, Math.round(expectedMed * 0.01));
      const passed = Math.abs(diff) <= tolerance;
      arithmeticChecks.push({
        check: 'w2_box6_medicare_rate',
        expected_cents: expectedMed,
        actual_cents: box6,
        diff_cents: diff,
        passed,
      });
      if (!passed) {
        warnings.push({
          code: 'w2_medicare_rate_mismatch',
          severity: 'warning',
          title: 'W-2 Box 6 Medicare withholding rate mismatch',
          message: `W-2 Box 6 Medicare withheld (${box6}) differs from expected Medicare tax (${expectedMed}).`,
        });
      }
    }

    return { arithmeticChecks, warnings };
  }

  private inferEmployer(norm: NormalizedPage[], fullText: string, lowered: string): string {
    // 1. Check tables_json Box c cells first
    for (const page of norm) {
      for (const table of page.tables) {
        for (const row of table) {
          for (const rawCell of row) {
            const cell = normalizeCidText(String(rawCell ?? '')).trim();
            if (!/(?:^|\b)c\s+Employer(?:['’]s)?\s+name/i.test(cell)) continue;
            const cellLines = cell
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean);
            for (const cand of cellLines.slice(1)) {
              const cleaned = cleanEmployerCandidate(cand);
              if (!isBoilerplateEmployerLine(cleaned)) {
                return cleaned;
              }
            }
          }
        }
      }
    }

    // 2. Check text for Box c header ("c Employer's name, address, and ZIP code") and read next line
    const lines = fullText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (/(?:^|\s)c\s+Employer(?:['’]s)?\s+name/i.test(line)) {
        for (let j = i + 1; j < Math.min(lines.length, i + 4); j += 1) {
          const nextLine = cleanEmployerCandidate(lines[j] ?? '');
          if (!nextLine) continue;
          if (!isBoilerplateEmployerLine(nextLine)) {
            return nextLine;
          }
        }
      }
    }

    // 3. Inline "Employer: Acme Corp, Inc."
    const mInline = /\bEmployer(?:['’]s)?(?:\s+name)?\s*:\s*([^\n]+)/i.exec(fullText);
    if (mInline?.[1]) {
      const candidate = cleanEmployerCandidate(mInline[1]);
      if (!isBoilerplateEmployerLine(candidate)) {
        return candidate;
      }
    }

    if (lowered.includes('state of california') || lowered.includes('cal employee connect')) {
      return 'State of California';
    }
    return 'Employer';
  }
}

// ---------------------------------------------------------------------------
// PriorYearReturnParser helpers
// ---------------------------------------------------------------------------

interface ReturnPageClassification {
  is1040: boolean;
  is1040X: boolean;
  isCa540: boolean;
  isNyIt203: boolean;
}

function classifyReturnPage(txt: string): ReturnPageClassification {
  const tLow = txt.toLowerCase();
  const header = txt
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 6)
    .join('\n')
    .toLowerCase();

  const is1040X =
    (tLow.includes('form 1040-x') ||
      tLow.includes('form 1040x') ||
      tLow.includes('amended u.s. individual income tax return')) &&
    !tLow.includes('attach to form 1040-x') &&
    !/\binstructions\s+for\s+form\s+1040-?x\b/i.test(header);

  const is1040Attachment =
    tLow.includes('attach to form 1040') ||
    /\bform\s+1040\s*,\s*line\b/i.test(txt) ||
    /\bform\s+1040-(?:v|es)\b/i.test(header) ||
    (/(?:^|\n)\s*schedule\s+(?:[1-3]|[a-f]|h|j|r|se|8812)\b/i.test(header) &&
      !header.includes('u.s. individual income tax return')) ||
    (/(?:^|\n)\s*form\s+(?!1040\b|1040-sr\b|1040-x\b|1040x\b)\d{3,4}\b/i.test(header) &&
      !header.includes('form 1040') &&
      !header.includes('u.s. individual income tax return'));

  const is1040 =
    !is1040X &&
    !is1040Attachment &&
    (tLow.includes('form 1040') || tLow.includes('u.s. individual income tax return'));

  const isCaAttachment =
    tLow.includes('attach to form 540') ||
    (/(?:^|\n)\s*(?:schedule\s+ca\b|schedule\s+d\s*\(540\)|schedule\s+s\b|ftb\s+\d{4}|form\s+540-(?:es|v)\b|worksheet\b)/i.test(
      header,
    ) &&
      !header.includes('california resident income tax return') &&
      !/\b(?:form\s+540|540\s+20\d{2})\b[^\n]*\bside\s+[1-4]\b/i.test(header));

  const isCa540 =
    !isCaAttachment &&
    (tLow.includes('form 540') ||
      tLow.includes('california resident income tax return') ||
      /\b540\s+20\d{2}\s+side\s+[1-4]\b/i.test(header));

  const isNyAttachment =
    tLow.includes('attach to form it-203') ||
    /\bit-203-(?:b|att|c|d)\b/i.test(header) ||
    (/\bworksheet\b/i.test(header) &&
      !header.includes('nonresident and part-year resident income tax return'));

  const isNyIt203 =
    !isNyAttachment &&
    (tLow.includes('it-203') ||
      tLow.includes('nonresident and part-year resident income tax return'));

  return { is1040, is1040X, isCa540, isNyIt203 };
}

const INSTRUCTION_PREV_WORDS = new Set([
  'line',
  'lines',
  'and',
  'from',
  'through',
  'thru',
  'to',
  'part',
  'schedule',
  'form',
  'section',
  'page',
]);

/**
 * Extract monetary amounts from the tail of a tax-return line, stripping glued box line numbers
 * (e.g. `11a500,000.`, `2495,000.`, `.6432,500.00`) without corrupting valid amounts like `$24,500.00`.
 */
function extractReturnAmountsFromTail(tail: string, lineNumbers: readonly string[]): number[] {
  let normalized = normalizeSpacedDecimals(tail);
  // Remove parenthetical line instructions such as "(add lines 48 and 49)"
  normalized = normalized.replace(/\((?:add|subtract|combine|see|from|enter)[^)]*\)/gi, ' ');
  // Mark leader-dot runs glued directly onto digits/alphanumerics with a sentinel '·'
  normalized = normalized.replace(/(?:\.\s*){2,}(?=[A-Za-z0-9])/g, ' ·');
  normalized = normalized.replace(/(?:\.\s*){2,}/g, ' ');

  const sortedLineNums = [...lineNumbers].sort((a, b) => b.length - a.length);
  const rawTokens = normalized.split(/\s+/).filter(Boolean);
  const amounts: number[] = [];

  for (let i = 0; i < rawTokens.length; i += 1) {
    let token = rawTokens[i]!;
    const prevWord = (rawTokens[i - 1] ?? '').toLowerCase().replace(/[^a-z]/g, '');
    const hadLeaderDot = token.startsWith('·');
    if (hadLeaderDot) {
      token = token.slice(1);
    }

    // Strip trailing sentence punctuation like commas/semicolons/colons, preserving trailing '.' on whole dollars
    token = token.replace(/^[,;:]+|[,;:]+$/g, '');
    if (!token) continue;

    // Skip standalone box number tokens (e.g., "17", "19", "50", "11a")
    if (sortedLineNums.some((ln) => token.toLowerCase() === ln.toLowerCase())) {
      continue;
    }

    // Strip glued line number prefix when safe
    if (!token.startsWith('$')) {
      for (const ln of sortedLineNums) {
        if (!token.toLowerCase().startsWith(ln.toLowerCase())) continue;
        const rem = token.slice(ln.length);
        if (!rem) continue;

        const isAlphanumericLn = /[a-z]/i.test(ln);
        const hasOversizedCommaHead =
          /^\d{4,},/.test(token) && /^\d{1,3}(?:,\d{3})+(?:\.\d{2}|\.)?$/.test(rem);
        const isGluedAfterLeaderDot =
          hadLeaderDot && /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2}|\.)$/.test(rem);

        if (isAlphanumericLn && /^[+-]?\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2}|\.)?$/.test(rem)) {
          token = rem;
          break;
        }
        if (hasOversizedCommaHead || isGluedAfterLeaderDot) {
          token = rem;
          break;
        }
      }
    }

    // Check if token looks like a monetary value (not a line reference number like "line 15")
    const hasMoneyCue = /[$.,]/.test(token);
    if (!hasMoneyCue && INSTRUCTION_PREV_WORDS.has(prevWord)) {
      continue;
    }
    if (!hasMoneyCue) {
      // Bare integer without $, comma, or dot: only accept if >= 3 digits or at very end after a box num
      const prevTok = (rawTokens[i - 1] ?? '').replace(/^·/, '');
      const prevWasBoxNum = sortedLineNums.some((ln) => prevTok.toLowerCase() === ln.toLowerCase());
      if (!prevWasBoxNum && !/^[+-]?\d{3,}$/.test(token)) {
        continue;
      }
    }

    if (!/^\(?[+-]?\$?[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2}|\.)?-?\)?$/.test(token)) {
      continue;
    }

    const cents = tryParseDollarsToCents(token);
    if (cents !== null) {
      amounts.push(cents);
    }
  }

  return amounts;
}

function detectFilingStatus(mainPagesText: string): FilingStatus {
  const checkedPatterns: Array<[RegExp, FilingStatus]> = [
    [/(?:\[x\]\s*|\(x\)\s*|[☒☑✓✔]\s*|(?:^|\s)x\s+)married\s+filing\s+jointly/im, 'mfj'],
    [/(?:\[x\]\s*|\(x\)\s*|[☒☑✓✔]\s*|(?:^|\s)x\s+)married\s+filing\s+separately/im, 'mfs'],
    [/(?:\[x\]\s*|\(x\)\s*|[☒☑✓✔]\s*|(?:^|\s)x\s+)head\s+of\s+household/im, 'hoh'],
    [/(?:\[x\]\s*|\(x\)\s*|[☒☑✓✔]\s*|(?:^|\s)x\s+)single\b/im, 'single'],
    [
      /married\s+filing\s+jointly[ ]?(?:\[x\]|\(x\)|[☒☑✓✔])(?!\s*(?:single|married|head|qualifying))/im,
      'mfj',
    ],
    [
      /married\s+filing\s+separately[ ]?(?:\[x\]|\(x\)|[☒☑✓✔])(?!\s*(?:single|married|head|qualifying))/im,
      'mfs',
    ],
    [
      /head\s+of\s+household[ ]?(?:\[x\]|\(x\)|[☒☑✓✔])(?!\s*(?:single|married|head|qualifying))/im,
      'hoh',
    ],
    [/\bsingle[ ]?(?:\[x\]|\(x\)|[☒☑✓✔])(?!\s*(?:single|married|head|qualifying))/im, 'single'],
  ];

  for (const [re, status] of checkedPatterns) {
    if (re.test(mainPagesText)) {
      return status;
    }
  }

  // Fallback for simplified fixtures listing a single unambiguous filing status without checkboxes
  const present: FilingStatus[] = [];
  const lower = mainPagesText.toLowerCase();
  if (lower.includes('married filing jointly')) present.push('mfj');
  if (lower.includes('married filing separately')) present.push('mfs');
  if (lower.includes('head of household')) present.push('hoh');
  if (/\bsingle\b/.test(lower)) present.push('single');
  if (present.length === 1) {
    return present[0]!;
  }
  return 'mfj';
}

interface MatchedReturnField {
  priority: number;
  cents: number;
  item: ParsedLineItem;
}

const NY_EXCLUDED_TAX_LINE_RE =
  /\b(?:withheld|withholding|payment|payments|overpaid|refund|estimated|credit|amount\s+you\s+owe)\b/i;

/** Deterministic Tier 1 parser for prior-year Form 1040/1040-X, CA Form 540, and NY IT-203 returns. */
export class PriorYearReturnParser implements BaseParser {
  readonly name = 'prior_year_return';
  readonly version = '2.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const norm = normalizedPages(pages);
    const lower = norm
      .map((p) => p.text)
      .join('\n')
      .toLowerCase();
    const has1040 =
      lower.includes('form 1040') ||
      lower.includes('form 1040-x') ||
      lower.includes('form 1040x') ||
      lower.includes('u.s. individual income tax return');
    const has540 =
      lower.includes('form 540') || lower.includes('california resident income tax return');
    const hasIt203 =
      lower.includes('it-203') ||
      lower.includes('nonresident and part-year resident income tax return');
    if (has1040 || has540 || hasIt203) {
      return 0.92;
    }
    return 0.0;
  }

  parse(
    pages: DocumentPageRecord[],
    _filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult {
    const labelMappings = opts?.labelMappings;
    const norm = normalizedPages(pages);
    const fullText = norm.map((p) => p.text).join('\n');

    const ym =
      /(?:Form\s+(?:1040-?X|1040|540|IT-203)|Tax\s+Return)[^\n]*?(20\d{2})/i.exec(fullText) ??
      /\b(20\d{2})\s+(?:California\s+Resident|Form\s+(?:1040|540|IT-203))/i.exec(fullText);
    const yAny = ym ? null : YEAR_RE.exec(fullText);
    const taxYear = ym?.[1] ? Number(ym[1]) : yAny?.[1] ? Number(yAny[1]) : null;

    const matched = new Map<string, MatchedReturnField>();
    const formsFound: string[] = [];
    const mainPagesTextParts: string[] = [];

    const recordMatch = (optsRec: {
      sumKey: string;
      priority: number;
      pageNumber: number;
      category: string;
      label: string;
      rawLine: string;
      cents: number;
      jurisdiction: string;
      explanation: string;
    }) => {
      const existing = matched.get(optsRec.sumKey);
      if (existing && existing.priority >= optsRec.priority) {
        return;
      }
      const item = createParsedLineItem({
        pageNumber: optsRec.pageNumber,
        category: optsRec.category,
        label: optsRec.label,
        rawLine: optsRec.rawLine,
        amountCents: optsRec.cents,
        owner: 'joint',
        jurisdiction: optsRec.jurisdiction,
        taxableFed: false,
        taxableCa: false,
        taxableNy: false,
        taxableFica: false,
        amountScope: 'informational',
        confidenceStatus: 'needs_confirmation',
        explanation: optsRec.explanation,
      });
      matched.set(optsRec.sumKey, {
        priority: optsRec.priority,
        cents: optsRec.cents,
        item: applyLabelMapping('Tax Return', optsRec.label, item, labelMappings),
      });
    };

    for (const page of norm) {
      const cls = classifyReturnPage(page.text);
      if (cls.is1040 || cls.is1040X || cls.isCa540 || cls.isNyIt203) {
        mainPagesTextParts.push(page.text);
      }

      const lines = page.text.split(/\r?\n/);

      if (cls.is1040X) {
        formsFound.push('1040-X');
        for (const line of lines) {
          const mAgi = /(?:\b1\b\s+)?Adjusted\s+gross\s+income/i.exec(line);
          if (mAgi) {
            const amts = extractReturnAmountsFromTail(line.slice(mAgi.index + mAgi[0].length), [
              '1',
            ]);
            if (amts.length > 0) {
              recordMatch({
                sumKey: 'fed_agi_cents',
                priority: 3,
                pageNumber: page.pageNumber,
                category: 'prior_year_fed_agi',
                label: 'Form 1040-X Adjusted Gross Income (Corrected)',
                rawLine: line.trim(),
                cents: amts[amts.length - 1]!,
                jurisdiction: 'fed',
                explanation:
                  'Corrected prior-year Federal AGI from Form 1040-X Column C (supersedes original Form 1040).',
              });
            }
          }
          const mTax = /(?:\b11\b\s+)?Total\s+tax\b/i.exec(line);
          if (mTax) {
            const amts = extractReturnAmountsFromTail(line.slice(mTax.index + mTax[0].length), [
              '11',
            ]);
            if (amts.length > 0) {
              recordMatch({
                sumKey: 'fed_total_tax_cents',
                priority: 3,
                pageNumber: page.pageNumber,
                category: 'prior_year_fed_total_tax',
                label: 'Form 1040-X Total Tax (Corrected)',
                rawLine: line.trim(),
                cents: amts[amts.length - 1]!,
                jurisdiction: 'fed',
                explanation:
                  'Corrected prior-year Federal total tax from Form 1040-X Line 11 Column C.',
              });
            }
          }
        }
      }

      if (cls.is1040) {
        formsFound.push('1040');
        for (const line of lines) {
          const mAgi = /(?:\b11[ab]?\b\s+)?[^\n]*?Adjusted\s+gross\s+income/i.exec(line);
          if (mAgi && !/california\s+adjusted\s+gross\s+income/i.test(line)) {
            const amts = extractReturnAmountsFromTail(line.slice(mAgi.index + mAgi[0].length), [
              '11a',
              '11b',
              '11',
            ]);
            if (amts.length > 0) {
              recordMatch({
                sumKey: 'fed_agi_cents',
                priority: 2,
                pageNumber: page.pageNumber,
                category: 'prior_year_fed_agi',
                label: 'Form 1040 Adjusted Gross Income',
                rawLine: line.trim(),
                cents: amts[amts.length - 1]!,
                jurisdiction: 'fed',
                explanation:
                  'Prior-year Federal AGI used to determine 100% vs 110% Safe Harbor threshold ($150k MFJ).',
              });
            }
          }
          const mTax = /(?:\b24\b\s+)?[^\n]*?Total\s+tax\b/i.exec(line);
          if (mTax && !/\b(?:withheld|payments|other\s+taxes)\b/i.test(line)) {
            const amts = extractReturnAmountsFromTail(line.slice(mTax.index + mTax[0].length), [
              '24',
            ]);
            if (amts.length > 0) {
              recordMatch({
                sumKey: 'fed_total_tax_cents',
                priority: 2,
                pageNumber: page.pageNumber,
                category: 'prior_year_fed_total_tax',
                label: 'Form 1040 Total Tax',
                rawLine: line.trim(),
                cents: amts[amts.length - 1]!,
                jurisdiction: 'fed',
                explanation:
                  'Prior-year Federal total tax (Form 1040 Line 24) used for Safe Harbor baseline.',
              });
            }
          }
        }
      }

      if (cls.isCa540) {
        formsFound.push('CA 540');
        for (const line of lines) {
          const mAgi = /(?:\b17\b\s+)?(?:CA\s+AGI|California\s+adjusted\s+gross\s+income)/i.exec(
            line,
          );
          if (mAgi) {
            const amts = extractReturnAmountsFromTail(line.slice(mAgi.index + mAgi[0].length), [
              '17',
            ]);
            if (amts.length > 0) {
              recordMatch({
                sumKey: 'ca_agi_cents',
                priority: 2,
                pageNumber: page.pageNumber,
                category: 'prior_year_ca_agi',
                label: 'CA Form 540 California AGI',
                rawLine: line.trim(),
                cents: amts[amts.length - 1]!,
                jurisdiction: 'ca',
                explanation: 'Prior-year California AGI from Form 540.',
              });
            }
          }
          const mTax = /(?:\b64\b\s+)?[^\n]*?Total\s+tax\b/i.exec(line);
          if (mTax && !/\b(?:withheld|payments|credits)\b/i.test(line)) {
            const amts = extractReturnAmountsFromTail(line.slice(mTax.index + mTax[0].length), [
              '64',
            ]);
            if (amts.length > 0) {
              recordMatch({
                sumKey: 'ca_total_tax_cents',
                priority: 2,
                pageNumber: page.pageNumber,
                category: 'prior_year_ca_total_tax',
                label: 'CA Form 540 Total Tax',
                rawLine: line.trim(),
                cents: amts[amts.length - 1]!,
                jurisdiction: 'ca',
                explanation:
                  'Prior-year California total tax (Form 540 Line 64) used for FTB Safe Harbor baseline.',
              });
            }
          }
        }
      }

      if (cls.isNyIt203) {
        formsFound.push('NY IT-203');
        for (const line of lines) {
          const mAgi = /(?:\b19\b\s+)?Federal\s+(?:AGI|adjusted\s+gross\s+income)/i.exec(line);
          if (mAgi) {
            const amts = extractReturnAmountsFromTail(line.slice(mAgi.index + mAgi[0].length), [
              '19',
            ]);
            if (amts.length > 0) {
              // Line 19 prints two columns (Federal first, NY second): always extract column 1
              recordMatch({
                sumKey: 'ny_agi_cents',
                priority: 2,
                pageNumber: page.pageNumber,
                category: 'prior_year_ny_fed_agi',
                label: 'NY IT-203 Federal AGI',
                rawLine: line.trim(),
                cents: amts[0]!,
                jurisdiction: 'ny',
                explanation: 'Federal AGI reported on NY Form IT-203 Line 19 (Federal column).',
              });
            }
          }

          if (NY_EXCLUDED_TAX_LINE_RE.test(line)) {
            continue;
          }

          // Primary NY tax: Line 50 ("Total New York State taxes" / "50 NY tax")
          const mLine50 = /(?:\b50\b\s+)?(?:Total\s+New\s+York\s+State\s+taxes|NY\s+tax\b)/i.exec(
            line,
          );
          if (mLine50) {
            const amts = extractReturnAmountsFromTail(
              line.slice(mLine50.index + mLine50[0].length),
              ['50'],
            );
            if (amts.length > 0) {
              recordMatch({
                sumKey: 'ny_total_tax_cents',
                priority: 2,
                pageNumber: page.pageNumber,
                category: 'prior_year_ny_total_tax',
                label: 'NY IT-203 Total NY Tax',
                rawLine: line.trim(),
                cents: amts[amts.length - 1]!,
                jurisdiction: 'ny',
                explanation:
                  'Prior-year New York State tax (Form IT-203 Line 50) used for NY Safe Harbor baseline.',
              });
              continue;
            }
          }

          // Fallback NY tax: Line 46 ("Allocated New York State tax") or Line 48
          const mLine46 =
            /(?:\b(?:46|48)\b\s+)?(?:Allocated\s+New\s+York\s+State\s+tax|Total\s+New\s+York\s+State\s+tax\b)/i.exec(
              line,
            );
          if (mLine46) {
            const amts = extractReturnAmountsFromTail(
              line.slice(mLine46.index + mLine46[0].length),
              ['46', '48'],
            );
            if (amts.length > 0) {
              recordMatch({
                sumKey: 'ny_total_tax_cents',
                priority: 1,
                pageNumber: page.pageNumber,
                category: 'prior_year_ny_total_tax',
                label: 'NY IT-203 Total NY Tax',
                rawLine: line.trim(),
                cents: amts[amts.length - 1]!,
                jurisdiction: 'ny',
                explanation:
                  'Prior-year New York State tax (Form IT-203 Line 46/48 fallback) used for NY Safe Harbor baseline.',
              });
            }
          }
        }
      }
    }

    const filingStatus = detectFilingStatus(mainPagesTextParts.join('\n') || fullText);
    const summary: Record<string, unknown> = {
      filing_status: filingStatus,
      fed_agi_cents: matched.get('fed_agi_cents')?.cents ?? 0,
      fed_total_tax_cents: matched.get('fed_total_tax_cents')?.cents ?? 0,
      ca_agi_cents: matched.get('ca_agi_cents')?.cents ?? 0,
      ca_total_tax_cents: matched.get('ca_total_tax_cents')?.cents ?? 0,
      ny_agi_cents: matched.get('ny_agi_cents')?.cents ?? 0,
      ny_total_tax_cents: matched.get('ny_total_tax_cents')?.cents ?? 0,
    };

    const orderedKeys = [
      'fed_agi_cents',
      'fed_total_tax_cents',
      'ca_agi_cents',
      'ca_total_tax_cents',
      'ny_agi_cents',
      'ny_total_tax_cents',
    ];
    const items: ParsedLineItem[] = [];
    for (const k of orderedKeys) {
      const entry = matched.get(k);
      if (entry) items.push(entry.item);
    }

    const uniqueForms = Array.from(new Set(formsFound));
    const warnings: DomainWarning[] = [];

    const checkSanity = (formLabel: string, agiKey: string, taxKey: string) => {
      const agi = Number(summary[agiKey] ?? 0);
      const tax = Number(summary[taxKey] ?? 0);
      if (agi === 0 || tax === 0) {
        warnings.push({
          code: 'prior_year_missing_field',
          severity: 'warning',
          title: `${formLabel} missing AGI or Total Tax`,
          message: `Detected ${formLabel} yielded ${agi === 0 ? 'AGI = $0.00' : ''}${agi === 0 && tax === 0 ? ' and ' : ''}${tax === 0 ? 'Total Tax = $0.00' : ''}; verify and confirm before using for Safe Harbor.`,
          details: { form: formLabel, agi_cents: agi, total_tax_cents: tax },
        });
      }
      if (agi > 0 && tax > agi) {
        warnings.push({
          code: 'prior_year_tax_exceeds_agi',
          severity: 'warning',
          title: `${formLabel} Total Tax exceeds AGI`,
          message: `Extracted ${formLabel} total tax (${tax} cents) exceeds AGI (${agi} cents); check for line-number misread before confirming.`,
          details: { form: formLabel, agi_cents: agi, total_tax_cents: tax },
        });
      }
    };

    if (uniqueForms.includes('1040') || uniqueForms.includes('1040-X')) {
      checkSanity(
        uniqueForms.includes('1040-X') ? 'Form 1040-X' : 'Form 1040',
        'fed_agi_cents',
        'fed_total_tax_cents',
      );
    }
    if (uniqueForms.includes('CA 540')) {
      checkSanity('CA Form 540', 'ca_agi_cents', 'ca_total_tax_cents');
    }
    if (uniqueForms.includes('NY IT-203')) {
      checkSanity('NY Form IT-203', 'ny_agi_cents', 'ny_total_tax_cents');
    }

    const formsLabel = uniqueForms.length > 0 ? uniqueForms.join(' + ') : 'Prior-Year Return';
    const yrStr = taxYear ? String(taxYear) : 'Prior';
    const detectedStates: string[] = [];
    const stateReturns: Record<string, { agi_cents: number; total_tax_cents: number }> = {};
    if (uniqueForms.includes('CA 540')) {
      detectedStates.push('CA');
      stateReturns['CA'] = {
        agi_cents: Number(summary['ca_agi_cents'] ?? 0),
        total_tax_cents: Number(summary['ca_total_tax_cents'] ?? 0),
      };
    }
    if (uniqueForms.includes('NY IT-203')) {
      detectedStates.push('NY');
      stateReturns['NY'] = {
        agi_cents: Number(summary['ny_agi_cents'] ?? 0),
        total_tax_cents: Number(summary['ny_total_tax_cents'] ?? 0),
      };
    }
    summary['state_returns_json'] = stateReturns;

    return createParsedDocumentResult({
      parserName: this.name,
      parserVersion: this.version,
      docCategory: 'tax_return',
      docOwner: 'joint',
      taxYear,
      institution: 'Tax Return',
      taxWrapper: 'taxable',
      confidence: 0.92,
      parseStatus: 'needs_confirmation',
      lineItems: items,
      detectedStates,
      warnings,
      metadata: {
        prior_year_summary: summary,
        forms_detected: uniqueForms,
      },
      suggestedFolderCategory: 'Tax Returns',
      suggestedFilename: `Tax Return - ${yrStr} (${formsLabel}).pdf`,
    });
  }
}
