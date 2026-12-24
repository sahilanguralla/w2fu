import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ParserRegistry } from '../src/parsers/registry.js';

describe('ParserRegistryTests', () => {
  it('scanned and encrypted pdfs return explicit non-zero statuses', () => {
    const registry = new ParserRegistry();
    const scan = registry.parseDocument(
      [{ page_number: 1, raw_text: '', tables_json: [] }],
      'scan.pdf',
      { extractionStatus: 'scanned_no_text' },
    );
    assert.equal(scan.parseStatus, 'unreadable_scan');
    assert.equal(scan.suggestedFolderCategory, 'Needs Review');

    const enc = registry.parseDocument([], 'locked.pdf', { extractionStatus: 'encrypted_pdf' });
    assert.equal(enc.parseStatus, 'error');
  });

  it('unrecognized pdf returns unmatched', () => {
    const registry = new ParserRegistry();
    const res = registry.parseDocument(
      [{ page_number: 1, raw_text: 'Random utility bill $45.00', tables_json: [] }],
      'utility.pdf',
      { extractionStatus: 'extracted' },
    );
    assert.equal(res.parseStatus, 'unmatched');
    assert.equal(res.suggestedFolderCategory, 'Needs Review');
  });

  it('blocks wash-sale-adjusted Shareworks statements through ParserRegistry without falling through to unmatched', () => {
    const registry = new ParserRegistry();
    const rsuBlocked = registry.parseDocument(
      [
        {
          page_number: 1,
          raw_text:
            'Morgan Stanley\nwww.shareworks.com\nPlan Number: PLAN01\nWash Sale Adjusted Statement\nFor the Period July 1 — September 30, 2026\nSTOCK OPTION AND AWARD ACTIVITY',
          tables_json: [],
        },
      ],
      'shareworks_q3_wash_sale_adjusted.pdf',
      { extractionStatus: 'extracted' },
    );
    assert.equal(rsuBlocked.parserName, 'shareworks_quarterly');
    assert.equal(rsuBlocked.parseStatus, 'error');
    assert.equal(rsuBlocked.lineItems.length, 0);
    assert.equal(rsuBlocked.rsuReleases.length, 0);
    assert.equal(rsuBlocked.suggestedFolderCategory, 'Needs Review');
    assert.equal(rsuBlocked.metadata.blocked_wash_sale_adjusted, true);

    const suppBlocked = registry.parseDocument(
      [
        {
          page_number: 1,
          raw_text:
            'Morgan Stanley\nwww.shareworks.com\n2025 Stock Plan Transactions Supplement\nAccount Number: ****2002',
          tables_json: [],
        },
      ],
      'supplement.pdf',
      { extractionStatus: 'extracted' },
    );
    assert.equal(suppBlocked.parserName, 'shareworks_1099b');
    assert.equal(suppBlocked.parseStatus, 'error');
    assert.equal(suppBlocked.lineItems.length, 0);
    assert.equal(suppBlocked.suggestedFolderCategory, 'Needs Review');
    assert.equal(suppBlocked.metadata.blocked_wash_sale_adjusted, true);
  });
});
