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
});
