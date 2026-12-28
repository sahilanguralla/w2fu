import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { NextcloudWebDavClient } from '../src/nextcloud-client.js';
import { SafePdfCache } from '../src/pdf-inspector.js';
import { hashPassword } from '../src/security.js';
import { SyncService } from '../src/sync-service.js';
import { createApp } from '../src/webapp.js';
import { FakeDatabase } from './helpers/fake-db.js';
import { TestClient } from './helpers/test-server.js';

const SOURCE_ICON_SVG = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'web',
  'public',
  'icon.svg',
);

describe('static SVG icon and favicon serving', () => {
  it('serves /static/icon.svg as image/svg+xml with nosniff and keeps /favicon.ico 204', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'w2fu-icon-test-'));
    const cacheDir = path.join(dir, 'cache');
    const staticRoot = path.join(dir, 'dist');
    const staticSubdir = path.join(staticRoot, 'static');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(staticSubdir, { recursive: true });
    copyFileSync(SOURCE_ICON_SVG, path.join(staticSubdir, 'icon.svg'));

    const db = new FakeDatabase();
    await db.ensureAdminUser('admin', await hashPassword('StrongAdminPassword!123'));

    const config = loadConfig({
      DATABASE_HOST: 'localhost',
      DATABASE_USER: 'app',
      DATABASE_NAME: 'tax_estimator',
      DATABASE_PASSWORD: 'dbsecret',
      NEXTCLOUD_URL: 'https://nc.example.com',
      NEXTCLOUD_USERNAME: 'alice',
      NEXTCLOUD_APP_PASSWORD: 'super-secret-nextcloud-token-xyz',
      APP_ADMIN_USERNAME: 'admin',
      APP_ADMIN_PASSWORD: 'StrongAdminPassword!123',
      APP_ORIGIN: 'http://127.0.0.1:8080',
      SECURE_COOKIES: '0',
      ALLOW_INSECURE_TEST_COOKIES: '1',
      CACHE_DIR: cacheDir,
    });

    const pdfCache = new SafePdfCache(cacheDir);
    const nextcloudClient = new NextcloudWebDavClient(
      config.nextcloudUrl,
      config.nextcloudUsername,
      config.nextcloudAppPassword,
      config.nextcloudTaxPath,
    );
    const syncService = new SyncService(db, nextcloudClient, pdfCache, {
      nextcloudAppPasswordForRedaction: config.nextcloudAppPassword,
    });
    const instance = createApp({
      config,
      db,
      syncService,
      pdfCache,
      nextcloudClient,
      staticDir: staticRoot,
      startBackgroundSync: false,
      logError: () => {},
    });

    const client = await TestClient.create(instance.app);
    try {
      const iconRes = await client.get('/static/icon.svg');
      assert.equal(iconRes.status, 200);
      assert.equal(iconRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
      assert.equal(iconRes.headers.get('x-content-type-options'), 'nosniff');
      const svgBody = await iconRes.text();
      assert.ok(svgBody.includes('viewBox="0 0 64 64"'));

      const favRes = await client.get('/favicon.ico');
      assert.equal(favRes.status, 204);
    } finally {
      await client.close();
      await instance.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
