import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AppConfig } from '../shared/contracts.js';
import type { DocumentPageRecord, LabelMappingRecord } from '../shared/types.js';
import { OllamaTier2Parser } from '../src/parsers/tier2-ollama.js';

function makeConfig(overrides?: Partial<AppConfig>): AppConfig {
  return {
    databaseHost: 'postgres',
    databasePort: 5432,
    databaseName: 'w2fu',
    databaseUser: 'w2fu_app',
    databasePassword: 'test-db-password',
    databaseDsn: 'postgresql://w2fu_app:test-db-password@postgres:5432/w2fu',
    nextcloudUrl: 'https://cloud.example.com',
    nextcloudUsername: 'w2fu',
    nextcloudAppPassword: 'test-nc-password',
    nextcloudTaxPath: '/Taxes',
    nextcloudSyncIntervalSeconds: 300,
    cacheDir: '/data/cache',
    listenHost: '127.0.0.1',
    listenPort: 8080,
    sessionTtlHours: 24,
    secureCookies: true,
    llmFallbackEnabled: true,
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    llmFallbackModel: 'qwen2.5:7b',
    ollamaKeepAlive: '5m',
    autoFileOnSync: false,
    adminUsername: null,
    adminPassword: null,
    appOrigin: 'https://w2fu.example.com',
    ...overrides,
  };
}

class MockOllamaServer {
  public requests: Array<Record<string, unknown>> = [];
  public statusCode = 200;
  public rawResponseBody: Buffer | null = null;
  public chatContent: unknown = '';
  public delayMs = 0;
  public baseUrl = '';
  private server: http.Server | null = null;

  async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/api/chat') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const bodyText = Buffer.concat(chunks).toString('utf8');
        this.requests.push(JSON.parse(bodyText) as Record<string, unknown>);

        if (this.delayMs > 0) {
          await new Promise((r) => setTimeout(r, this.delayMs));
        }
        if (this.statusCode >= 400) {
          res.writeHead(this.statusCode, { 'Content-Type': 'text/plain' });
          res.end('Internal Ollama failure for secret-host');
          return;
        }
        if (this.rawResponseBody !== null) {
          res.writeHead(this.statusCode, { 'Content-Type': 'application/json' });
          res.end(this.rawResponseBody);
          return;
        }
        const contentStr =
          typeof this.chatContent === 'string'
            ? this.chatContent
            : JSON.stringify(this.chatContent);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'qwen2.5:7b',
            message: { role: 'assistant', content: contentStr },
            done: true,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.closeAllConnections?.();
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('OllamaTier2ParserTests', () => {
  let server: MockOllamaServer;

  beforeEach(async () => {
    server = new MockOllamaServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  it('disabled config refuses outbound call', async () => {
    const cfg = makeConfig({
      llmFallbackEnabled: false,
      ollamaBaseUrl: server.baseUrl,
    });
    const parser = new OllamaTier2Parser(cfg);
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Wages $1,000.00', tables_json: [] }],
      'statement.pdf',
    );

    assert.equal(server.requests.length, 0);
    assert.equal(result.parserName, 'tier2_ollama');
    assert.equal(result.parserVersion, '1.0');
    assert.equal(result.docCategory, 'unclassified');
    assert.equal(result.docOwner, null);
    assert.equal(result.taxYear, null);
    assert.equal(result.institution, 'Unknown');
    assert.equal(result.confidence, 0.0);
    assert.equal(result.parseStatus, 'unmatched');
    assert.deepEqual(result.lineItems, []);
    assert.ok(result.warnings.some((w) => w.code === 'llm_disabled'));
  });

  it('pii stripped and request payload formatted', async () => {
    server.chatContent = {
      tax_year: 2025,
      doc_category: 'paystub',
      doc_owner: 'user',
      institution: 'Acme Corp',
      summary_total_dollars: 5200.0,
      line_items: [
        {
          page_number: 1,
          category: 'wage_regular',
          label: 'Salary Pay',
          raw_line: 'Salary Pay 02/16/2026 - 02/28/2026 $5,200.00',
          amount_dollars: 5200.0,
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: true,
          explanation: 'Regular semi-monthly salary',
        },
      ],
    };
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);

    const pages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text:
          '1234 Market Street, Apt 5\n' +
          'San Francisco, CA 94105\n' +
          'SSN: 123-45-6789\n' +
          'Account No. Z00-112233\n' +
          'Account ACCT0001\n' +
          'Email: taxpayer.person@example.com\n' +
          'Salary Pay 02/16/2026 - 02/28/2026 $5,200.00\n',
        tables_json: [],
      },
    ];
    const result = await parser.parse(pages, 'paystub.pdf');

    assert.equal(server.requests.length, 1);
    const req = server.requests[0]!;
    assert.equal(req['model'], 'qwen2.5:7b');
    assert.equal(req['stream'], false);
    assert.equal(req['format'], 'json');
    assert.equal(req['keep_alive'], '5m');
    assert.deepEqual(req['options'], { temperature: 0 });

    const messages = req['messages'] as Array<{ content: string }>;
    const promptText = messages.map((m) => m.content).join('\n');
    for (const sensitive of [
      '123-45-6789',
      'Z00-112233',
      'ACCT0001',
      'taxpayer.person@example.com',
      '1234 Market Street',
      '94105',
    ]) {
      assert.equal(promptText.includes(sensitive), false);
    }
    assert.ok(promptText.includes('Salary Pay 02/16/2026 - 02/28/2026 $5,200.00'));
    assert.equal(result.parseStatus, 'needs_confirmation');
    assert.equal(result.lineItems.length, 1);
  });

  it('valid verbatim and whitespace normalized items yield needs_confirmation', async () => {
    server.chatContent = {
      tax_year: 2025,
      doc_category: '1099_div',
      doc_owner: 'joint',
      institution: 'Fidelity',
      summary_total_dollars: 1250.75,
      line_items: [
        {
          page_number: 1,
          category: 'dividend_ordinary',
          label: 'Total Ordinary Dividends',
          raw_line: '1a Total Ordinary Dividends $1,000.50',
          amount_dollars: 1000.5,
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: false,
          explanation: 'Box 1a ordinary dividends',
        },
        {
          page_number: 2,
          category: 'interest_us_treasury',
          label: 'US Treasury Interest',
          raw_line: '3 Interest on U.S. Savings Bonds and Treasury Obligations $250.25',
          amount_dollars: 250.25,
          taxable_fed: true,
          taxable_ca: false,
          taxable_ny: false,
          taxable_fica: false,
          explanation: 'Box 3 state-exempt US Treasury interest',
        },
      ],
    };
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);
    const pages: DocumentPageRecord[] = [
      {
        page_number: 1,
        raw_text: 'Fidelity 1099-DIV\n1a Total Ordinary Dividends $1,000.50\n',
        tables_json: [],
      },
      {
        page_number: 2,
        raw_text:
          'Fidelity 1099-INT\n3   Interest on U.S. Savings Bonds   and Treasury Obligations   $250.25\n',
        tables_json: [],
      },
    ];
    const result = await parser.parse(pages, 'fidelity_1099.pdf');

    assert.equal(result.parseStatus, 'needs_confirmation');
    assert.equal(result.taxYear, 2025);
    assert.equal(result.docCategory, '1099_div');
    assert.equal(result.docOwner, 'joint');
    assert.equal(result.institution, 'Fidelity');
    assert.equal(result.lineItems.length, 2);
    assert.deepEqual(result.warnings, []);

    const [item1, item2] = result.lineItems;
    assert.equal(item1!.parserTier, 'tier2');
    assert.equal(item1!.confidenceStatus, 'needs_confirmation');
    assert.equal(item1!.amountCents, 100050);
    assert.equal(item1!.category, 'dividend_ordinary');
    assert.equal(item1!.owner, 'joint');

    assert.equal(item2!.parserTier, 'tier2');
    assert.equal(item2!.confidenceStatus, 'needs_confirmation');
    assert.equal(item2!.amountCents, 25025);
    assert.equal(item2!.taxableFed, true);
    assert.equal(item2!.taxableCa, false);
  });

  it('hallucinated quote and altered digits are rejected', async () => {
    server.chatContent = {
      tax_year: 2025,
      doc_category: '1099_int',
      doc_owner: 'user',
      institution: 'Chase',
      summary_total_dollars: 150.0,
      line_items: [
        {
          page_number: 1,
          category: 'interest_taxable',
          label: 'Real Interest',
          raw_line: 'Interest Income $150.00',
          amount_dollars: 150.0,
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: false,
          explanation: 'Real line',
        },
        {
          page_number: 1,
          category: 'interest_taxable',
          label: 'Altered Digits',
          raw_line: 'Interest Income $950.00',
          amount_dollars: 950.0,
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: false,
          explanation: 'Hallucinated digit change',
        },
        {
          page_number: 1,
          category: 'dividend_ordinary',
          label: 'Invented Line',
          raw_line: 'Phantom Dividend $500.00',
          amount_dollars: 500.0,
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: false,
          explanation: 'Does not exist in PDF',
        },
      ],
    };
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Chase Bank\nInterest Income $150.00\n', tables_json: [] }],
      'chase.pdf',
    );

    assert.equal(result.parseStatus, 'needs_confirmation');
    assert.equal(result.lineItems.length, 1);
    assert.equal(result.lineItems[0]!.amountCents, 15000);
    const rejectedWarnings = result.warnings.filter(
      (w) => w.code === 'hallucinated_quote_rejected',
    );
    assert.equal(rejectedWarnings.length, 2);
  });

  it('unknown category coerced to other_informational', async () => {
    server.chatContent = {
      tax_year: 2025,
      doc_category: 'misc',
      doc_owner: 'spouse',
      institution: 'Vanguard',
      summary_total_dollars: 42.0,
      line_items: [
        {
          page_number: 1,
          category: 'invented_tax_category',
          label: 'Special Fee',
          raw_line: 'Special Fee $42.00',
          amount_dollars: 42.0,
          taxable_fed: false,
          taxable_ca: false,
          taxable_ny: false,
          taxable_fica: false,
          explanation: 'Unknown category test',
        },
      ],
    };
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Special Fee $42.00', tables_json: [] }],
      'vanguard.pdf',
    );

    assert.equal(result.lineItems.length, 1);
    assert.equal(result.lineItems[0]!.category, 'other_informational');
    assert.equal(result.lineItems[0]!.parserTier, 'tier2');
    assert.equal(result.lineItems[0]!.confidenceStatus, 'needs_confirmation');
    assert.ok(result.warnings.some((w) => w.code === 'unknown_category_coerced'));
  });

  it('arithmetic mismatch triggers warning', async () => {
    server.chatContent = {
      tax_year: 2025,
      doc_category: '1099_int',
      doc_owner: 'user',
      institution: 'Ally Bank',
      summary_total_dollars: 500.0,
      line_items: [
        {
          page_number: 1,
          category: 'interest_taxable',
          label: 'Interest',
          raw_line: 'Interest $400.00',
          amount_dollars: 400.0,
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: false,
          explanation: 'Interest line',
        },
      ],
    };
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Ally Bank\nTotal $500.00\nInterest $400.00', tables_json: [] }],
      'ally.pdf',
    );

    assert.equal(result.parseStatus, 'needs_confirmation');
    assert.equal(result.lineItems.length, 1);
    assert.ok(result.warnings.some((w) => w.code === 'tier2_arithmetic_mismatch'));
  });

  it('malformed json returns error status', async () => {
    server.chatContent = '{not valid json!!!';
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Wages $100.00', tables_json: [] }],
      'doc.pdf',
    );

    assert.equal(result.parseStatus, 'error');
    assert.deepEqual(result.lineItems, []);
    assert.ok(result.warnings.length >= 1);
  });

  it('http 500 returns error status', async () => {
    server.statusCode = 500;
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Wages $100.00', tables_json: [] }],
      'doc.pdf',
    );

    assert.equal(result.parseStatus, 'error');
    assert.deepEqual(result.lineItems, []);
    assert.ok(result.warnings.length >= 1);
  });

  it('timeout returns error status', async () => {
    server.delayMs = 1500;
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg, { timeoutSeconds: 1 });
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Wages $100.00', tables_json: [] }],
      'doc.pdf',
    );

    assert.equal(result.parseStatus, 'error');
    assert.deepEqual(result.lineItems, []);
    assert.ok(result.warnings.length >= 1);
  });

  it('network connection error returns error status', async () => {
    await server.stop();
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg, { timeoutSeconds: 2 });
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Wages $100.00', tables_json: [] }],
      'doc.pdf',
    );

    assert.equal(result.parseStatus, 'error');
    assert.deepEqual(result.lineItems, []);
    assert.ok(result.warnings.length >= 1);
  });

  it('arithmetic within 100 cents does not warn and label mappings apply', async () => {
    server.chatContent = {
      tax_year: 2025,
      doc_category: '1099_int',
      doc_owner: 'user',
      institution: 'Ally Bank',
      summary_total_dollars: 100.5,
      line_items: [
        {
          page_number: 1,
          category: 'interest_taxable',
          label: 'Treasury Promo',
          raw_line: 'Treasury Promo $100.00',
          amount_dollars: 100.0,
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: false,
          explanation: 'Initial classification',
        },
      ],
    };
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);
    const labelMappings: LabelMappingRecord[] = [
      {
        id: 7,
        institution: 'Ally Bank',
        raw_label: 'Treasury Promo',
        mapped_category: 'interest_us_treasury',
        taxable_fed: true,
        taxable_ca: false,
        taxable_ny: false,
        taxable_fica: false,
        explanation: 'User-confirmed US Treasury exemption',
        created_at: '',
        updated_at: '',
      },
    ];
    const result = await parser.parse(
      [{ page_number: 1, raw_text: 'Ally Bank\nTreasury Promo $100.00', tables_json: [] }],
      'ally.pdf',
      { labelMappings },
    );

    assert.equal(result.parseStatus, 'needs_confirmation');
    assert.deepEqual(result.warnings, []);
    assert.equal(result.lineItems.length, 1);
    const item = result.lineItems[0]!;
    assert.equal(item.category, 'interest_us_treasury');
    assert.equal(item.taxableCa, false);
    assert.equal(item.parserTier, 'tier2');
    assert.equal(item.confidenceStatus, 'needs_confirmation');
    assert.equal(item.sourceMetadata['custom_label_mapping_id'], 7);
  });

  it('page capping limits to 8 pages and 4000 chars', async () => {
    server.chatContent = {
      tax_year: 2025,
      doc_category: 'statement',
      doc_owner: 'user',
      institution: 'Bank',
      summary_total_dollars: null,
      line_items: [],
    };
    const cfg = makeConfig({ ollamaBaseUrl: server.baseUrl });
    const parser = new OllamaTier2Parser(cfg);
    const pages: DocumentPageRecord[] = Array.from({ length: 11 }, (_, idx) => ({
      page_number: idx + 1,
      raw_text: `Page ${idx + 1} ${'X'.repeat(5000)}`,
      tables_json: [],
    }));
    const result = await parser.parse(pages, 'long.pdf');

    assert.equal(result.parseStatus, 'needs_confirmation');
    const messages = server.requests[0]!['messages'] as Array<{ content: string }>;
    const promptText = messages.map((m) => m.content).join('\n');
    assert.ok(promptText.includes('Page 8 '));
    assert.equal(promptText.includes('Page 9 '), false);
    const xCount = (promptText.match(/X/g) ?? []).length;
    assert.ok(xCount < 8 * 4001);
  });
});
