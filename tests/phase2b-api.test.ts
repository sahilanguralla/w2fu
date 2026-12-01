import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  TaxSummaryResponse,
  TaxWaterfallResponse,
  WithholdingPlanResponse,
} from '../shared/types.js';
import { loadConfig } from '../src/config.js';
import { NextcloudWebDavClient } from '../src/nextcloud-client.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import { SyncService } from '../src/sync-service.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { TestClient } from './helpers/test-server.js';

async function setupPhase2bApp() {
  const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-phase2b-'));
  const cacheDir = path.join(dir, 'cache');
  const staticDir = path.join(dir, 'static');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(path.join(staticDir, 'index.html'), '<html></html>', 'utf8');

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
  });

  const pdfCache = new SafePdfCache(cacheDir);
  const ncClient = new NextcloudWebDavClient(
    config.nextcloudUrl,
    config.nextcloudUsername,
    config.nextcloudAppPassword,
    config.nextcloudTaxPath,
  );
  const syncService = new SyncService(db, ncClient, pdfCache);
  const instance = createApp({
    config,
    db,
    syncService,
    pdfCache,
    nextcloudClient: ncClient,
    staticDir,
    startBackgroundSync: false,
  });
  const client = await TestClient.create(instance.app);

  const loginResp = await client.post('/api/auth/login', {
    json: { username: 'admin', password: adminPassword },
  });
  const { csrf_token: csrf } = await loginResp.json<{ csrf_token: string }>();

  return {
    dir,
    db,
    client,
    csrf,
    async close() {
      await client.close();
      await instance.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Phase 2B Tax Engine, RSU, Waterfall & Withholding API Tests', () => {
  it('rejects pre-2025 tax_year cleanly on tax summary and waterfall routes', async () => {
    const h = await setupPhase2bApp();
    try {
      for (const route of [
        '/api/tax/2024/summary',
        '/api/tax/2024/waterfall',
        '/api/tax/1999/summary',
      ]) {
        const resp = await h.client.get(route);
        assert.equal(resp.status, 400);
        const body = await resp.json<{ error: string }>();
        assert.match(body.error, /2025/);
      }
      assert.equal((await h.client.get('/api/tax/notayear/summary')).status, 400);
    } finally {
      await h.close();
    }
  });

  it('computes 2025 1099-B capital loss carryforward, 2026 summary, waterfall, RSU grants/vests, and withholding plan end-to-end', async () => {
    const h = await setupPhase2bApp();
    try {
      // Seed 2025 1099-B net loss (-$10,000 LT loss) + W-2 wages
      const doc2025 = await h.db.upsertDocument({
        source: 'nextcloud',
        nextcloud_path: '/Taxes/2025/1099b.pdf',
        folder_path: '/Taxes/2025',
        original_filename: '1099b.pdf',
        tax_year: 2025,
        sha256: 'a'.repeat(64),
        size_bytes: 100,
        nextcloud_etag: '"e2025"',
        extraction_status: 'extracted',
        cache_filename: 'a'.repeat(64) + '.pdf',
        status: 'active',
      });
      await h.db.saveDocumentParse(doc2025.id, {
        docOwner: 'joint',
        docCategory: 'form_1099_b',
        institution: 'Fidelity',
        parserName: 'forms_1099',
        parserVersion: '1.0',
        parseStatus: 'parsed',
        parseMetadataJson: {},
      });
      await h.db.replaceDocumentLineItems(doc2025.id, [
        {
          tax_year: 2025,
          page_number: 1,
          category: 'cap_gain_long_term',
          label: 'Long Term Loss',
          amount_cents: -1_000_000,
          owner: 'joint',
          jurisdiction: 'federal',
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: false,
          amount_scope: 'annual',
          parser_tier: 'tier1_deterministic',
          confidence_status: 'confirmed',
        },
        {
          tax_year: 2025,
          page_number: 1,
          category: 'w2_box1_wages',
          label: 'W2 Wages',
          amount_cents: 12_000_000,
          owner: 'user',
          jurisdiction: 'federal',
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: true,
          amount_scope: 'annual',
          parser_tier: 'tier1_deterministic',
          confidence_status: 'confirmed',
        },
      ]);

      const sum2025Resp = await h.client.get('/api/tax/2025/summary');
      assert.equal(sum2025Resp.status, 200);
      const sum2025 = await sum2025Resp.json<TaxSummaryResponse>();
      assert.equal(sum2025.tax_year, 2025);
      assert.equal(sum2025.annual.federal.net_cap_gain_in_agi_cents, -300_000);
      assert.equal(sum2025.annual.federal.remaining_cap_loss_carryforward_cents, 700_000);

      // Persist prior-year 2025 return (safe harbor + loss carryforward) and custom 2026 config
      const pyResp = await h.client.post('/api/prior-year/2025', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {
          fed_agi_cents: 25_000_000,
          fed_total_tax_cents: 5_000_000,
          ca_agi_cents: 25_000_000,
          ca_total_tax_cents: 2_000_000,
          fed_cap_loss_carryforward_cents: 700_000,
          ca_cap_loss_carryforward_cents: 700_000,
        },
      });
      assert.equal(pyResp.status, 200);
      assert.equal((await h.client.get('/api/prior-year/2025')).status, 200);

      const defaultCfgResp = await h.client.get('/api/tax-configs/2026');
      assert.equal(defaultCfgResp.status, 200);
      const { config: cfg2026 } = await defaultCfgResp.json<{ config: Record<string, unknown> }>();

      const saveCfgResp = await h.client.post('/api/tax-configs/2026', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: { config: cfg2026 },
      });
      assert.equal(saveCfgResp.status, 200);

      // Seed 2026 W-2 income + withholding
      const doc2026 = await h.db.upsertDocument({
        source: 'nextcloud',
        nextcloud_path: '/Taxes/2026/w2.pdf',
        folder_path: '/Taxes/2026',
        original_filename: 'w2.pdf',
        tax_year: 2026,
        sha256: 'b'.repeat(64),
        size_bytes: 100,
        nextcloud_etag: '"e2026"',
        extraction_status: 'extracted',
        cache_filename: 'b'.repeat(64) + '.pdf',
        status: 'active',
      });
      await h.db.saveDocumentParse(doc2026.id, {
        docOwner: 'user',
        docCategory: 'w2',
        institution: 'Acme Corp',
        parserName: 'w2_and_returns',
        parserVersion: '1.0',
        parseStatus: 'parsed',
        parseMetadataJson: {},
      });
      await h.db.replaceDocumentLineItems(doc2026.id, [
        {
          tax_year: 2026,
          page_number: 1,
          category: 'w2_box1_wages',
          label: 'Box 1 Wages',
          amount_cents: 20_000_000,
          owner: 'user',
          jurisdiction: 'federal',
          taxable_fed: true,
          taxable_ca: true,
          taxable_ny: false,
          taxable_fica: true,
          amount_scope: 'annual',
          parser_tier: 'tier1_deterministic',
          confidence_status: 'confirmed',
        },
        {
          tax_year: 2026,
          page_number: 1,
          category: 'withholding_fed',
          label: 'Federal Withholding',
          amount_cents: 3_000_000,
          owner: 'user',
          jurisdiction: 'federal',
          amount_scope: 'annual',
          parser_tier: 'tier1_deterministic',
          confidence_status: 'confirmed',
        },
        {
          tax_year: 2026,
          page_number: 1,
          category: 'withholding_ca',
          label: 'California Withholding',
          amount_cents: 1_200_000,
          owner: 'user',
          jurisdiction: 'california',
          amount_scope: 'annual',
          parser_tier: 'tier1_deterministic',
          confidence_status: 'confirmed',
        },
      ]);

      // Estimated payment create/list/delete cycle
      const estResp = await h.client.post('/api/estimated-payments', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {
          tax_year: 2026,
          jurisdiction: 'federal',
          payment_date: '2026-04-15',
          amount_cents: 500_000,
          quarter: 1,
          notes: 'Q1 ES',
        },
      });
      assert.equal(estResp.status, 200);
      const { estimated_payment: est } = await estResp.json<{
        estimated_payment: { id: number; amount_cents: number };
      }>();
      assert.equal(est.amount_cents, 500_000);

      const estListResp = await h.client.get('/api/estimated-payments/2026');
      assert.equal(estListResp.status, 200);
      const estList = await estListResp.json<{ estimated_payments: Array<{ id: number }> }>();
      assert.equal(estList.estimated_payments.length, 1);

      // RSU grant (40 / 200 NY workdays => 0.2 NY) + projected vest in 2026
      const grantResp = await h.client.post('/api/rsu/grants', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {
          grant_label: 'GRANT-2024-A',
          owner: 'user',
          grant_date: '2024-02-01',
          ticker: 'ACME',
          total_shares: '400',
          ny_workdays: 40,
          total_workdays: 200,
        },
      });
      assert.equal(grantResp.status, 200);
      const { grant } = await grantResp.json<{ grant: { id: number } }>();

      const vestResp = await h.client.post(`/api/rsu/grants/${grant.id}/vests`, {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {
          vest_date: '2026-11-15',
          shares: '100',
          status: 'projected',
        },
      });
      assert.equal(vestResp.status, 200);
      const { vest } = await vestResp.json<{ vest: { id: number } }>();

      const updVestResp = await h.client.post(`/api/rsu/vests/${vest.id}/update`, {
        headers: { 'X-CSRF-Token': h.csrf },
        json: { shares: '100' },
      });
      assert.equal(updVestResp.status, 200);

      const grantsListResp = await h.client.get('/api/rsu/grants');
      assert.equal(grantsListResp.status, 200);
      const grantsData = await grantsListResp.json<{
        grants: Array<{ effective_ny_pct: string; vests: unknown[] }>;
      }>();
      assert.equal(grantsData.grants[0]!.effective_ny_pct, '20');
      assert.equal(grantsData.grants[0]!.vests.length, 1);

      // Summary with scenario price + Schedule A/I + projected RSUs
      const sum2026Resp = await h.client.get(
        '/api/tax/2026/summary?scenario_price_cents=20000&schedule_ai=1&include_projected_rsus=1',
      );
      assert.equal(sum2026Resp.status, 200);
      const sum2026 = await sum2026Resp.json<TaxSummaryResponse>();
      assert.equal(sum2026.tax_year, 2026);
      assert.equal(sum2026.rsu_projection.projected_gross_cents, 2_000_000);
      assert.ok(sum2026.annual.federal.total_tax_cents > 0);
      assert.ok(sum2026.annual.new_york);
      assert.ok(sum2026.annual.new_york.total_tax_cents > 0);

      // Waterfall
      const wfResp = await h.client.get('/api/tax/2026/waterfall');
      assert.equal(wfResp.status, 200);
      const wf = await wfResp.json<TaxWaterfallResponse>();
      assert.equal(wf.tax_year, 2026);
      assert.ok(wf.stages.length > 0);

      // Withholding planner
      const planResp = await h.client.post('/api/withholding/plan', {
        headers: { 'X-CSRF-Token': h.csrf },
        json: {
          target_year: 2027,
          source_year: 2026,
          scenario_price_cents: 20000,
        },
      });
      assert.equal(planResp.status, 200);
      const plan = await planResp.json<WithholdingPlanResponse>();
      assert.equal(plan.target_year, 2027);
      assert.ok(plan.targets.safe_harbor);
      assert.ok(plan.targets.zero_april_balance);

      // Delete estimated payment
      const delEstResp = await h.client.post(`/api/estimated-payments/${est.id}/delete`, {
        headers: { 'X-CSRF-Token': h.csrf },
      });
      assert.equal(delEstResp.status, 200);
      const afterDel = await (
        await h.client.get('/api/estimated-payments/2026')
      ).json<{ estimated_payments: unknown[] }>();
      assert.equal(afterDel.estimated_payments.length, 0);
    } finally {
      await h.close();
    }
  });
});
