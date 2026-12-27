import assert from 'node:assert/strict';
import http from 'node:http';
import { inspect } from 'node:util';
import { describe, it } from 'node:test';
import {
  NextcloudConflictError,
  NextcloudError,
  NextcloudWebDavClient,
  inferTaxYearFromPath,
  parsePropfindXml,
  sanitizeErrorText,
} from '../src/nextcloud-client.js';
import { MAX_PDF_BYTES } from '../src/pdf-inspector.js';

function xmlEscape(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

function sampleNextcloudPropfindXml(
  items: [string, string, string, string][],
  opts?: { includeRootCollection?: boolean; rootHref?: string },
): Buffer {
  const rootHref = opts?.rootHref ?? '/remote.php/dav/files/alice/Taxes/';
  const responses: string[] = [];

  if (opts?.includeRootCollection) {
    responses.push(`
      <d:response>
        <d:href>${xmlEscape(rootHref)}</d:href>
        <d:propstat>
          <d:prop>
            <d:resourcetype><d:collection/></d:resourcetype>
            <d:getetag>"root-etag"</d:getetag>
          </d:prop>
          <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
      </d:response>
    `);
  }

  for (const [href, etag, size, contentType] of items) {
    responses.push(`
      <d:response>
        <d:href>${xmlEscape(href)}</d:href>
        <d:propstat>
          <d:prop>
            <d:getetag>${xmlEscape(etag)}</d:getetag>
            <d:getcontentlength>${xmlEscape(size)}</d:getcontentlength>
            <d:getcontenttype>${xmlEscape(contentType)}</d:getcontenttype>
            <d:resourcetype/>
          </d:prop>
          <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
      </d:response>
    `);
  }

  const xml =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<d:multistatus xmlns:d="DAV:">${responses.join('')}</d:multistatus>`;
  return Buffer.from(xml, 'utf8');
}

class MockWebDavServer {
  public requests: [string, string, http.IncomingHttpHeaders, Buffer][] = [];

  public nextcloudXml: Buffer = Buffer.alloc(0);

  public pdfBlobs = new Map<string, Buffer>();

  public existingDirs = new Set<string>();

  public forceStatus: number | null = null;

  public forceBody: Buffer = Buffer.alloc(0);

  public forceHeaders: Record<string, string> = {};

  public streamOversize = false;

  public baseUrl = '';

  private server: http.Server | null = null;

  async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const method = req.method ?? 'GET';
      this.requests.push([method, reqPath, req.headers, body]);

      if (this.forceStatus !== null) {
        res.writeHead(this.forceStatus, this.forceHeaders);
        res.end(this.forceBody);
        return;
      }

      if (method === 'PROPFIND') {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        res.end(this.nextcloudXml);
        return;
      }

      if (method === 'MKCOL') {
        if (this.existingDirs.has(reqPath)) {
          res.writeHead(405);
          res.end();
          return;
        }
        this.existingDirs.add(reqPath);
        res.writeHead(201);
        res.end();
        return;
      }

      if (method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && this.pdfBlobs.has(reqPath)) {
          res.writeHead(412);
          res.end();
          return;
        }
        this.pdfBlobs.set(reqPath, body);
        res.writeHead(201, { ETag: '"uploaded-etag"' });
        res.end();
        return;
      }

      if (method === 'GET') {
        if (this.streamOversize) {
          res.writeHead(200, { 'Content-Type': 'application/pdf' });
          const chunk = Buffer.alloc(1024 * 1024, 0x41);
          const count = Math.floor(MAX_PDF_BYTES / (1024 * 1024)) + 2;
          for (let i = 0; i < count; i += 1) {
            if (res.destroyed) break;
            res.write(chunk);
          }
          res.end();
          return;
        }
        const blob = this.pdfBlobs.get(reqPath);
        if (!blob) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(blob);
        return;
      }

      if (method === 'DELETE') {
        if (!this.pdfBlobs.has(reqPath)) {
          res.writeHead(404);
          res.end();
          return;
        }
        this.pdfBlobs.delete(reqPath);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as { port: number };
        this.baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
        this.server!.closeAllConnections();
      });
      this.server = null;
    }
  }
}

describe('Nextcloud Client Tests', () => {
  it('infers tax year from path', () => {
    assert.equal(inferTaxYearFromPath('/2026/payslips/jan.pdf'), 2026);
    assert.equal(inferTaxYearFromPath('2025/1099.pdf'), 2025);
    assert.equal(inferTaxYearFromPath('archive/2024/w2.pdf'), 2024);
    assert.equal(inferTaxYearFromPath('FY2023/brokerage/1099b.pdf'), 2023);
    assert.equal(inferTaxYearFromPath('1999/old.pdf'), null);
    assert.equal(inferTaxYearFromPath('2100/future.pdf'), null);
    assert.equal(inferTaxYearFromPath('root.pdf'), null);
    assert.equal(inferTaxYearFromPath('misc/2026-w2.pdf'), null);
  });

  it('parses PROPFIND year subfolders and filters PDFs', () => {
    const xml = sampleNextcloudPropfindXml(
      [
        [
          '/remote.php/dav/files/alice/Taxes/2026/payslips/jan.pdf',
          '"etag1"',
          '1024',
          'application/pdf',
        ],
        ['/remote.php/dav/files/alice/Taxes/2025/1099.pdf', '"etag2"', '2048', 'application/pdf'],
        ['/remote.php/dav/files/alice/Taxes/2026/notes.txt', '"etag3"', '100', 'text/plain'],
      ],
      { includeRootCollection: true },
    );
    const entries = parsePropfindXml(xml, '/remote.php/dav/files/alice', '/Taxes');
    assert.equal(entries.length, 2);
    assert.equal(entries[0]!.taxYear, 2026);
    assert.equal(entries[0]!.relativePath, '2026/payslips/jan.pdf');
    assert.equal(entries[0]!.fullPath, '/Taxes/2026/payslips/jan.pdf');
    assert.equal(entries[0]!.filename, 'jan.pdf');
    assert.equal(entries[0]!.etag, '"etag1"');
    assert.equal(entries[0]!.sizeBytes, 1024);
    assert.equal(entries[0]!.folderPath, '/2026/payslips');
    assert.equal(entries[1]!.taxYear, 2025);
    assert.equal(entries[1]!.folderPath, '/2025');
  });

  it('handles root tax_path and URL-encoded filenames', () => {
    const xml = sampleNextcloudPropfindXml(
      [
        [
          '/remote.php/dav/files/alice/2026/My%20Paystub.pdf',
          '"etag-space"',
          '512',
          'application/pdf',
        ],
        ['/remote.php/dav/files/alice/standalone.pdf', '"etag-root"', '256', 'application/pdf'],
        ['/remote.php/dav/files/alice-other/evil.pdf', '"etag-evil"', '100', 'application/pdf'],
      ],
      { includeRootCollection: true, rootHref: '/remote.php/dav/files/alice/' },
    );
    const entries = parsePropfindXml(xml, '/remote.php/dav/files/alice', '/');
    assert.equal(entries.length, 2);
    assert.equal(entries[0]!.relativePath, '2026/My Paystub.pdf');
    assert.equal(entries[0]!.fullPath, '/2026/My Paystub.pdf');
    assert.equal(entries[0]!.filename, 'My Paystub.pdf');
    assert.equal(entries[0]!.taxYear, 2026);
    assert.equal(entries[0]!.folderPath, '/2026');
    assert.equal(entries[1]!.relativePath, 'standalone.pdf');
    assert.equal(entries[1]!.fullPath, '/standalone.pdf');
    assert.equal(entries[1]!.taxYear, null);
    assert.equal(entries[1]!.folderPath, '/');
  });

  it('rejects XXE, DTDs, invalid XML, and path traversal', () => {
    const xxeXml = Buffer.from(
      '<?xml version="1.0"?>' +
        '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>' +
        '<d:multistatus xmlns:d="DAV:"><d:response><d:href>&xxe;</d:href></d:response></d:multistatus>',
      'utf8',
    );
    assert.throws(
      () => parsePropfindXml(xxeXml, '/remote.php/dav/files/alice', '/Taxes'),
      NextcloudError,
    );

    const dtdXml = Buffer.from(
      '<?xml version="1.0"?><!DOCTYPE foo><d:multistatus xmlns:d="DAV:"></d:multistatus>',
      'utf8',
    );
    assert.throws(
      () => parsePropfindXml(dtdXml, '/remote.php/dav/files/alice', '/Taxes'),
      NextcloudError,
    );

    assert.throws(
      () =>
        parsePropfindXml(Buffer.from('<not-valid-xml'), '/remote.php/dav/files/alice', '/Taxes'),
      NextcloudError,
    );

    assert.throws(
      () =>
        parsePropfindXml(
          Buffer.from('<?xml version="1.0"?><d:error xmlns:d="DAV:"/>'),
          '/remote.php/dav/files/alice',
          '/Taxes',
        ),
      NextcloudError,
    );

    const traversalXml = sampleNextcloudPropfindXml([
      ['/remote.php/dav/files/alice/Taxes/../../etc/secret.pdf', '"e1"', '100', 'application/pdf'],
      ['/remote.php/dav/files/alice/Taxes-other/evil.pdf', '"e2"', '100', 'application/pdf'],
      ['/remote.php/dav/files/alice/Taxes/%2e%2e/evil.pdf', '"e3"', '100', 'application/pdf'],
      ['/remote.php/dav/files/alice/Taxes/2026%5cevil.pdf', '"e4"', '100', 'application/pdf'],
      ['/remote.php/dav/files/alice/Taxes/2026/null%00.pdf', '"e5"', '100', 'application/pdf'],
    ]);
    const entries = parsePropfindXml(traversalXml, '/remote.php/dav/files/alice', '/Taxes');
    assert.deepEqual(entries, []);
  });

  it('lists PDFs and tests connection against local server', async () => {
    const server = new MockWebDavServer();
    server.nextcloudXml = sampleNextcloudPropfindXml(
      [['/remote.php/dav/files/alice/Taxes/2026/w2.pdf', '"etag-w2"', '500', 'application/pdf']],
      { includeRootCollection: true },
    );
    await server.start();
    try {
      const secretPw = 'super-secret-nc-pw-123';
      const client = new NextcloudWebDavClient(server.baseUrl, 'alice', secretPw, '/Taxes');
      assert.ok(!inspect(client).includes(secretPw));

      const conn = await client.testConnection();
      assert.equal(conn.reachable, true);
      assert.equal(conn.http_status, 207);

      const entries = await client.listPdfs();
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.filename, 'w2.pdf');

      const expectedAuth = `Basic ${Buffer.from(`alice:${secretPw}`, 'utf8').toString('base64')}`;
      assert.equal(server.requests[0]![0], 'PROPFIND');
      assert.equal(server.requests[0]![2].depth, '0');
      assert.equal(server.requests[0]![2].authorization, expectedAuth);
      assert.equal(server.requests[1]![0], 'PROPFIND');
      assert.equal(server.requests[1]![2].depth, 'infinity');
    } finally {
      await server.stop();
    }
  });

  it('redacts app password from Nextcloud errors', async () => {
    const server = new MockWebDavServer();
    const secretPw = 'super-secret-nc-pw-123';
    server.forceStatus = 401;
    server.forceBody = Buffer.from(`Unauthorized for alice:${secretPw}`, 'utf8');
    await server.start();
    try {
      const client = new NextcloudWebDavClient(server.baseUrl, 'alice', secretPw, '/Taxes');

      await assert.rejects(
        () => client.listPdfs(),
        (err: unknown) => {
          assert.ok(err instanceof NextcloudError);
          assert.ok(!err.message.includes(secretPw));
          return true;
        },
      );

      const conn = await client.testConnection();
      assert.equal(conn.reachable, false);
      assert.ok(!JSON.stringify(conn).includes(secretPw));
    } finally {
      await server.stop();
    }
  });

  it('enforces tax_path boundary and MAX_PDF_BYTES on download', async () => {
    const server = new MockWebDavServer();
    const pdfBytes = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n',
      'latin1',
    );
    server.pdfBlobs.set('/remote.php/dav/files/alice/Taxes/2026/w2.pdf', pdfBytes);
    await server.start();
    try {
      const client = new NextcloudWebDavClient(
        server.baseUrl,
        'alice',
        'app-password-xyz',
        '/Taxes',
      );

      for (const badPath of [
        '/Taxes-other/evil.pdf',
        '/Taxes/../etc/passwd.pdf',
        '/Taxes',
        '/other/file.pdf',
      ]) {
        await assert.rejects(() => client.downloadPdf(badPath), Error);
      }
      assert.equal(server.requests.length, 0);

      const downloaded = await client.downloadPdf('/Taxes/2026/w2.pdf');
      assert.deepEqual(downloaded, pdfBytes);

      // Exceeding MAX_PDF_BYTES via Content-Length header
      server.forceStatus = 200;
      server.forceHeaders = { 'Content-Length': String(MAX_PDF_BYTES + 1) };
      server.forceBody = Buffer.from('%PDF-1.4');
      await assert.rejects(() => client.downloadPdf('/Taxes/2026/w2.pdf'), NextcloudError);

      // Exceeding MAX_PDF_BYTES via streamed body without Content-Length
      server.forceStatus = null;
      server.forceHeaders = {};
      server.streamOversize = true;
      await assert.rejects(() => client.downloadPdf('/Taxes/2026/w2.pdf'), NextcloudError);
    } finally {
      await server.stop();
    }
  });

  it('rejects traversal on upload and never uses DELETE or MOVE', async () => {
    const server = new MockWebDavServer();
    server.existingDirs.add('/remote.php/dav/files/alice/Taxes');
    await server.start();
    try {
      const client = new NextcloudWebDavClient(
        server.baseUrl,
        'alice',
        'app-password-xyz',
        '/Taxes',
      );

      for (const badSubpath of [
        '../evil.pdf',
        '2026/../../evil.pdf',
        '/etc/evil.pdf',
        '%2e%2e/evil.pdf',
        '2026\\evil.pdf',
        '2026/evil\x00.pdf',
        '',
      ]) {
        await assert.rejects(() => client.uploadPdf(badSubpath, Buffer.from('%PDF-1.4\n')), Error);
      }
      assert.equal(server.requests.length, 0);

      const payload = Buffer.from('%PDF-1.4\n%test-upload\n');
      const entry = await client.uploadPdf('2026/uploads/pay.pdf', payload);
      assert.equal(entry.relativePath, '2026/uploads/pay.pdf');
      assert.equal(entry.fullPath, '/Taxes/2026/uploads/pay.pdf');
      assert.equal(entry.filename, 'pay.pdf');
      assert.equal(entry.etag, '"uploaded-etag"');
      assert.equal(entry.sizeBytes, payload.length);
      assert.equal(entry.taxYear, 2026);
      assert.equal(entry.folderPath, '/2026/uploads');

      const methods = server.requests.map((r) => r[0]);
      const paths = server.requests.map((r) => r[1]);
      assert.ok(!methods.includes('DELETE'));
      assert.ok(!methods.includes('MOVE'));
      assert.deepEqual(methods, ['MKCOL', 'MKCOL', 'MKCOL', 'PUT']);
      assert.deepEqual(paths, [
        '/remote.php/dav/files/alice/Taxes',
        '/remote.php/dav/files/alice/Taxes/2026',
        '/remote.php/dav/files/alice/Taxes/2026/uploads',
        '/remote.php/dav/files/alice/Taxes/2026/uploads/pay.pdf',
      ]);
      assert.deepEqual(
        server.pdfBlobs.get('/remote.php/dav/files/alice/Taxes/2026/uploads/pay.pdf'),
        payload,
      );
    } finally {
      await server.stop();
    }
  });

  it('supports root tax_path for upload and download', async () => {
    const server = new MockWebDavServer();
    await server.start();
    try {
      const client = new NextcloudWebDavClient(server.baseUrl, 'alice', 'app-password-xyz', '/');
      const payload = Buffer.from('%PDF-1.4\n%root-path\n');
      const entry = await client.uploadPdf('2026/pay.pdf', payload);
      assert.equal(entry.fullPath, '/2026/pay.pdf');
      assert.equal(entry.relativePath, '2026/pay.pdf');
      assert.equal(entry.folderPath, '/2026');
      assert.equal(entry.taxYear, 2026);

      const downloaded = await client.downloadPdf('/2026/pay.pdf');
      assert.deepEqual(downloaded, payload);

      await assert.rejects(() => client.downloadPdf('/'), Error);
    } finally {
      await server.stop();
    }
  });

  it('supports percent-encoded usernames in PROPFIND and rejects bypasses', () => {
    const xmlEmail = sampleNextcloudPropfindXml([
      [
        '/remote.php/dav/files/alice%40example.com/Taxes/2026/w2.pdf',
        '"etag-enc"',
        '400',
        'application/pdf',
      ],
      [
        '/remote.php/dav/files/alice@example.com/Taxes/2025/1099.pdf',
        '"etag-raw"',
        '500',
        'application/pdf',
      ],
      [
        '/remote.php/dav/files/alice%40example.com/Taxes-other/evil.pdf',
        '"etag-sib-tax"',
        '100',
        'application/pdf',
      ],
      [
        '/remote.php/dav/files/alice%40example.com/Taxes/../../etc/evil.pdf',
        '"etag-trav"',
        '100',
        'application/pdf',
      ],
    ]);
    const entries = parsePropfindXml(
      xmlEmail,
      '/remote.php/dav/files/alice%40example.com',
      '/Taxes',
    );
    assert.equal(entries.length, 2);
    assert.equal(entries[0]!.fullPath, '/Taxes/2026/w2.pdf');
    assert.equal(entries[0]!.taxYear, 2026);
    assert.equal(entries[1]!.fullPath, '/Taxes/2025/1099.pdf');
    assert.equal(entries[1]!.taxYear, 2025);

    const xmlSpace = sampleNextcloudPropfindXml([
      [
        '/remote.php/dav/files/alice%20smith/2026/pay.pdf',
        '"etag-space-user"',
        '300',
        'application/pdf',
      ],
      [
        '/remote.php/dav/files/alice%20smith-other/evil.pdf',
        '"etag-sib-user"',
        '100',
        'application/pdf',
      ],
    ]);
    const spaceEntries = parsePropfindXml(xmlSpace, '/remote.php/dav/files/alice%20smith', '/');
    assert.equal(spaceEntries.length, 1);
    assert.equal(spaceEntries[0]!.relativePath, '2026/pay.pdf');

    assert.throws(
      () => parsePropfindXml(xmlEmail, '/remote.php/dav/files/%2e%2e', '/Taxes'),
      Error,
    );
  });

  it('lists PDFs for email and space usernames', async () => {
    for (const [username, encodedUser] of [
      ['alice@example.com', 'alice%40example.com'],
      ['alice smith', 'alice%20smith'],
    ] as const) {
      const server = new MockWebDavServer();
      server.nextcloudXml = sampleNextcloudPropfindXml(
        [
          [
            `/remote.php/dav/files/${encodedUser}/Taxes/2026/w2.pdf`,
            '"etag-u1"',
            '512',
            'application/pdf',
          ],
          [
            `/remote.php/dav/files/${encodedUser}/Taxes-other/evil.pdf`,
            '"etag-evil"',
            '100',
            'application/pdf',
          ],
          [
            `/remote.php/dav/files/${encodedUser}/Taxes/%2e%2e/evil.pdf`,
            '"etag-trav"',
            '100',
            'application/pdf',
          ],
        ],
        {
          includeRootCollection: true,
          rootHref: `/remote.php/dav/files/${encodedUser}/Taxes/`,
        },
      );
      await server.start();
      try {
        const client = new NextcloudWebDavClient(
          server.baseUrl,
          username,
          'app-password-xyz',
          '/Taxes',
        );
        const entries = await client.listPdfs();
        assert.equal(entries.length, 1);
        assert.equal(entries[0]!.relativePath, '2026/w2.pdf');
        assert.equal(entries[0]!.fullPath, '/Taxes/2026/w2.pdf');
        assert.equal(entries[0]!.taxYear, 2026);
      } finally {
        await server.stop();
      }
    }
  });

  it('raises NextcloudConflictError on HTTP 412 when ifNoneMatch is true', async () => {
    const server = new MockWebDavServer();
    const existingPath = '/remote.php/dav/files/alice/Taxes/2026/uploads/pay.pdf';
    const existingBlob = Buffer.from('%PDF-1.4\n%existing\n');
    server.pdfBlobs.set(existingPath, existingBlob);
    await server.start();
    try {
      const client = new NextcloudWebDavClient(
        server.baseUrl,
        'alice',
        'app-password-xyz',
        '/Taxes',
      );
      const newBlob = Buffer.from('%PDF-1.4\n%new-upload\n');
      await assert.rejects(
        () => client.uploadPdf('2026/uploads/pay.pdf', newBlob, { ifNoneMatch: true }),
        (err: unknown) => {
          assert.ok(err instanceof NextcloudConflictError);
          assert.ok(err instanceof NextcloudError);
          return true;
        },
      );
      assert.deepEqual(server.pdfBlobs.get(existingPath), existingBlob);
      const putReq = server.requests.filter((r) => r[0] === 'PUT').at(-1)!;
      assert.equal(putReq[2]['if-none-match'], '*');
    } finally {
      await server.stop();
    }
  });

  it('redacts base64 secret before truncating error text', () => {
    const secret = 'super-secret-app-password-999';
    const b64Secret = Buffer.from(secret, 'utf8').toString('base64');
    const prefix = 'x'.repeat(400 - 12);
    const rawMsg = `${prefix}${b64Secret} tail`;
    const sanitized = sanitizeErrorText(rawMsg, { appPassword: secret, username: 'alice' });
    assert.ok(!sanitized.includes(b64Secret.slice(0, 6)));
    assert.ok(sanitized.includes('[REDACTED]'));
    assert.equal(sanitized, `${prefix}[REDACTED] tail`.slice(0, 400));
  });

  it('deletePdf sends WebDAV DELETE, handles 204/404, redacts 500 errors, and enforces taxPath boundary', async () => {
    const server = new MockWebDavServer();
    const targetHref = '/remote.php/dav/files/alice/Taxes/2026/payslips/p1.pdf';
    server.pdfBlobs.set(targetHref, Buffer.from('%PDF-1.4\n%test\n'));
    await server.start();
    try {
      const secret = 'super-secret-delete-pw-777';
      const client = new NextcloudWebDavClient(server.baseUrl, 'alice', secret, '/Taxes');

      const res204 = await client.deletePdf('/Taxes/2026/payslips/p1.pdf');
      assert.deepEqual(res204, { deleted: true, alreadyMissing: false });
      assert.equal(server.pdfBlobs.has(targetHref), false);
      const delReq = server.requests.find((r) => r[0] === 'DELETE');
      assert.ok(delReq);
      assert.equal(delReq[1], targetHref);

      // Deleting again returns 404 -> alreadyMissing: true
      const res404 = await client.deletePdf('/Taxes/2026/payslips/p1.pdf');
      assert.deepEqual(res404, { deleted: false, alreadyMissing: true });

      // Server 500 throws sanitized NextcloudError
      server.forceStatus = 500;
      server.forceBody = Buffer.from(`boom ${secret}`);
      await assert.rejects(
        () => client.deletePdf('/Taxes/2026/payslips/p1.pdf'),
        (err: unknown) => {
          assert.ok(err instanceof NextcloudError);
          assert.ok(!err.message.includes(secret));
          return true;
        },
      );
      server.forceStatus = null;

      // Path traversal / outside taxPath / non-pdf rejected before sending request
      await assert.rejects(() => client.deletePdf('/Other/2026/p1.pdf'), Error);
      await assert.rejects(() => client.deletePdf('/Taxes/../secret.pdf'), Error);
      await assert.rejects(() => client.deletePdf('/Taxes/2026/notes.txt'), Error);
    } finally {
      await server.stop();
    }
  });
});
