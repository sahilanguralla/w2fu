import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAppRoutePath, parseAppRoute } from './router';

test('parseAppRoute resolves root and all Overview sub-tab URLs', () => {
  assert.deepEqual(parseAppRoute('/'), {
    tab: 'dashboard',
    overviewSubTab: 'summary',
    settingsSection: 'household',
    documentId: null,
  });
  assert.deepEqual(parseAppRoute('/overview'), {
    tab: 'dashboard',
    overviewSubTab: 'summary',
    settingsSection: 'household',
    documentId: null,
  });
  assert.equal(parseAppRoute('/overview/quarterly').overviewSubTab, 'quarterly');
  assert.equal(parseAppRoute('/overview/waterfall/').overviewSubTab, 'waterfall');
  assert.equal(parseAppRoute('/overview/unknown').overviewSubTab, 'summary');
});

test('parseAppRoute resolves Documents, RSU, Planner, and Settings section URLs', () => {
  const docsRoot = parseAppRoute('/documents');
  assert.equal(docsRoot.tab, 'documents');
  assert.equal(docsRoot.documentId, null);

  const docsItem = parseAppRoute('/documents/550e8400-e29b-41d4-a716-446655440000');
  assert.equal(docsItem.tab, 'documents');
  assert.equal(docsItem.documentId, '550e8400-e29b-41d4-a716-446655440000');

  const docsUnsafe = parseAppRoute('/documents/..%2Fsecret');
  assert.equal(docsUnsafe.tab, 'documents');
  assert.equal(docsUnsafe.documentId, null);

  assert.equal(parseAppRoute('/rsu').tab, 'rsu');
  assert.equal(parseAppRoute('/planner').tab, 'planner');

  assert.equal(parseAppRoute('/settings').settingsSection, 'household');
  assert.equal(parseAppRoute('/settings/accounts').settingsSection, 'accounts');
  assert.equal(parseAppRoute('/settings/prior').settingsSection, 'prior');
  assert.equal(parseAppRoute('/settings/config').settingsSection, 'config');
  assert.equal(parseAppRoute('/settings/mappings').settingsSection, 'mappings');
  assert.equal(parseAppRoute('/settings/invalid').settingsSection, 'household');
});

test('buildAppRoutePath produces canonical URLs for every tab and sub-tab', () => {
  assert.equal(
    buildAppRoutePath({ tab: 'dashboard', overviewSubTab: 'summary' }),
    '/overview/summary',
  );
  assert.equal(
    buildAppRoutePath({ tab: 'dashboard', overviewSubTab: 'quarterly' }),
    '/overview/quarterly',
  );
  assert.equal(
    buildAppRoutePath({ tab: 'dashboard', overviewSubTab: 'waterfall' }),
    '/overview/waterfall',
  );
  assert.equal(buildAppRoutePath({ tab: 'documents' }), '/documents');
  assert.equal(buildAppRoutePath({ tab: 'documents', documentId: 'doc-1' }), '/documents/doc-1');
  assert.equal(buildAppRoutePath({ tab: 'rsu' }), '/rsu');
  assert.equal(buildAppRoutePath({ tab: 'planner' }), '/planner');
  assert.equal(
    buildAppRoutePath({ tab: 'settings', settingsSection: 'accounts' }),
    '/settings/accounts',
  );
  assert.equal(
    buildAppRoutePath({ tab: 'settings', settingsSection: 'mappings' }),
    '/settings/mappings',
  );
});
