import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  MAX_PDF_BYTES,
  PdfValidationError,
  SafePdfCache,
  inspectPdfBytes,
  validatePdfBytes,
} from '../src/pdf-inspector.js';
import {
  makeBlankPdfBytes,
  makeEncryptedPdfBytes,
  makeMultipageTablePdfBytes,
  makeTextPdfBytes,
} from './helpers/pdf-fixtures.js';

describe('PDF Inspector Tests', () => {
  it('rejects spoofed, wrong-extension, empty, and oversized PDFs', () => {
    assert.throws(
      () => validatePdfBytes(Buffer.from('<html>not a pdf</html>'), 'fake.pdf'),
      (err: unknown) => err instanceof PdfValidationError && /magic/.test(err.message),
    );
    assert.throws(
      () => validatePdfBytes(Buffer.from('%PDF-1.4\n...'), 'statement.exe'),
      (err: unknown) => err instanceof PdfValidationError && /extension/.test(err.message),
    );
    assert.throws(
      () => validatePdfBytes(Buffer.from('%PDF-1.4\n...'), '.pdf'),
      (err: unknown) => err instanceof PdfValidationError && /extension/.test(err.message),
    );
    assert.throws(
      () => validatePdfBytes(Buffer.alloc(0), 'empty.pdf'),
      (err: unknown) => err instanceof PdfValidationError && /empty/.test(err.message),
    );
    const huge = Buffer.alloc(MAX_PDF_BYTES + 6, 0x30);
    huge.write('%PDF-', 0, 'latin1');
    assert.throws(
      () => validatePdfBytes(huge, 'huge.pdf'),
      (err: unknown) => err instanceof PdfValidationError && /size/.test(err.message),
    );
  });

  it('validates valid PDF and uppercase .PDF extension', () => {
    const pdfBytes = makeBlankPdfBytes();
    const digest = validatePdfBytes(pdfBytes, 'Statement_2026.PDF');
    assert.match(digest, /^[0-9a-f]{64}$/);
  });

  it('rejects path traversal and symlinks in SafePdfCache', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'w2fu-cache-test-'));
    try {
      const cache = new SafePdfCache(path.join(tmp, 'cache'));
      for (const badName of [
        '../outside.pdf',
        'sub/file.pdf',
        '/etc/passwd',
        'not-a-uuid.pdf',
        `${'0'.repeat(32)}.txt`,
        `${'A'.repeat(32)}.pdf`,
        '12345678-1234-1234-1234-1234567890ab.pdf',
        '',
      ]) {
        assert.throws(() => cache.resolvePath(badName), Error, `Should reject ${badName}`);
      }

      const outside = path.join(tmp, 'outside.pdf');
      writeFileSync(outside, Buffer.from('%PDF-1.4\n'));
      mkdirSync(path.join(tmp, 'cache'), { mode: 0o700, recursive: true });
      const symlinkName = `${'a'.repeat(32)}.pdf`;
      symlinkSync(outside, path.join(tmp, 'cache', symlinkName));
      assert.throws(() => cache.resolvePath(symlinkName), Error);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stores and reads cached PDFs with restrictive permissions', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'w2fu-cache-perm-'));
    try {
      const cacheDir = path.join(tmp, 'nested', 'pdf_cache');
      const cache = new SafePdfCache(cacheDir);
      const payload = makeTextPdfBytes('Tax Doc Payload');

      const cacheFilename = await cache.store(payload);
      assert.match(cacheFilename, /^[0-9a-f]{32}\.pdf$/);

      const dirMode = statSync(cacheDir).mode & 0o777;
      assert.equal(dirMode, 0o700);

      const resolved = cache.resolvePath(cacheFilename);
      const fileMode = statSync(resolved).mode & 0o777;
      assert.equal(fileMode, 0o600);
      assert.equal(fileMode & 0o111, 0);

      assert.deepEqual(await cache.read(cacheFilename), payload);
      await assert.rejects(() => cache.read(`${'b'.repeat(32)}.pdf`), { code: 'ENOENT' });

      // Remove deletes cached file, ignores ENOENT, and rejects invalid names
      await cache.remove(cacheFilename);
      await assert.rejects(() => cache.read(cacheFilename), { code: 'ENOENT' });
      await cache.remove(cacheFilename); // idempotent on missing file
      await assert.rejects(() => cache.remove('../outside.pdf'), Error);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('flags scanned blank PDFs and encrypted PDFs', async () => {
    const res = await inspectPdfBytes(makeBlankPdfBytes(), 'scan.pdf');
    assert.equal(res.extractionStatus, 'scanned_no_text');
    assert.equal(res.pageCount, 1);
    assert.equal(res.textCharCount, 0);
    assert.equal(res.pages.length, 1);
    assert.equal(res.pages[0]!.page_number, 1);
    assert.equal(res.errorMessage, null);

    const resEnc = await inspectPdfBytes(makeEncryptedPdfBytes(), 'locked.pdf');
    assert.equal(resEnc.extractionStatus, 'encrypted_pdf');
    assert.equal(resEnc.pageCount, 0);
    assert.equal(resEnc.textCharCount, 0);
    assert.deepEqual(resEnc.pages, []);
  });

  it('extracts text from digital PDFs', async () => {
    const res = await inspectPdfBytes(
      makeTextPdfBytes('Employer 401k Match 500.00'),
      'payslip.pdf',
    );
    assert.equal(res.extractionStatus, 'extracted');
    assert.equal(res.pageCount, 1);
    assert.ok(res.textCharCount > 0);
    assert.ok(res.pages[0]!.raw_text.includes('401k Match'));
    assert.equal(res.pages[0]!.page_number, 1);
    assert.ok(Array.isArray(res.pages[0]!.tables_json));
    assert.equal(res.errorMessage, null);
  });

  it('extracts tables and multipage PDFs', async () => {
    const res = await inspectPdfBytes(makeMultipageTablePdfBytes(), 'w2_multi.pdf');
    assert.equal(res.extractionStatus, 'extracted');
    assert.equal(res.pageCount, 2);
    assert.deepEqual(
      res.pages.map((p) => p.page_number),
      [1, 2],
    );
    assert.deepEqual(res.pages[0]!.tables_json, [
      [
        ['Item', 'Amount'],
        ['Wages', '1000.00'],
      ],
    ]);
    assert.ok(res.pages[1]!.raw_text.includes('Summary Page Two'));
  });

  it('handles corrupt PDFs cleanly with error status', async () => {
    const corrupt = Buffer.from('%PDF-1.4\nthis is not a valid pdf xref or object stream');
    const res = await inspectPdfBytes(corrupt, 'broken.pdf');
    assert.equal(res.extractionStatus, 'error');
    assert.equal(res.pageCount, 0);
    assert.equal(res.textCharCount, 0);
    assert.deepEqual(res.pages, []);
    assert.ok(res.errorMessage !== null && res.errorMessage.length > 0);
  });

  it('strips NUL bytes from extracted text, tables, and errors', async () => {
    const pdfBytes = makeBlankPdfBytes();

    const res = await inspectPdfBytes(pdfBytes, 'nul.pdf', {
      extractPages: async () => [
        {
          rawText: 'Wages\x00 1000\x00.00',
          tables: [
            [
              ['Box\x001', 'Amount\x00'],
              ['W\x002', null],
            ],
          ],
        },
      ],
    });
    assert.equal(res.extractionStatus, 'extracted');
    assert.equal(res.pages[0]!.raw_text, 'Wages 1000.00');
    assert.ok(!res.pages[0]!.raw_text.includes('\x00'));
    assert.deepEqual(res.pages[0]!.tables_json, [
      [
        ['Box1', 'Amount'],
        ['W2', null],
      ],
    ]);

    const resEmpty = await inspectPdfBytes(pdfBytes, 'nul_only.pdf', {
      extractPages: async () => [{ rawText: '\x00  \n\x00', tables: [] }],
    });
    assert.equal(resEmpty.extractionStatus, 'scanned_no_text');
    assert.equal(resEmpty.textCharCount, 0);
    assert.ok(!resEmpty.pages[0]!.raw_text.includes('\x00'));

    const resErr = await inspectPdfBytes(pdfBytes, 'nul_err.pdf', {
      extractPages: async () => {
        throw new Error('bad\x00stream');
      },
    });
    assert.equal(resErr.extractionStatus, 'error');
    assert.equal(resErr.errorMessage, 'Error: badstream');
  });
});
