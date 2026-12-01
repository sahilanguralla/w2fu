import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import pg from 'pg';
import { MIGRATIONS_DIR, PostgresDatabase } from '../src/db.js';
import { hashPassword } from '../src/security.js';

const RUN_PG = process.env['RUN_POSTGRES_TESTS'] === '1';

function withSearchPath(dsn: string, schemaName: string): string {
  const url = new URL(dsn);
  url.searchParams.set('options', `-csearch_path=${schemaName}`);
  return url.toString();
}

describe('PostgreSQL Live Integration Tests', () => {
  it(
    'applies all migrations idempotently, exercises least-privilege enforcement, and persists full lifecycle',
    { skip: RUN_PG ? false : 'Set RUN_POSTGRES_TESTS=1 to run live PostgreSQL tests' },
    async () => {
      const adminDsn =
        process.env['POSTGRES_ADMIN_DSN'] ??
        'postgresql://postgres:postgres@localhost:5432/tax_estimator';
      const appDsn =
        process.env['POSTGRES_APP_DSN'] ??
        'postgresql://tax_app:tax_app@localhost:5432/tax_estimator';
      const appUser = process.env['DATABASE_USER'] ?? 'tax_app';
      const schemaName = `test_tax_${randomBytes(6).toString('hex')}`;

      const adminClient = new pg.Client({ connectionString: adminDsn });
      await adminClient.connect();

      let db: PostgresDatabase | null = null;
      let appProbe: pg.Client | null = null;
      try {
        await adminClient.query(`CREATE SCHEMA ${schemaName}`);
        await adminClient.query(`GRANT USAGE ON SCHEMA ${schemaName} TO ${appUser}`);
        await adminClient.query(`SET search_path TO ${schemaName}`);

        const migrationFiles = readdirSync(MIGRATIONS_DIR)
          .filter((name) => name.endsWith('.sql'))
          .sort();
        assert.ok(migrationFiles.length >= 3);

        for (const fname of migrationFiles) {
          const sql = readFileSync(path.join(MIGRATIONS_DIR, fname), 'utf8');
          await adminClient.query(sql);
          // Second pass confirms idempotency
          await adminClient.query(sql);
        }

        await adminClient.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schemaName} TO ${appUser}`,
        );
        await adminClient.query(
          `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schemaName} TO ${appUser}`,
        );

        const scopedAppDsn = withSearchPath(appDsn, schemaName);
        db = new PostgresDatabase(scopedAppDsn);
        await db.open();

        // Admin user + session roundtrip
        const pwHash = await hashPassword('PostgresTestPass!2026');
        const user = await db.ensureAdminUser('pg_admin', pwHash);
        assert.equal(user.username, 'pg_admin');

        const tokenHash = randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 3600_000);
        await db.createSession(user.id, tokenHash, 'csrf-pg-test', expiresAt);
        const active = await db.getSessionByTokenHash(tokenHash);
        assert.ok(active);
        assert.equal(active.username, 'pg_admin');
        await db.deleteUserSessions(user.id);
        assert.equal(await db.getSessionByTokenHash(tokenHash), null);

        // Document + pages + parse line item + override audit roundtrip
        const doc = await db.upsertDocument({
          source: 'nextcloud',
          nextcloud_path: '/Taxes/2026/pg_w2.pdf',
          folder_path: '/Taxes/2026',
          original_filename: 'pg_w2.pdf',
          tax_year: 2026,
          sha256: 'd'.repeat(64),
          size_bytes: 512,
          nextcloud_etag: '"pg1"',
          extraction_status: 'extracted',
          cache_filename: 'd'.repeat(64) + '.pdf',
          status: 'active',
        });
        await db.saveExtraction(
          doc.id,
          [{ page_number: 1, raw_text: 'Form W-2 Wages', tables_json: [] }],
          'extracted',
          1,
          14,
        );
        await db.saveDocumentParse(doc.id, {
          docOwner: 'user',
          docCategory: 'w2',
          institution: 'Acme Corp',
          parserName: 'w2_and_returns',
          parserVersion: '1.0',
          parseStatus: 'parsed',
          parseMetadataJson: {},
        });
        await db.replaceDocumentLineItems(doc.id, [
          {
            tax_year: 2026,
            page_number: 1,
            category: 'w2_wages',
            label: 'Wages',
            amount_cents: 10_000_000,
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

        const items = await db.listLineItems({ documentId: doc.id });
        assert.equal(items.length, 1);
        const overridden = await db.overrideLineItem(items[0]!.id, {
          userId: user.id,
          amountCents: 10_500_000,
          reason: 'Postgres test adjustment',
        });
        assert.equal(overridden?.amount_cents, 10_500_000);

        // Least privilege checks on app user
        appProbe = new pg.Client({ connectionString: scopedAppDsn });
        await appProbe.connect();
        await assert.rejects(
          () => appProbe!.query('DROP TABLE documents'),
          (err: unknown) =>
            typeof err === 'object' && err !== null && (err as { code?: string }).code === '42501',
        );
        await assert.rejects(
          () => appProbe!.query('CREATE TABLE should_fail (id int)'),
          (err: unknown) =>
            typeof err === 'object' && err !== null && (err as { code?: string }).code === '42501',
        );
      } finally {
        if (appProbe) await appProbe.end();
        if (db) await db.close();
        await adminClient.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
        await adminClient.end();
      }
    },
  );
});
