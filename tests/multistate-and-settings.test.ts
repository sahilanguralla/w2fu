import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { NextcloudClientPort } from '../shared/contracts.js';
import type { DocumentRecord, HouseholdSettings } from '../shared/types.js';
import { AutoFiler } from '../src/auto-filer.js';
import { loadConfig } from '../src/config.js';
import { NextcloudWebDavClient } from '../src/nextcloud-client.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import {
  DEFAULT_HOUSEHOLD_SETTINGS,
  getOwnerDisplayMap,
  resolveActiveStates,
  validateHouseholdSettingsPayload,
} from '../src/state-registry.js';
import { SyncService } from '../src/sync-service.js';
import { computeAnnualTaxes } from '../src/tax-engine.js';
import { getDefaultTaxConfig } from '../src/tax-tables.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { TestClient } from './helpers/test-server.js';

describe('Multi-State & Household Settings Tests', () => {
  it('validates and normalizes household settings payloads', () => {
    const validated = validateHouseholdSettingsPayload({
      owners: {
        user: { display_name: 'Alice', keywords: ['Alice', 'A. Smith'] },
        spouse: { display_name: 'Bob', keywords: ['Bob'] },
        joint: { display_name: 'Shared', keywords: ['Joint', 'Shared'] },
      },
      filing_status: 'mfj',
      state_settings: {
        mode: 'custom',
        resident_state: 'ca',
        non_resident_states: ['ny', 'wa', 'CA'],
        custom_state_configs: {
          WA: { name: 'Washington', flat_rate: '0', std_deduction_cents: 0 },
        },
      },
      nextcloud_tax_root: 'Taxes/Household/',
    });

    assert.equal(validated.owners.user.display_name, 'Alice');
    assert.equal(validated.state_settings.resident_state, 'CA');
    assert.deepEqual(validated.state_settings.non_resident_states, ['NY', 'WA']);
    assert.equal(validated.nextcloud_tax_root, '/Taxes/Household/');

    assert.throws(
      () =>
        validateHouseholdSettingsPayload({
          ...DEFAULT_HOUSEHOLD_SETTINGS,
          filing_status: 'head_of_household_invalid',
        }),
      /filing_status/i,
    );

    assert.throws(
      () =>
        validateHouseholdSettingsPayload({
          ...DEFAULT_HOUSEHOLD_SETTINGS,
          state_settings: {
            mode: 'custom',
            resident_state: 'ZZ',
            non_resident_states: [],
            custom_state_configs: {},
          },
        }),
      /Unknown/i,
    );
  });

  it('resolves active states in auto and manual modes', () => {
    const autoRes = resolveActiveStates({
      detectedStates: ['NY', 'WA'],
      stateSettings: {
        mode: 'auto',
        resident_state: 'CA',
        non_resident_states: [],
        custom_state_configs: {},
      },
    });
    assert.deepEqual(autoRes.active_states, ['CA', 'NY', 'WA']);
    assert.deepEqual(autoRes.detected_states, ['NY', 'WA']);

    const manualRes = resolveActiveStates({
      detectedStates: ['CA', 'NY', 'NJ'],
      stateSettings: {
        mode: 'custom',
        resident_state: 'CA',
        non_resident_states: ['OR'],
        custom_state_configs: {},
      },
    });
    assert.deepEqual(manualRes.active_states, ['CA', 'OR']);
  });

  it('AutoFiler uses custom household owner folder names', () => {
    const dummyNc: NextcloudClientPort = {
      username: 'u',
      taxPath: '/Taxes',
      async testConnection() {
        return {
          reachable: false,
          status: 'error',
          http_status: null,
          tax_path: '/Taxes',
          error: 'unused',
        };
      },
      async listPdfs() {
        return [];
      },
      async downloadPdf() {
        return Buffer.alloc(0);
      },
      async uploadPdf() {
        throw new Error('unused');
      },
      async movePdf() {
        throw new Error('unused');
      },
    };
    const db = new FakeDatabase();
    const filer = new AutoFiler(db, dummyNc);
    const ownerFolders = getOwnerDisplayMap({
      ...DEFAULT_HOUSEHOLD_SETTINGS,
      owners: {
        user: { display_name: 'Alice', keywords: [] },
        spouse: { display_name: 'Bob', keywords: [] },
        joint: { display_name: 'Family', keywords: [] },
      },
    });

    const doc: DocumentRecord = {
      id: '11111111-1111-1111-1111-111111111111',
      sha256: 'a'.repeat(64),
      nextcloud_path: '/Taxes/2026/Incoming/w2.pdf',
      nextcloud_etag: '"e1"',
      original_filename: 'w2.pdf',
      cache_filename: 'a.pdf',
      size_bytes: 100,
      tax_year: 2026,
      folder_path: '/Taxes/2026/Incoming',
      source: 'nextcloud',
      status: 'active',
      extraction_status: 'extracted',
      page_count: 1,
      text_char_count: 100,
      extraction_error: null,
      account_id: null,
      last_synced_at: null,
      doc_owner: 'user',
      doc_category: 'w2',
      institution: 'Acme',
      parser_name: 'w2_and_returns',
      parser_version: '1.0',
      parse_status: 'parsed',
      parse_metadata_json: { confidence: 0.99 },
      parsed_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const [subpath, action] = filer.buildTargetRelativeSubpath(doc, { ownerFolders });
    assert.equal(action, 'move');
    assert.ok(subpath.startsWith('2026/Alice/'));
  });

  it('TaxEngine computes additional configured state taxes alongside CA/NY', () => {
    const cfg = getDefaultTaxConfig(2026);
    const result = computeAnnualTaxes(
      {
        tax_year: 2026,
        user_fed_wages_cents: 20_000_000,
        user_ca_wages_cents: 20_000_000,
        ny_sourced_wages_cents: 0,
        active_states: ['CA', 'NY', 'WA'],
        resident_state: 'CA',
        custom_state_configs: {
          WA: { flat_rate: '0', std_deduction_cents: 0 },
        },
      },
      cfg,
    );

    assert.ok(result.states);
    assert.ok('WA' in result.states);
    assert.equal(result.states['WA']!.total_tax_cents, 0);
  });

  it('GET/POST /api/settings/household enforces auth/CSRF, validates input, and updates auto-filing previews', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-settings-'));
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

    try {
      assert.equal((await client.get('/api/settings/household')).status, 401);

      const loginResp = await client.post('/api/auth/login', {
        json: { username: 'admin', password: adminPassword },
      });
      const { csrf_token: csrf } = await loginResp.json<{ csrf_token: string }>();

      // Seed a parsed W-2 for 'spouse'
      const doc = await db.upsertDocument({
        source: 'nextcloud',
        nextcloud_path: '/Taxes/2026/Incoming/spouse_w2.pdf',
        folder_path: '/Taxes/2026/Incoming',
        original_filename: 'spouse_w2.pdf',
        tax_year: 2026,
        sha256: 'c'.repeat(64),
        size_bytes: 100,
        nextcloud_etag: '"e1"',
        extraction_status: 'extracted',
        cache_filename: 'c'.repeat(64) + '.pdf',
        status: 'active',
      });
      await db.saveDocumentParse(doc.id, {
        docOwner: 'spouse',
        docCategory: 'w2',
        institution: 'Beta Inc',
        parserName: 'w2_and_returns',
        parserVersion: '1.0',
        parseStatus: 'parsed',
        parseMetadataJson: { confidence: 0.98, detected_states: ['NJ'] },
      });

      // Missing CSRF rejected
      assert.equal(
        (await client.post('/api/settings/household', { json: DEFAULT_HOUSEHOLD_SETTINGS })).status,
        403,
      );

      // Invalid state rejected
      const badSettingsResp = await client.post('/api/settings/household', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          ...DEFAULT_HOUSEHOLD_SETTINGS,
          state_settings: {
            mode: 'custom',
            resident_state: 'INVALID_STATE',
            non_resident_states: [],
            custom_state_configs: {},
          },
        },
      });
      assert.equal(badSettingsResp.status, 400);

      // Save valid custom owner folder names & auto state mode
      const saveResp = await client.post('/api/settings/household', {
        headers: { 'X-CSRF-Token': csrf },
        json: {
          settings: {
            owners: {
              user: { display_name: 'Taylor', keywords: ['Taylor'] },
              spouse: { display_name: 'Jordan', keywords: ['Jordan'] },
              joint: { display_name: 'Household', keywords: ['Joint'] },
            },
            filing_status: 'mfj',
            state_settings: {
              mode: 'auto',
              resident_state: 'CA',
              non_resident_states: [],
              custom_state_configs: {},
            },
            nextcloud_tax_root: '/Taxes',
          },
        },
      });
      assert.equal(saveResp.status, 200);
      const savedData = await saveResp.json<{
        settings: HouseholdSettings;
        active_states: string[];
        detected_states: string[];
      }>();
      assert.equal(savedData.settings.owners.spouse.display_name, 'Jordan');
      assert.ok(savedData.detected_states.includes('NJ'));
      assert.ok(savedData.active_states.includes('NJ'));

      const getResp = await client.get('/api/settings/household');
      assert.equal(getResp.status, 200);
      const getData = await getResp.json<{ settings: HouseholdSettings }>();
      assert.equal(getData.settings.owners.spouse.display_name, 'Jordan');

      // Preview auto-filing reflects updated spouse folder name ('Jordan')
      const previewResp = await client.post('/api/auto-filing/preview', {
        headers: { 'X-CSRF-Token': csrf },
        json: { doc_ids: [doc.id] },
      });
      assert.equal(previewResp.status, 200);
      const previewData = await previewResp.json<{
        previews: Array<{ target_path: string; action: string }>;
      }>();
      assert.equal(previewData.previews[0]!.action, 'move');
      assert.ok(previewData.previews[0]!.target_path.includes('/2026/Jordan/'));
    } finally {
      await client.close();
      await instance.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
