import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  DocumentPageRecord,
  NextcloudClientPort,
  RemotePdfEntry,
  RsuVestingPdfConfirmResponse,
  RsuVestingPdfPreviewResponse,
  StockPriceServicePort,
  WealthProjectionResponse,
} from '@w2fu/shared';
import { loadConfig } from '../src/config.js';
import { Decimal } from '../src/decimal.js';
import { parseShareworksVestingPages } from '../src/parsers/shareworks-vesting.js';
import { ShareworksQuarterlyParser } from '../src/parsers/shareworks.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import { SyncService } from '../src/sync-service.js';
import { WealthProjectionService } from '../src/wealth/wealth-projection-service.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { makeMultilinePdfBytes } from './helpers/pdf-fixtures.js';
import { TestClient } from './helpers/test-server.js';

function makePages(...texts: string[]): DocumentPageRecord[] {
  return texts.map((txt, idx) => ({
    page_number: idx + 1,
    raw_text: txt,
    tables_json: [],
  }));
}

function createStubStockService(quotes: Record<string, number>): StockPriceServicePort {
  return {
    enabled: true,
    async getCachedQuotes(tickers?: string[]) {
      const out: Record<
        string,
        {
          ticker: string;
          price_cents: number;
          previous_close_cents: number | null;
          currency: string;
          market_time: string | null;
          fetched_at: string;
          source: string;
        }
      > = {};
      for (const t of tickers ?? Object.keys(quotes)) {
        const px = quotes[t];
        if (px !== undefined) {
          out[t] = {
            ticker: t,
            price_cents: px,
            previous_close_cents: px,
            currency: 'USD',
            market_time: null,
            fetched_at: '2026-12-30T12:00:00Z',
            source: 'yahoo',
          };
        }
      }
      return out;
    },
    async fetchQuote() {
      throw new Error('not implemented');
    },
    async refreshQuotes() {
      return { quotes: {}, errors: [] };
    },
  };
}

class DummyNextcloudClient implements NextcloudClientPort {
  readonly username = 'u';

  readonly taxPath = '/Taxes';

  async testConnection() {
    return { reachable: true, status: 'ok', http_status: 207, tax_path: this.taxPath };
  }

  async listPdfs(): Promise<RemotePdfEntry[]> {
    return [];
  }

  async downloadPdf(): Promise<Buffer> {
    return Buffer.alloc(0);
  }

  async uploadPdf(): Promise<RemotePdfEntry> {
    throw new Error('not implemented');
  }

  async movePdf(): Promise<RemotePdfEntry> {
    throw new Error('not implemented');
  }
}

async function createTestHarness(opts?: { quotes?: Record<string, number> }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-rsu-vesting-pdf-'));
  const cacheDir = path.join(dir, 'cache');
  const staticDir = path.join(dir, 'static');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(
    path.join(staticDir, 'index.html'),
    '<!doctype html><html><head><meta name="csp-nonce" content="{{CSP_NONCE}}"></head><body>w2fu</body></html>',
    'utf8',
  );

  const db = new FakeDatabase();
  const adminPassword = 'StrongAdminPassword!123';
  await db.ensureAdminUser('admin', await hashPassword(adminPassword));

  const config = loadConfig({
    DATABASE_HOST: 'localhost',
    DATABASE_USER: 'app',
    DATABASE_NAME: 'tax_estimator',
    DATABASE_PASSWORD: 'test-db-password',
    NEXTCLOUD_URL: 'https://nc.example.com',
    NEXTCLOUD_USERNAME: 'u',
    NEXTCLOUD_APP_PASSWORD: 'p',
    ALLOW_INSECURE_TEST_COOKIES: '1',
    CACHE_DIR: cacheDir,
    APP_ORIGIN: 'http://127.0.0.1:8080',
    STOCK_PRICE_ENABLED: 'true',
  });

  const pdfCache = new SafePdfCache(cacheDir);
  const ncClient = new DummyNextcloudClient();
  const syncService = new SyncService(db, ncClient, pdfCache);
  const stockPriceService = createStubStockService(opts?.quotes ?? { ACME: 12500 });
  const wealthProjectionService = new WealthProjectionService({
    db,
    stockPriceService,
    now: () => new Date('2026-12-30T12:00:00Z'),
  });

  const instance = createApp({
    config,
    db,
    syncService,
    pdfCache,
    nextcloudClient: ncClient,
    staticDir,
    stockPriceService,
    wealthProjectionService,
  });

  const client = await TestClient.create(instance.app);
  const loginRes = await client.post('/api/auth/login', {
    json: { username: 'admin', password: adminPassword },
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json<{ csrf_token: string }>();
  const csrfToken = loginBody.csrf_token;

  return {
    db,
    cacheDir,
    client,
    csrfToken,
    wealthProjectionService,
    async close() {
      await client.close();
      await instance.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Shareworks Vesting Schedule & Account Summary Parser', () => {
  it('parses exact Shareworks Vesting Schedule PDFs across DD-Mon-YYYY, MM/DD/YYYY, and ISO dates', () => {
    const pages = makePages(
      [
        'Morgan Stanley at Work — Shareworks',
        'RSU Vesting Schedule',
        'Ticker: ACME',
        'Current Price: $82.50',
        'Grant No.: G2025-A  Grant Date: 03-Mar-2025',
        'Vest Date    Shares    Status',
        '16-Jan-2026  25.000    Vested',
        '16-Jan-2027  25.000    Unvested',
        '04/16/2027   25.000    Scheduled',
        '2027-07-16   25.5      Unvested',
        'Total        100.500',
        'Grant No.: G2026-B  Grant Date: 01-Jun-2026',
        '01-Jun-2027  40        Unvested',
        '01-Jun-2028  40        Unvested',
      ].join('\n'),
    );

    const res = parseShareworksVestingPages(pages, 'shareworks_vesting_schedule.pdf', {
      asOfDate: '2026-12-30',
    });

    assert.equal(res.format_detected, 'vesting_schedule');
    assert.equal(res.as_of_date, '2026-12-30');
    assert.deepEqual(res.warnings, []);
    assert.equal(res.grants.length, 2);

    const g1 = res.grants.find((g) => g.grant_label === 'G2025-A')!;
    assert.ok(g1);
    assert.equal(g1.source, 'exact_pdf');
    assert.equal(g1.grant_date, '2025-03-03');
    assert.equal(g1.ticker, 'ACME');
    assert.equal(g1.implied_price_cents, 8250);
    assert.equal(g1.cadence_hint, 'quarterly');
    assert.equal(g1.unvested_shares, '75.5');
    assert.deepEqual(g1.vests, [
      { vest_date: '2027-01-16', shares: '25' },
      { vest_date: '2027-04-16', shares: '25' },
      { vest_date: '2027-07-16', shares: '25.5' },
    ]);

    const g2 = res.grants.find((g) => g.grant_label === 'G2026-B')!;
    assert.ok(g2);
    assert.equal(g2.source, 'exact_pdf');
    assert.equal(g2.grant_date, '2026-06-01');
    assert.equal(g2.cadence_hint, 'annual');
    assert.equal(g2.unvested_shares, '80');
    assert.deepEqual(g2.vests, [
      { vest_date: '2027-06-01', shares: '40' },
      { vest_date: '2028-06-01', shares: '40' },
    ]);
  });

  it('parses Shareworks Account Summary PDFs, infers quarterly/monthly cadence, computes implied price, and sums shares exactly', () => {
    const summaryPages = makePages(
      [
        'Alice Example Account Summary',
        '100 Main St Summary Period: 01-Jan-2026 to 20-Dec-2026',
        'Account Number: 12-3456-10',
        'Company: Acme Corp, Inc.',
        'Account Summary',
        'RSU',
        'Grant Reason Grant Date Grant No. Granted Released Vested Unvested Cancelled Unvested Value',
        'Equity Refresh 19-Mar-2022 G10001 775 775 0 0 0 $0.00',
        'Grant 2 03-Mar-2025 G20001 500 90 0 410 0 $24,600.00',
        'Equity Refresh 03-Mar-2025 G20002 1,200 500 0 700 0 $42,000.00',
        'RSU - Activity',
        '01-Jan-2026 Starting balance 1,500 1,500 0 0 1,500',
      ].join('\n'),
      [
        'Share Units - Release (REF001)',
        'Grant Name: RSU Grant - 03/03/2025 Settlement Date: 21-Jan-2026',
        'Grant Date: 03-Mar-2025',
        'Release Price: $60.00 USD Number of Restricted Awards Released: 24',
        'Sale Price: $59.5000 USD Number of Restricted Awards Sold: 12',
        'Quantity Released: 24 Number of Restricted Awards Disbursed: 12',
        'Release Date: 16-Jan-2026 Gross Release Value: $1,440.00 USD',
        'Total Value: $720.00 USD',
        'Share Units - Release (REF002)',
        'Grant Name: RSU Grant - 03/03/2025 Settlement Date: 20-Apr-2026',
        'Grant Date: 03-Mar-2025',
        'Release Price: $60.00 USD Number of Restricted Awards Released: 10',
        'Sale Price: $59.5000 USD Number of Restricted Awards Sold: 5',
        'Quantity Released: 10 Number of Restricted Awards Disbursed: 5',
        'Release Date: 16-Apr-2026 Gross Release Value: $600.00 USD',
        'Total Value: $300.00 USD',
        'Share Units - Release (REF003)',
        'Grant Name: RSU Grant - 03/03/2025 Settlement Date: 20-Apr-2026',
        'Grant Date: 03-Mar-2025',
        'Release Price: $60.00 USD Number of Restricted Awards Released: 24',
        'Sale Price: $59.5000 USD Number of Restricted Awards Sold: 12',
        'Quantity Released: 24 Number of Restricted Awards Disbursed: 12',
        'Release Date: 16-Apr-2026 Gross Release Value: $1,440.00 USD',
        'Total Value: $720.00 USD',
        'Summary of Share Holdings',
      ].join('\n'),
    );

    // Verify ShareworksQuarterlyParser also retains unvested_grants metadata
    const quarterlyParser = new ShareworksQuarterlyParser();
    const parsedDoc = quarterlyParser.parse(summaryPages, 'account_summary.pdf');
    assert.equal(parsedDoc.metadata.has_unvested_rsu_grants, true);
    const metaGrants = parsedDoc.metadata.unvested_grants as {
      grant_label: string;
      unvested_shares: string;
      unvested_value_cents: number | null;
    }[];
    assert.equal(metaGrants.length, 2);
    assert.equal(metaGrants[0]!.grant_label, 'G20001');
    assert.equal(metaGrants[0]!.unvested_shares, '410');
    assert.equal(metaGrants[0]!.unvested_value_cents, 2_460_000);

    // Verify parseShareworksVestingPages infers schedules with exact remainder sum
    const preview = parseShareworksVestingPages(summaryPages, 'account_summary.pdf', {
      asOfDate: '2026-12-30',
    });

    assert.equal(preview.format_detected, 'account_summary');
    assert.ok(preview.warnings.length >= 1);
    assert.equal(preview.grants.length, 2); // G10001 has 0 unvested so skipped

    // G20002 has 2 quarterly historical releases of 24 shares (Jan 16 & Apr 16) -> 700 = 29*24 + 4
    const g20002 = preview.grants.find((g) => g.grant_label === 'G20002')!;
    assert.ok(g20002);
    assert.equal(g20002.source, 'inferred_cadence');
    assert.equal(g20002.cadence_hint, 'quarterly');
    assert.equal(g20002.implied_price_cents, 6000); // $42,000 / 700 = $60.00
    assert.equal(g20002.vests[0]!.vest_date, '2027-01-16');
    assert.equal(g20002.vests[1]!.vest_date, '2027-04-16');
    assert.ok(g20002.vests.every((v) => v.vest_date > '2026-12-30'));
    const g20002Sum = g20002.vests.reduce(
      (acc, v) => acc.plus(new Decimal(v.shares)),
      new Decimal(0),
    );
    assert.ok(g20002Sum.equals(new Decimal('700')), `Expected 700, got ${g20002Sum.toString()}`);
    assert.equal(g20002.vests[g20002.vests.length - 1]!.shares, '4'); // final tranche absorbs remainder

    // G20001 has only 1 historical release -> defaults to quarterly over remaining 4-year window
    const g20001 = preview.grants.find((g) => g.grant_label === 'G20001')!;
    assert.ok(g20001);
    assert.equal(g20001.source, 'inferred_cadence');
    assert.equal(g20001.cadence_hint, 'quarterly');
    assert.equal(g20001.implied_price_cents, 6000); // $24,600 / 410 = $60.00
    assert.ok(g20001.vests.every((v) => v.vest_date > '2026-12-30'));
    const g20001Sum = g20001.vests.reduce(
      (acc, v) => acc.plus(new Decimal(v.shares)),
      new Decimal(0),
    );
    assert.ok(g20001Sum.equals(new Decimal('410')), `Expected 410, got ${g20001Sum.toString()}`);
  });

  it('returns format_detected=none with helpful warning on unrelated PDFs', () => {
    const pages = makePages('Generic Utility Bill\nAmount Due: $125.00\nDue Date: 01/15/2027');
    const res = parseShareworksVestingPages(pages, 'utility.pdf', { asOfDate: '2026-12-30' });
    assert.equal(res.format_detected, 'none');
    assert.deepEqual(res.grants, []);
    assert.ok(res.warnings.length >= 1);
  });
});

describe('Guarded RSU DB Methods & Import API + Wealth Projection Diagnostics', () => {
  it('deleteProjectedRsuVests and upsertProjectedRsuVest never touch or overwrite status=vested rows', async () => {
    const db = new FakeDatabase();
    const grant = await db.upsertRsuGrant({
      grant_label: 'G-SAFE',
      ticker: 'ACME',
      owner: 'user',
      ny_workdays: 60,
      total_workdays: 240,
      ny_allocation_pct: '25',
      ca_allocation_pct: '75',
    });

    // Reconciled vested row
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2027-01-16',
      shares: '100',
      status: 'vested',
      actual_fmv_cents: 9000,
      total_taxes_cents: 300_000,
    });
    // Projected row in future
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2027-04-16',
      shares: '50',
      status: 'projected',
    });
    // Projected row on/before cutoff
    await db.upsertRsuVest({
      grant_id: grant.id,
      vest_date: '2026-12-15',
      shares: '20',
      status: 'projected',
    });

    const deletedCount = await db.deleteProjectedRsuVests(grant.id, '2026-12-30');
    assert.equal(deletedCount, 1);

    // Attempt to upsert a projected vest onto the reconciled vested row -> must return null!
    const collision = await db.upsertProjectedRsuVest({
      grant_id: grant.id,
      vest_date: '2027-01-16',
      shares: '999',
    });
    assert.equal(collision, null);

    // Upsert new projected vest -> succeeds
    const inserted = await db.upsertProjectedRsuVest({
      grant_id: grant.id,
      vest_date: '2027-07-16',
      shares: '75',
    });
    assert.ok(inserted);
    assert.equal(inserted.status, 'projected');
    assert.equal(inserted.shares, '75');

    const vests = await db.listRsuVests(grant.id);
    const vestedRow = vests.find((v) => v.vest_date === '2027-01-16')!;
    assert.equal(vestedRow.status, 'vested');
    assert.equal(vestedRow.shares, '100');
    assert.equal(vestedRow.actual_fmv_cents, 9000);
    assert.equal(vestedRow.total_taxes_cents, 300_000);
  });

  it('previews multipart PDF and stored document, confirms without overwriting vested rows or CA/NY allocations, and updates wealth projection diagnostics', async () => {
    const h = await createTestHarness({ quotes: { ACME: 12500 } });
    try {
      // 1. Pre-seed an existing grant with custom CA/NY workday allocation + a reconciled vested row
      const existingGrant = await h.db.upsertRsuGrant({
        grant_label: 'G2025-A',
        ticker: 'ACME',
        owner: 'user',
        employer: 'Acme Corp',
        ny_workdays: 60,
        total_workdays: 240,
        ca_allocation_pct: '75',
        ny_allocation_pct: '25',
        notes: 'Keep my NY workday allocation',
      });
      await h.db.upsertRsuVest({
        grant_id: existingGrant.id,
        vest_date: '2027-01-16',
        shares: '25',
        status: 'vested',
        actual_fmv_cents: 11000,
        total_taxes_cents: 100_000,
      });

      // 2. Seed synced SimpleFIN accounts showing unvested RSUs (both rsu_vesting & available_only)
      const rsuVestingAcct = await h.db.upsertAccount({
        institution: 'Shareworks',
        account_label: 'Shareworks Unvested RSUs',
        owner: 'user',
        tax_wrapper: 'taxable',
        account_subtype: 'rsu_vesting',
        include_in_net_worth: false,
        source_kind: 'simplefin',
        disambiguator: 'sf:rsu-vesting',
      });
      const equityPlanAcct = await h.db.upsertAccount({
        institution: 'Shareworks',
        account_label: 'Shareworks Stock Plan',
        owner: 'user',
        tax_wrapper: 'taxable',
        account_subtype: 'equity_plan',
        rsu_balance_mode: 'available_only',
        include_in_net_worth: true,
        source_kind: 'simplefin',
        disambiguator: 'sf:equity-plan',
      });
      await h.db.upsertWealthBalanceSnapshot({
        account_id: rsuVestingAcct.id,
        snapshot_date: '2026-12-28',
        balance_cents: 15_000_000, // $150k unvested
        source: 'simplefin',
      });
      await h.db.upsertWealthBalanceSnapshot({
        account_id: equityPlanAcct.id,
        snapshot_date: '2026-12-28',
        balance_cents: 10_000_000, // $100k raw
        available_balance_cents: 4_000_000, // $40k vested -> $60k unvested delta
        source: 'simplefin',
      });

      // Verify projection before import flags unscheduled SimpleFIN RSUs ($150k + $60k = $210k)
      const projBeforeRes = await h.client.get('/api/wealth/projection');
      assert.equal(projBeforeRes.status, 200);
      const projBefore = await projBeforeRes.json<WealthProjectionResponse>();
      assert.equal(projBefore.starting.unvested_rsu_after_tax_cents, 0);
      assert.equal(projBefore.rsu_unscheduled_simplefin_cents, 21_000_000);
      assert.equal(projBefore.rsu_unscheduled_accounts.length, 2);

      // Method allowlist check: GET on preview must return 405
      const getPreviewRes = await h.client.get('/api/rsu/import-vesting-pdf/preview');
      assert.equal(getPreviewRes.status, 405);

      // 3. Test multipart POST /api/rsu/import-vesting-pdf/preview with real PDF bytes
      const pdfBytes = makeMultilinePdfBytes([
        'Morgan Stanley at Work - Shareworks',
        'RSU Vesting Schedule',
        'Grant No.: G2025-A  Grant Date: 03-Mar-2025',
        'Vest Date  Shares  Status',
        '16-Jan-2027  25  Unvested',
        '16-Apr-2027  25  Unvested',
        '16-Jul-2027  25  Unvested',
      ]);
      const form = new FormData();
      form.append(
        'file',
        new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }),
        'vesting_schedule.pdf',
      );
      const previewRes = await h.client.post('/api/rsu/import-vesting-pdf/preview', {
        headers: { 'X-CSRF-Token': h.csrfToken },
        body: form,
      });
      assert.equal(previewRes.status, 200, previewRes.rawText);
      const preview = await previewRes.json<RsuVestingPdfPreviewResponse>();
      assert.equal(preview.format_detected, 'vesting_schedule');
      assert.equal(preview.grants.length, 1);
      assert.equal(preview.grants[0]!.grant_label, 'G2025-A');
      assert.equal(preview.grants[0]!.existing_grant_id, existingGrant.id);
      assert.equal(preview.grants[0]!.ticker, 'ACME');
      assert.equal(preview.grants[0]!.live_price_cents, 12500);
      assert.equal(preview.grants[0]!.vests.length, 3);

      // Verify preview did NOT write any file to pdfCache on disk
      assert.deepEqual(readdirSync(h.cacheDir), []);

      // Reject non-PDF magic bytes with 400
      const badForm = new FormData();
      badForm.append(
        'file',
        new Blob([Buffer.from('not a pdf')], { type: 'application/pdf' }),
        'fake.pdf',
      );
      const badPreviewRes = await h.client.post('/api/rsu/import-vesting-pdf/preview', {
        headers: { 'X-CSRF-Token': h.csrfToken },
        body: badForm,
      });
      assert.equal(badPreviewRes.status, 400);

      // 4. Test POST /api/rsu/import-vesting-pdf/preview-document
      const storedDoc = await h.db.upsertDocument({
        sha256: 'b'.repeat(64),
        original_filename: 'shareworks_summary.pdf',
        cache_filename: `${'b'.repeat(32)}.pdf`,
        size_bytes: 2048,
        tax_year: 2026,
        source: 'ui_upload',
      });
      await h.db.saveExtraction(
        storedDoc.id,
        [
          {
            page_number: 1,
            raw_text: [
              'Alice Example Account Summary',
              'Summary Period: 01-Jan-2026 to 20-Dec-2026',
              'RSU',
              'Grant Reason Grant Date Grant No. Granted Released Vested Unvested Cancelled Unvested Value',
              'Equity Refresh 03-Mar-2025 G2025-A 200 100 0 100 0 $12,000.00',
            ].join('\n'),
            tables_json: [],
          },
        ],
        'extracted',
        1,
        240,
      );

      const previewDocRes = await h.client.post('/api/rsu/import-vesting-pdf/preview-document', {
        headers: { 'X-CSRF-Token': h.csrfToken },
        json: { document_id: storedDoc.id },
      });
      assert.equal(previewDocRes.status, 200, previewDocRes.rawText);
      const previewDoc = await previewDocRes.json<RsuVestingPdfPreviewResponse>();
      assert.equal(previewDoc.format_detected, 'account_summary');
      assert.equal(previewDoc.grants.length, 1);
      assert.equal(previewDoc.grants[0]!.existing_grant_id, existingGrant.id);
      assert.equal(previewDoc.grants[0]!.live_price_cents, 12500);
      assert.equal(previewDoc.grants[0]!.implied_price_cents, 12000);

      // Invalid document_id rejected with 400
      const badDocRes = await h.client.post('/api/rsu/import-vesting-pdf/preview-document', {
        headers: { 'X-CSRF-Token': h.csrfToken },
        json: { document_id: 'not-a-uuid' },
      });
      assert.equal(badDocRes.status, 400);

      // 5. Confirm import including colliding vested date (2027-01-16) + 2 future projected vests
      const confirmRes = await h.client.post('/api/rsu/import-vesting-pdf/confirm', {
        headers: { 'X-CSRF-Token': h.csrfToken },
        json: {
          grants: [
            {
              grant_label: 'G2025-A',
              grant_date: '2025-03-03',
              owner: 'user',
              ticker: 'ACME',
              assumed_share_price_cents: 12500,
              vests: [
                { vest_date: '2027-01-16', shares: '99' }, // collides with existing vested row!
                { vest_date: '2027-04-16', shares: '25' },
                { vest_date: '2027-07-16', shares: '25' },
              ],
            },
          ],
        },
      });
      assert.equal(confirmRes.status, 200, confirmRes.rawText);
      const confirmBody = await confirmRes.json<RsuVestingPdfConfirmResponse>();
      assert.equal(confirmBody.imported_grants_count, 1);
      assert.equal(confirmBody.imported_vests_count, 2);
      assert.equal(confirmBody.skipped_vested_count, 1);
      assert.equal(confirmBody.total_unvested_shares, '50');

      // Verify existing CA/NY workday allocation & notes were preserved
      const reloadedGrant = await h.db.getRsuGrant(existingGrant.id);
      assert.ok(reloadedGrant);
      assert.equal(reloadedGrant.ny_workdays, 60);
      assert.equal(reloadedGrant.total_workdays, 240);
      assert.equal(reloadedGrant.ca_allocation_pct, '75');
      assert.equal(reloadedGrant.ny_allocation_pct, '25');
      assert.equal(reloadedGrant.notes, 'Keep my NY workday allocation');

      // Verify existing reconciled vested row on 2027-01-16 was NOT overwritten
      const allVests = await h.db.listRsuVests(existingGrant.id);
      const janVest = allVests.find((v) => v.vest_date === '2027-01-16')!;
      assert.equal(janVest.status, 'vested');
      assert.equal(janVest.shares, '25');
      assert.equal(janVest.actual_fmv_cents, 11000);
      assert.equal(janVest.total_taxes_cents, 100_000);

      // 6. Verify Wealth Projection now projects the 2 imported future vests (50 shares @ $125)
      const projAfterRes = await h.client.get('/api/wealth/projection');
      assert.equal(projAfterRes.status, 200);
      const projAfter = await projAfterRes.json<WealthProjectionResponse>();
      assert.ok(projAfter.starting.unvested_rsu_after_tax_cents > 0);
      assert.equal(projAfter.rsu_schedule_base[0]!.shares_count, '50');
      assert.equal(projAfter.rsu_schedule_base[0]!.gross_cents, 625_000);
    } finally {
      await h.close();
    }
  });
});
