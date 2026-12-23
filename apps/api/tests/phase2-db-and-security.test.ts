import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { NextcloudClientPort, SyncServicePort } from '@w2fu/shared';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { stripPiiForLlm } from '../src/security.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';

describe('Phase 2 DB and Security Tests', () => {
  it('migration 002 extends schema idempotently', () => {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, '002_phase2_schema.sql'), 'utf8');
    for (const token of [
      'credit_card',
      'plan_number',
      'doc_owner',
      'doc_category',
      'parse_status',
      'reconciliation_status',
      'source_metadata_json',
      'label_mappings',
      'line_item_overrides_audit',
      'nextcloud_move_log',
      'prior_year_returns',
      'ny_workdays',
      'total_workdays',
    ]) {
      assert.ok(sql.includes(token), `Missing token ${token} in 002_phase2_schema.sql`);
    }
  });

  it('loadConfig parses AUTO_FILE_ON_SYNC', () => {
    const baseEnv = {
      DATABASE_PASSWORD: 'strong-db-password',
      NEXTCLOUD_URL: 'https://nextcloud.example.com',
      NEXTCLOUD_USERNAME: 'w2fu',
      NEXTCLOUD_APP_PASSWORD: 'app-password',
      NEXTCLOUD_TAX_PATH: '/Taxes',
    };
    const cfgDefault = loadConfig(baseEnv);
    assert.equal(cfgDefault.autoFileOnSync, false);
    const cfgEnabled = loadConfig({ ...baseEnv, AUTO_FILE_ON_SYNC: 'true' });
    assert.equal(cfgEnabled.autoFileOnSync, true);
  });

  it('stripPiiForLlm redacts SSNs, alphanumeric accounts, emails, and addresses', () => {
    const raw =
      'Alice Example\n' +
      '123 Example Street, Apt 4\n' +
      'Springfield, CA 90001\n' +
      'SSN 123-45-6789 Tax ID XXX-XX-4321 SOC SEC NO 0001\n' +
      'Account No. Z00-112233 Account ACCT0001 Account Number: CS****1001\n' +
      'Direct Dep # 00-123456 BANK TRANSIT ****5555 Chase Account ******8888\n' +
      'Email: alice@example.com\n' +
      'Salary Pay 02/16/2026 - 02/28/2026 $5,200.00 Federal Withholding $845.10\n';

    const stripped = stripPiiForLlm(raw);
    for (const sensitive of [
      '123-45-6789',
      '4321',
      '0001',
      'Z00-112233',
      'ACCT0001',
      '1001',
      '123456',
      '5555',
      '8888',
      'alice@example.com',
      '123 Example',
      '90001',
    ]) {
      assert.ok(!stripped.includes(sensitive), `Sensitive token leaked: ${sensitive}`);
    }
    assert.ok(stripped.includes('Salary Pay'));
    assert.ok(stripped.includes('02/16/2026 - 02/28/2026'));
    assert.ok(stripped.includes('$5,200.00'));
    assert.ok(stripped.includes('$845.10'));
  });

  it('webapp shutdown stops background sync before closing db', async () => {
    const cacheDir = mkdtempSync(path.join(tmpdir(), 'w2fu-shutdown-'));
    try {
      const db = new FakeDatabase();
      const { events } = db;

      const syncService: SyncServicePort = {
        async syncFromNextcloud() {
          throw new Error('not called');
        },
        async uploadFromUi() {
          throw new Error('not called');
        },
        async reextractDocument() {
          throw new Error('not called');
        },
        runBackgroundLoop(_intervalSeconds: number, signal: AbortSignal) {
          return new Promise<void>((resolve) => {
            if (signal.aborted) {
              events.push('bg_sync_stopped');
              resolve();
              return;
            }
            signal.addEventListener(
              'abort',
              () => {
                events.push('bg_sync_stopped');
                resolve();
              },
              { once: true },
            );
          });
        },
      };

      const nextcloudClient: NextcloudClientPort = {
        username: 'nc-user',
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

      const cfg = loadConfig({
        DATABASE_HOST: 'localhost',
        DATABASE_USER: 'app',
        DATABASE_NAME: 'tax_estimator',
        DATABASE_PASSWORD: 'test-db-password',
        NEXTCLOUD_URL: 'https://nc.example.com',
        NEXTCLOUD_USERNAME: 'nc-user',
        NEXTCLOUD_APP_PASSWORD: 'nc-app-password',
        ALLOW_INSECURE_TEST_COOKIES: '1',
        APP_ORIGIN: 'http://127.0.0.1:8080',
        CACHE_DIR: cacheDir,
      });

      const instance = createApp({
        config: cfg,
        db,
        syncService,
        pdfCache: new SafePdfCache(cacheDir),
        nextcloudClient,
        startBackgroundSync: true,
      });

      await instance.shutdown();
      assert.deepEqual(events, ['bg_sync_stopped', 'db_closed']);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
