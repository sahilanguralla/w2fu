import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolvePrimaryDataSource } from '@w2fu/shared';

describe('resolvePrimaryDataSource', () => {
  it('returns snaptrade when snaptrade_first and both snaptrade and simplefin are linked', () => {
    const result = resolvePrimaryDataSource(
      { source_kind: 'simplefin', balance_source_priority: 'snaptrade_first' },
      ['simplefin', 'snaptrade'],
      { hasWealthData: true },
    );
    assert.equal(result, 'snaptrade');
  });

  it('returns simplefin when simplefin_first and both snaptrade and simplefin are linked', () => {
    const result = resolvePrimaryDataSource(
      { source_kind: 'snaptrade', balance_source_priority: 'simplefin_first' },
      ['simplefin', 'snaptrade'],
      { hasWealthData: true },
    );
    assert.equal(result, 'simplefin');
  });

  it('falls back to the other linked provider when preferred provider is not linked', () => {
    assert.equal(
      resolvePrimaryDataSource(
        { source_kind: 'simplefin', balance_source_priority: 'snaptrade_first' },
        ['simplefin'],
      ),
      'simplefin',
    );
    assert.equal(
      resolvePrimaryDataSource(
        { source_kind: 'snaptrade', balance_source_priority: 'simplefin_first' },
        ['snaptrade'],
      ),
      'snaptrade',
    );
  });

  it('returns manual when priority is manual_only even if providers are linked', () => {
    assert.equal(
      resolvePrimaryDataSource(
        { source_kind: 'snaptrade', balance_source_priority: 'manual_only' },
        ['snaptrade', 'simplefin'],
        { hasWealthData: true },
      ),
      'manual',
    );
  });

  it('returns document for pure tax-document accounts with no linked providers and no wealth data', () => {
    assert.equal(
      resolvePrimaryDataSource(
        { source_kind: 'document', balance_source_priority: 'snaptrade_first' },
        [],
        { hasWealthData: false },
      ),
      'document',
    );
    assert.equal(
      resolvePrimaryDataSource(
        { source_kind: 'document', balance_source_priority: 'manual_only' },
        [],
        { hasWealthData: false },
      ),
      'document',
    );
  });

  it('returns manual for document-origin accounts once manual wealth data exists', () => {
    assert.equal(
      resolvePrimaryDataSource(
        { source_kind: 'document', balance_source_priority: 'manual_only' },
        [],
        { hasWealthData: true },
      ),
      'manual',
    );
  });

  it('returns manual when no provider is linked on a manual or disconnected provider account', () => {
    assert.equal(
      resolvePrimaryDataSource(
        { source_kind: 'manual', balance_source_priority: 'snaptrade_first' },
        [],
        { hasWealthData: false },
      ),
      'manual',
    );
    assert.equal(
      resolvePrimaryDataSource(
        { source_kind: 'simplefin', balance_source_priority: 'simplefin_first' },
        [],
        { hasWealthData: true },
      ),
      'manual',
    );
  });
});
