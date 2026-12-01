import type { DocumentPageRecord, LabelMappingRecord, OwnerRole } from '../../shared/types.js';
import { inferOwnerFromText } from '../account-registry.js';
import {
  type BaseParser,
  type ParsedDocumentResult,
  type ParsedLineItem,
  applyLabelMapping,
  createParsedDocumentResult,
  createParsedLineItem,
  normalizeCidText,
  parseDollarsToCents,
} from './base.js';

const MONEY_RE = '(\\(?[+-]?\\$?[\\d,]+\\.\\d{2}-?\\)?)';
const YEAR_RE = /\b(20\d{2})\b/;

function normalizedPages(pages: DocumentPageRecord[]): Array<[number, string]> {
  return pages.map((p, idx) => [
    Number(p.page_number || idx + 1),
    normalizeCidText(String(p.raw_text ?? '')),
  ]);
}

/** Deterministic Tier 1 parser for IRS Form W-2 Wage and Tax Statements. */
export class W2Parser implements BaseParser {
  readonly name = 'form_w2';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const norm = normalizedPages(pages);
    const lower = norm
      .map(([, txt]) => txt)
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
    const fullText = norm.map(([, txt]) => txt).join('\n');
    const lower = fullText.toLowerCase();

    const owner: OwnerRole = inferOwnerFromText(fullText) ?? 'user';
    const institution = this.inferEmployer(fullText, lower);
    const ym = /(?:Wage\s+and\s+Tax\s+Statement|Form\s+W-2)\s*(20\d{2})/i.exec(fullText);
    const yAny = ym ? null : YEAR_RE.exec(fullText);
    const taxYear = ym?.[1] ? Number(ym[1]) : yAny?.[1] ? Number(yAny[1]) : null;

    const p1 = norm[0]?.[0] ?? 1;
    const items: ParsedLineItem[] = [];

    const boxSpecs: Array<
      [string, string, string, boolean, boolean, boolean, boolean, string, string]
    > = [
      [
        `(?:^|\\s{2,}|\\n)\\s*1\\s+Wages,\\s*tips,\\s*other\\s+comp[^\\n$]*?${MONEY_RE}`,
        'w2_box1_wages',
        'W-2 Box 1 Federal Taxable Wages',
        true,
        false,
        false,
        false,
        'fed',
        'Federal taxable wages reported in Form W-2 Box 1 (supersedes payslip YTD).',
      ],
      [
        `(?:^|\\s{2,}|\\n)\\s*2\\s+Federal\\s+income\\s+tax\\s+withheld[^\\n$]*?${MONEY_RE}`,
        'withholding_fed',
        'W-2 Box 2 Federal Tax Withheld',
        false,
        false,
        false,
        false,
        'fed',
        'Total Federal income tax withheld reported in Form W-2 Box 2.',
      ],
      [
        `(?:^|\\s{2,}|\\n)\\s*3\\s+Social\\s+security\\s+wages[^\\n$]*?${MONEY_RE}`,
        'w2_box3_ss_wages',
        'W-2 Box 3 Social Security Wages',
        false,
        false,
        false,
        true,
        'fed',
        'OASDI Social Security taxable wages (capped at annual wage base).',
      ],
      [
        `(?:^|\\s{2,}|\\n)\\s*4\\s+Social\\s+security\\s+tax\\s+withheld[^\\n$]*?${MONEY_RE}`,
        'withholding_oasdi',
        'W-2 Box 4 Social Security Tax Withheld',
        false,
        false,
        false,
        false,
        'fed',
        'OASDI Social Security tax withheld (6.2% up to wage base).',
      ],
      [
        `(?:^|\\s{2,}|\\n)\\s*5\\s+Medicare\\s+wages\\s+and\\s+tips[^\\n$]*?${MONEY_RE}`,
        'w2_box5_medicare_wages',
        'W-2 Box 5 Medicare Wages',
        false,
        false,
        false,
        true,
        'fed',
        'Medicare taxable wages (no cap; includes 401(k) deferrals and RSU income).',
      ],
      [
        `(?:^|\\s{2,}|\\n)\\s*6\\s+Medicare\\s+tax\\s+withheld[^\\n$]*?${MONEY_RE}`,
        'withholding_medicare',
        'W-2 Box 6 Medicare Tax Withheld',
        false,
        false,
        false,
        false,
        'fed',
        'Total Medicare tax withheld (1.45% base + 0.9% Additional Medicare over $200k).',
      ],
    ];

    for (const [pat, cat, lbl, tfed, tca, tny, tfica, juris, expl] of boxSpecs) {
      const m = new RegExp(pat, 'im').exec(fullText);
      if (!m || m[1] === undefined) continue;
      const item = createParsedLineItem({
        pageNumber: p1,
        category: cat,
        label: lbl,
        rawLine: m[0].trim(),
        amountCents: parseDollarsToCents(m[1]),
        owner,
        jurisdiction: juris,
        taxableFed: tfed,
        taxableCa: tca,
        taxableNy: tny,
        taxableFica: tfica,
        amountScope: 'annual',
        explanation: expl,
      });
      items.push(applyLabelMapping(institution, lbl, item, labelMappings));
    }

    const box12Specs: Record<string, [string, string, boolean, string]> = {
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
    };

    const box12Re = new RegExp(
      `(?:^|\\s{2,}|\\n)\\s*12[a-d]?\\s+(?:Code\\s+)?(D|W|DD)\\s+${MONEY_RE}`,
      'gim',
    );
    for (const m of fullText.matchAll(box12Re)) {
      const code = (m[1] ?? '').toUpperCase();
      const spec = box12Specs[code];
      if (!spec || m[2] === undefined) continue;
      const [cat, lbl, tca, expl] = spec;
      const item = createParsedLineItem({
        pageNumber: p1,
        category: cat,
        label: lbl,
        rawLine: m[0].trim(),
        amountCents: parseDollarsToCents(m[2]),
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

    const detectedStates: string[] = [];
    const stateRe = new RegExp(
      `15\\s+State\\s+([A-Z]{2})\\b[^\\n$]*?16\\s+State\\s+wages[^\\n$]*?${MONEY_RE}(?:[^\\n$]*?17\\s+State\\s+income\\s+tax[^\\n$]*?${MONEY_RE})?`,
      'gi',
    );
    for (const m of fullText.matchAll(stateRe)) {
      const st = (m[1] ?? '').toUpperCase();
      if (!st || m[2] === undefined) continue;
      if (!detectedStates.includes(st)) {
        detectedStates.push(st);
      }
      const wagesCents = parseDollarsToCents(m[2]);
      const taxCents = m[3] ? parseDollarsToCents(m[3]) : 0;
      const stLower = st.toLowerCase();
      const wageCat =
        st === 'CA' || st === 'NY' ? `w2_box16_${stLower}_wages` : 'w2_box16_state_wages';
      const whCat = st === 'CA' || st === 'NY' ? `withholding_${stLower}` : 'withholding_state';

      const wageItem = createParsedLineItem({
        pageNumber: p1,
        category: wageCat,
        label: `W-2 Box 16 ${st} State Wages`,
        rawLine: m[0].trim(),
        amountCents: wagesCents,
        owner,
        jurisdiction: stLower,
        stateCode: st,
        taxableFed: false,
        taxableCa: st === 'CA',
        taxableNy: st === 'NY',
        taxableFica: false,
        amountScope: 'annual',
        explanation: `${st} state taxable wages reported on Form W-2 Box 16.`,
      });
      items.push(applyLabelMapping(institution, wageItem.label, wageItem, labelMappings));

      if (m[3] !== undefined || taxCents > 0) {
        const whItem = createParsedLineItem({
          pageNumber: p1,
          category: whCat,
          label: `W-2 Box 17 ${st} State Tax Withheld`,
          rawLine: m[0].trim(),
          amountCents: taxCents,
          owner,
          jurisdiction: stLower,
          stateCode: st,
          taxableFed: false,
          taxableCa: false,
          taxableNy: false,
          taxableFica: false,
          amountScope: 'annual',
          explanation: `${st} state income tax withheld reported on Form W-2 Box 17.`,
        });
        items.push(applyLabelMapping(institution, whItem.label, whItem, labelMappings));
      }
    }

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
      suggestedFolderCategory: 'W-2',
      suggestedFilename: `W-2 - ${institution}${yrSuffix}.pdf`,
    });
  }

  private inferEmployer(fullText: string, lowered: string): string {
    const m = /Employer(?:['’]s)?\s*(?:name)?[:\s]+([^\n]+)/i.exec(fullText);
    if (m?.[1]) {
      const candidate = m[1].trim().slice(0, 80);
      if (candidate && !candidate.toLowerCase().startsWith('address')) {
        return candidate;
      }
    }
    if (lowered.includes('state of california') || lowered.includes('cal employee connect')) {
      return 'State of California';
    }
    return 'Employer';
  }
}

/** Deterministic Tier 1 parser for prior-year Form 1040, CA Form 540, and NY IT-203 returns. */
export class PriorYearReturnParser implements BaseParser {
  readonly name = 'prior_year_return';
  readonly version = '1.0';

  canParse(pages: DocumentPageRecord[], _filename: string): number {
    const norm = normalizedPages(pages);
    const lower = norm
      .map(([, txt]) => txt)
      .join('\n')
      .toLowerCase();
    const has1040 =
      lower.includes('form 1040') || lower.includes('u.s. individual income tax return');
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
    const fullText = norm.map(([, txt]) => txt).join('\n');
    const lower = fullText.toLowerCase();

    const ym = /(?:Form\s+(?:1040|540|IT-203)|Tax\s+Return)[^\n]*?(20\d{2})/i.exec(fullText);
    const yAny = ym ? null : YEAR_RE.exec(fullText);
    const taxYear = ym?.[1] ? Number(ym[1]) : yAny?.[1] ? Number(yAny[1]) : null;
    const filingStatus = lower.includes('married filing jointly') ? 'mfj' : 'mfj';

    const items: ParsedLineItem[] = [];
    const summary: Record<string, unknown> = {
      filing_status: filingStatus,
      fed_agi_cents: 0,
      fed_total_tax_cents: 0,
      ca_agi_cents: 0,
      ca_total_tax_cents: 0,
      ny_agi_cents: 0,
      ny_total_tax_cents: 0,
    };
    const formsFound: string[] = [];

    for (const [pnum, txt] of norm) {
      const tLow = txt.toLowerCase();
      if (tLow.includes('form 1040') || tLow.includes('u.s. individual income tax return')) {
        formsFound.push('1040');
        items.push(
          ...this.extractReturnFields(txt, {
            pageNumber: pnum,
            specs: [
              [
                `(?:\\b11\\b\\s+)?Adjusted\\s+gross\\s+income[^\\n$]*?${MONEY_RE}`,
                'prior_year_fed_agi',
                'Form 1040 Adjusted Gross Income',
                'fed_agi_cents',
                'Prior-year Federal AGI used to determine 100% vs 110% Safe Harbor threshold ($150k MFJ).',
              ],
              [
                `(?:\\b24\\b\\s+)?Total\\s+tax[^\\n$]*?${MONEY_RE}`,
                'prior_year_fed_total_tax',
                'Form 1040 Total Tax',
                'fed_total_tax_cents',
                'Prior-year Federal total tax (Form 1040 Line 24) used for Safe Harbor baseline.',
              ],
            ],
            summary,
            jurisdiction: 'fed',
            labelMappings,
          }),
        );
      }

      if (tLow.includes('form 540') || tLow.includes('california resident income tax return')) {
        formsFound.push('CA 540');
        items.push(
          ...this.extractReturnFields(txt, {
            pageNumber: pnum,
            specs: [
              [
                `(?:\\b17\\b\\s+)?(?:CA\\s+AGI|California\\s+adjusted\\s+gross\\s+income)[^\\n$]*?${MONEY_RE}`,
                'prior_year_ca_agi',
                'CA Form 540 California AGI',
                'ca_agi_cents',
                'Prior-year California AGI from Form 540.',
              ],
              [
                `(?:\\b64\\b\\s+)?Total\\s+tax[^\\n$]*?${MONEY_RE}`,
                'prior_year_ca_total_tax',
                'CA Form 540 Total Tax',
                'ca_total_tax_cents',
                'Prior-year California total tax (Form 540) used for FTB Safe Harbor baseline.',
              ],
            ],
            summary,
            jurisdiction: 'ca',
            labelMappings,
          }),
        );
      }

      if (
        tLow.includes('it-203') ||
        tLow.includes('nonresident and part-year resident income tax return')
      ) {
        formsFound.push('NY IT-203');
        items.push(
          ...this.extractReturnFields(txt, {
            pageNumber: pnum,
            specs: [
              [
                `(?:\\b19\\b\\s+)?Federal\\s+(?:AGI|adjusted\\s+gross\\s+income)[^\\n$]*?${MONEY_RE}`,
                'prior_year_ny_fed_agi',
                'NY IT-203 Federal AGI',
                'ny_agi_cents',
                'Federal AGI reported on NY Form IT-203.',
              ],
              [
                `(?:\\b50\\b\\s+)?(?:NY\\s+tax|Total\\s+New\\s+York\\s+State\\s+tax|Allocated\\s+New\\s+York\\s+State\\s+tax)[^\\n$]*?${MONEY_RE}`,
                'prior_year_ny_total_tax',
                'NY IT-203 Total NY Tax',
                'ny_total_tax_cents',
                'Prior-year New York State tax (Form IT-203) used for NY Safe Harbor baseline.',
              ],
            ],
            summary,
            jurisdiction: 'ny',
            labelMappings,
          }),
        );
      }
    }

    const uniqueForms = Array.from(new Set(formsFound));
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
      metadata: {
        prior_year_summary: summary,
        forms_detected: uniqueForms,
      },
      suggestedFolderCategory: 'Tax Returns',
      suggestedFilename: `Tax Return - ${yrStr} (${formsLabel}).pdf`,
    });
  }

  private extractReturnFields(
    text: string,
    opts: {
      pageNumber: number;
      specs: Array<[string, string, string, string, string]>;
      summary: Record<string, unknown>;
      jurisdiction: string;
      labelMappings?: LabelMappingRecord[] | null;
    },
  ): ParsedLineItem[] {
    const out: ParsedLineItem[] = [];
    for (const [pat, cat, lbl, sumKey, expl] of opts.specs) {
      const m = new RegExp(pat, 'im').exec(text);
      if (!m || m[1] === undefined) continue;
      const cents = parseDollarsToCents(m[1]);
      opts.summary[sumKey] = cents;
      const item = createParsedLineItem({
        pageNumber: opts.pageNumber,
        category: cat,
        label: lbl,
        rawLine: m[0].trim(),
        amountCents: cents,
        owner: 'joint',
        jurisdiction: opts.jurisdiction,
        taxableFed: false,
        taxableCa: false,
        taxableNy: false,
        taxableFica: false,
        amountScope: 'informational',
        confidenceStatus: 'needs_confirmation',
        explanation: expl,
      });
      out.push(applyLabelMapping('Tax Return', lbl, item, opts.labelMappings));
    }
    return out;
  }
}
