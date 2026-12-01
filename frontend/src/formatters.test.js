import assert from 'node:assert/strict';
import test from 'node:test';

import { buildTaxEngineYearOptions, buildTaxYearOptions } from './formatters.js';

test('tax dashboard year options only include tax-engine-supported years', () => {
  const years = buildTaxEngineYearOptions(2024);

  assert.ok(years.includes(2025));
  assert.ok(years.every((year) => year >= 2025 && year <= 2099));
  assert.ok(!years.includes(2024));
});

test('tax dashboard year options preserve a supported future selection', () => {
  const years = buildTaxEngineYearOptions(2035);

  assert.ok(years.includes(2035));
  assert.deepEqual(
    years,
    [...years].sort((a, b) => b - a),
  );
});

test('generic document year options still preserve pre-2025 tax documents', () => {
  const years = buildTaxYearOptions(2024);

  assert.ok(years.includes(2024));
});
