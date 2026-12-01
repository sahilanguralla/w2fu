// Pure-TypeScript PDF 1.4 byte-buffer builders replacing pypdf.PdfWriter in tests.

function escapePdfLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildPdfDocument(
  pageDescriptors: Array<{ contentStream?: string; encrypted?: boolean }>,
): Buffer {
  const objects: string[] = [];
  const pageObjectIds: number[] = [];

  // Object 1: Catalog, Object 2: Pages
  objects.push(''); // placeholder 1
  objects.push(''); // placeholder 2

  // Object 3: Helvetica Type1 font
  const fontObjId = 3;
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  let hasEncrypted = false;
  for (const desc of pageDescriptors) {
    if (desc.encrypted) hasEncrypted = true;
    const pageObjId = objects.length + 1;
    pageObjectIds.push(pageObjId);

    if (desc.contentStream !== undefined) {
      const streamObjId = pageObjId + 1;
      const streamBytes = Buffer.from(desc.contentStream, 'latin1');
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${streamObjId} 0 R >>`,
      );
      objects.push(`<< /Length ${streamBytes.length} >>\nstream\n${desc.contentStream}\nendstream`);
    } else {
      objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
    }
  }

  let encryptObjId: number | null = null;
  if (hasEncrypted) {
    encryptObjId = objects.length + 1;
    // Standard security handler V=1 R=2 with valid 32-byte O and U entries so PDF.js detects encryption immediately
    const hex32 = '00'.repeat(32);
    objects.push(`<< /Filter /Standard /V 1 /R 2 /O <${hex32}> /U <${hex32}> /P -4 >>`);
  }

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>`;

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [0];
  let byteLen = chunks[0]!.length;

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(byteLen);
    const objStr = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    const buf = Buffer.from(objStr, 'latin1');
    chunks.push(buf);
    byteLen += buf.length;
  }

  const xrefStart = byteLen;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }

  const encryptRef = encryptObjId !== null ? ` /Encrypt ${encryptObjId} 0 R` : '';
  const idHex = '0123456789abcdef0123456789abcdef';
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encryptRef} /ID [<${idHex}> <${idHex}>] >>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;

  chunks.push(Buffer.from(xrefLines.join('') + trailer, 'latin1'));
  return Buffer.concat(chunks);
}

export function makeBlankPdfBytes(numPages = 1): Buffer {
  const pages = Array.from({ length: numPages }, () => ({}));
  return buildPdfDocument(pages);
}

export function makeEncryptedPdfBytes(): Buffer {
  return buildPdfDocument([{ encrypted: true }]);
}

export function makeTextPdfBytes(text: string): Buffer {
  const ops = `BT /F1 12 Tf 72 720 Td (${escapePdfLiteral(text)}) Tj ET`;
  return buildPdfDocument([{ contentStream: ops }]);
}

export function makeMultilinePdfBytes(lines: string[]): Buffer {
  const ops: string[] = ['BT /F1 10 Tf'];
  let y = 740;
  for (const line of lines) {
    ops.push(`1 0 0 1 54 ${y} Tm (${escapePdfLiteral(line)}) Tj`);
    y -= 16;
  }
  ops.push('ET');
  return buildPdfDocument([{ contentStream: ops.join('\n') }]);
}

export function makeMultipageTablePdfBytes(): Buffer {
  const tableOps = [
    '0.5 w',
    '50 680 300 60 re S',
    '50 710 m 350 710 l S',
    '200 680 m 200 740 l S',
    'BT /F1 10 Tf',
    '60 720 Td (Item) Tj',
    'ET',
    'BT /F1 10 Tf',
    '210 720 Td (Amount) Tj',
    'ET',
    'BT /F1 10 Tf',
    '60 690 Td (Wages) Tj',
    'ET',
    'BT /F1 10 Tf',
    '210 690 Td (1000.00) Tj',
    'ET',
  ].join('\n');
  const page2Ops = 'BT /F1 12 Tf 72 720 Td (Summary Page Two) Tj ET';
  return buildPdfDocument([{ contentStream: tableOps }, { contentStream: page2Ops }]);
}
