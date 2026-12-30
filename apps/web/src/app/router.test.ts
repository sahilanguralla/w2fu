import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAppRoutePath, parseAppRoute } from './router';

test('parseAppRoute resolves root and all Overview sub-tab URLs', () => {
  assert.deepEqual(parseAppRoute('/'), {
    tab: 'dashboard',
    overviewSubTab: 'summary',
    wealthSubTab: 'overview',
    settingsSection: 'household',
    documentId: null,
    wealthAccountId: null,
  });
  assert.deepEqual(parseAppRoute('/overview'), {
    tab: 'dashboard',
    overviewSubTab: 'summary',
    wealthSubTab: 'overview',
    settingsSection: 'household',
    documentId: null,
    wealthAccountId: null,
  });
  assert.equal(parseAppRoute('/overview/quarterly').overviewSubTab, 'quarterly');
  assert.equal(parseAppRoute('/overview/waterfall/').overviewSubTab, 'waterfall');
  assert.equal(parseAppRoute('/overview/unknown').overviewSubTab, 'summary');
});

test('parseAppRoute resolves Documents, Wealth, RSU, Planner, and Settings section URLs', () => {
  const docsRoot = parseAppRoute('/documents');
  assert.equal(docsRoot.tab, 'documents');
  assert.equal(docsRoot.documentId, null);

  const docsItem = parseAppRoute('/documents/550e8400-e29b-41d4-a716-446655440000');
  assert.equal(docsItem.tab, 'documents');
  assert.equal(docsItem.documentId, '550e8400-e29b-41d4-a716-446655440000');

  const docsUnsafe = parseAppRoute('/documents/..%2Fsecret');
  assert.equal(docsUnsafe.tab, 'documents');
  assert.equal(docsUnsafe.documentId, null);

  const wealthRoot = parseAppRoute('/wealth');
  assert.deepEqual(wealthRoot, {
    tab: 'wealth',
    overviewSubTab: 'summary',
    wealthSubTab: 'overview',
    settingsSection: 'household',
    documentId: null,
    wealthAccountId: null,
  });

  const wealthProjection = parseAppRoute('/wealth/projection');
  assert.deepEqual(wealthProjection, {
    tab: 'wealth',
    overviewSubTab: 'summary',
    wealthSubTab: 'projection',
    settingsSection: 'household',
    documentId: null,
    wealthAccountId: null,
  });
  assert.equal(parseAppRoute('/wealth/projection/').wealthSubTab, 'projection');

  const wealthAcct = parseAppRoute('/wealth/accounts/42');
  assert.equal(wealthAcct.tab, 'wealth');
  assert.equal(wealthAcct.wealthAccountId, 42);

  const wealthAcctTrailing = parseAppRoute('/wealth/accounts/7/');
  assert.equal(wealthAcctTrailing.tab, 'wealth');
  assert.equal(wealthAcctTrailing.wealthAccountId, 7);

  for (const invalidPath of [
    '/wealth/accounts/abc',
    '/wealth/accounts/0',
    '/wealth/accounts/-3',
    '/wealth/accounts/12.5',
    '/wealth/accounts/42abc',
    '/wealth/accounts/99999999999999999999',
    '/wealth/accounts',
    '/wealth/unknown',
  ]) {
    const parsed = parseAppRoute(invalidPath);
    assert.equal(parsed.tab, 'wealth', `Expected wealth tab for ${invalidPath}`);
    assert.equal(parsed.wealthAccountId, null, `Expected null accountId for ${invalidPath}`);
  }

  assert.equal(parseAppRoute('/rsu').tab, 'rsu');
  assert.equal(parseAppRoute('/planner').tab, 'planner');

  assert.equal(parseAppRoute('/settings').settingsSection, 'household');
  assert.equal(parseAppRoute('/settings/accounts').settingsSection, 'accounts');
  assert.equal(parseAppRoute('/settings/prior').settingsSection, 'prior');
  assert.equal(parseAppRoute('/settings/config').settingsSection, 'config');
  assert.equal(parseAppRoute('/settings/mappings').settingsSection, 'mappings');
  assert.equal(parseAppRoute('/settings/integrations').settingsSection, 'integrations');
  assert.equal(parseAppRoute('/settings/connections').settingsSection, 'integrations');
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
  assert.equal(buildAppRoutePath({ tab: 'wealth' }), '/wealth');
  assert.equal(
    buildAppRoutePath({ tab: 'wealth', wealthSubTab: 'projection' }),
    '/wealth/projection',
  );
  assert.equal(buildAppRoutePath({ tab: 'wealth', wealthAccountId: 42 }), '/wealth/accounts/42');
  assert.equal(buildAppRoutePath({ tab: 'wealth', wealthAccountId: 0 }), '/wealth');
  assert.equal(buildAppRoutePath({ tab: 'wealth', wealthAccountId: -1 }), '/wealth');
  assert.equal(buildAppRoutePath({ tab: 'wealth', wealthAccountId: 3.14 }), '/wealth');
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
  assert.equal(
    buildAppRoutePath({ tab: 'settings', settingsSection: 'integrations' }),
    '/settings/integrations',
  );
});
