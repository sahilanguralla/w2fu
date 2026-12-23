import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkFileContents,
  findConflictMarkers,
  isBlockedPath,
} from '../../../scripts/repo-checks.js';

describe('Repo Safety Checks', () => {
  it('blocks sensitive paths while permitting .env.example', () => {
    assert.ok(isBlockedPath('.env'));
    assert.ok(isBlockedPath('.env.local'));
    assert.equal(isBlockedPath('.env.example'), null);
    assert.ok(isBlockedPath('certs/server.pem'));
    assert.ok(isBlockedPath('keys/prod.key'));
    assert.ok(isBlockedPath('ssh/id_rsa'));
    assert.ok(isBlockedPath('ssh/id_ed25519'));
    assert.ok(isBlockedPath('data/cache/file.pdf'));
    assert.equal(isBlockedPath('src/webapp.ts'), null);
  });

  it('detects merge conflict markers', () => {
    const content = [
      'const a = 1;',
      '<<<<<<< HEAD',
      'const b = 2;',
      '=======',
      'const b = 3;',
      '>>>>>>> branch',
    ].join('\n');
    assert.deepEqual(findConflictMarkers(content), [2, 4, 6]);
    const errs = checkFileContents('src/sample.ts', Buffer.from(content, 'utf8'));
    assert.ok(errs.some((e) => e.includes('merge conflict marker')));
  });

  it('detects secret patterns without false positives on binary files or clean code', () => {
    const fakeAws = ['AKIA', '1234567890ABCDEF'].join('');
    const fakeGh = ['ghp_', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('');
    const fakePem = ['-----BEGIN ', 'PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----'].join('');

    assert.ok(
      checkFileContents('src/a.ts', Buffer.from(`const k = "${fakeAws}";\n`, 'utf8')).some((e) =>
        e.includes('AWS access key'),
      ),
    );
    assert.ok(
      checkFileContents('src/b.ts', Buffer.from(`const t = "${fakeGh}";\n`, 'utf8')).some((e) =>
        e.includes('GitHub token'),
      ),
    );
    assert.ok(
      checkFileContents('src/c.txt', Buffer.from(fakePem, 'utf8')).some((e) =>
        e.includes('private key block'),
      ),
    );
    // Binary NUL buffer is skipped cleanly
    assert.deepEqual(checkFileContents('fixtures/bin.dat', Buffer.from([0x00, 0x01, 0x02])), []);
  });

  it('validates JSON and JS/TS syntax and invalid UTF-8', () => {
    assert.ok(
      checkFileContents('bad.json', Buffer.from('{bad json}', 'utf8')).some((e) =>
        e.includes('invalid JSON'),
      ),
    );
    assert.deepEqual(checkFileContents('good.json', Buffer.from('{"ok":true}\n', 'utf8')), []);

    assert.ok(
      checkFileContents('bad.ts', Buffer.from('export const x: = ;', 'utf8')).some((e) =>
        e.includes('syntax error'),
      ),
    );
    assert.deepEqual(
      checkFileContents('good.ts', Buffer.from('export const x: number = 1;\n', 'utf8')),
      [],
    );
    assert.ok(
      checkFileContents('invalid_utf8.txt', Buffer.from([0xff, 0xfe, 0xfd])).some((e) =>
        e.includes('invalid UTF-8'),
      ),
    );
  });
});
