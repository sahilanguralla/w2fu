import assert from 'node:assert/strict';
import test from 'node:test';
import type { DocumentRecord, DocumentSeriesGroup } from '@w2fu/shared';
import {
  filterDocumentGroups,
  formatDocumentStatusBadge,
  formatSeriesDateSpan,
  formatSeriesTitle,
  resolveSelectionAfterRefresh,
} from './document-list-helpers';

function makeDoc(partial: Partial<DocumentRecord> & Pick<DocumentRecord, 'id'>): DocumentRecord {
  return {
    sha256: `sha-${partial.id}`,
    nextcloud_path: `/Taxes/2026/${partial.id}.pdf`,
    nextcloud_etag: '"e"',
    original_filename: `${partial.id}.pdf`,
    cache_filename: `${partial.id}.pdf`,
    size_bytes: 1024,
    tax_year: 2026,
    folder_path: '/2026',
    source: 'nextcloud',
    status: 'active',
    extraction_status: 'extracted',
    page_count: 1,
    text_char_count: 100,
    extraction_error: null,
    account_id: null,
    last_synced_at: null,
    doc_owner: 'user',
    doc_category: 'payslip',
    institution: 'Workday',
    parser_name: 'workday_payslip',
    parser_version: '1.0',
    parse_status: 'parsed',
    parse_metadata_json: {},
    parsed_at: '2026-01-15T00:00:00Z',
    duplicate_of_document_id: null,
    created_at: '2026-01-15T00:00:00Z',
    updated_at: '2026-01-15T00:00:00Z',
    ...partial,
  };
}

function makeGroup(partial: Partial<DocumentSeriesGroup>): DocumentSeriesGroup {
  return {
    series_key: 'payslip|user|workday',
    doc_category: 'payslip',
    category_label: 'Payslips',
    doc_owner: 'user',
    institution: 'Workday',
    tax_years: [2026],
    has_unassigned_year: false,
    cadence: 'semi_monthly',
    active_count: 1,
    archived_count: 0,
    needs_confirmation_count: 0,
    error_count: 0,
    missing_count: 1,
    ignored_missing_count: 0,
    earliest_period: 'Jan 1–15, 2026',
    latest_period: 'Feb 1–15, 2026',
    totals: {
      gross_income_cents: 1_000_000,
      federal_withheld_cents: 250_000,
      state_withheld_cents: 100_000,
      payroll_tax_withheld_cents: 50_000,
      investment_income_cents: 0,
      latest_balance_cents: null,
      period_activity_cents: null,
      period_activity_label: null,
      superseded_by: null,
      is_non_taxable_wrapper: false,
      active_line_items_count: 4,
      superseded_line_items_count: 0,
    },
    year_coverages: [],
    documents: [
      {
        document: makeDoc({ id: 'doc-1', original_filename: 'Workday_2026_02_15.pdf' }),
        period_label: 'Feb 1–15, 2026',
        period_sort_key: '2026-02-15',
        period_keys: ['2026-02-H1'],
        line_items_count: 4,
        needs_confirmation_count: 0,
      },
    ],
    ...partial,
  };
}

test('formatDocumentStatusBadge distinguishes all four DocumentStatus values', () => {
  assert.deepEqual(formatDocumentStatusBadge('active'), { label: 'Active', color: 'success' });
  assert.deepEqual(formatDocumentStatusBadge('archived_user'), {
    label: 'Archived',
    color: 'default',
  });
  assert.deepEqual(formatDocumentStatusBadge('archived_duplicate'), {
    label: 'Duplicate Archived',
    color: 'warning',
  });
  assert.deepEqual(formatDocumentStatusBadge('archived_missing_in_nextcloud'), {
    label: 'Missing in Nextcloud',
    color: 'default',
  });
});

test('formatSeriesTitle and formatSeriesDateSpan produce concise labels', () => {
  const g1 = makeGroup({ category_label: 'Payslips', institution: 'Workday' });
  assert.equal(formatSeriesTitle(g1), 'Payslips · Workday');
  assert.equal(formatSeriesDateSpan(g1), 'Jan 1–15, 2026 – Feb 1–15, 2026');

  const g2 = makeGroup({
    category_label: 'W-2',
    institution: null,
    earliest_period: '2025',
    latest_period: '2025',
  });
  assert.equal(formatSeriesTitle(g2), 'W-2');
  assert.equal(formatSeriesDateSpan(g2), '2025');
});

test('filterDocumentGroups matches series title, institution, filename, folder, or period label', () => {
  const g1 = makeGroup({
    series_key: 'payslip|user|workday',
    category_label: 'Payslips',
    institution: 'Workday',
    documents: [
      {
        document: makeDoc({ id: 'd1', original_filename: 'Workday_Jan.pdf' }),
        period_label: 'Jan 1–15, 2026',
        period_sort_key: '2026-01-15',
        period_keys: ['2026-01-H1'],
        line_items_count: 2,
        needs_confirmation_count: 0,
      },
      {
        document: makeDoc({ id: 'd2', original_filename: 'Workday_Feb.pdf' }),
        period_label: 'Feb 1–15, 2026',
        period_sort_key: '2026-02-15',
        period_keys: ['2026-02-H1'],
        line_items_count: 2,
        needs_confirmation_count: 0,
      },
    ],
  });
  const g2 = makeGroup({
    series_key: 'brokerage_statement|joint|fidelity',
    doc_category: 'brokerage_statement',
    category_label: 'Brokerage Statements',
    doc_owner: 'joint',
    institution: 'Fidelity',
    documents: [
      {
        document: makeDoc({
          id: 'd3',
          original_filename: 'Fidelity_2026_03.pdf',
          folder_path: '/2026/Brokerage',
        }),
        period_label: 'Mar 2026',
        period_sort_key: '2026-03-31',
        period_keys: ['2026-03'],
        line_items_count: 3,
        needs_confirmation_count: 0,
      },
    ],
  });

  // Filename query narrows sub-list to matching doc only
  const byFile = filterDocumentGroups([g1, g2], 'Feb.pdf');
  assert.equal(byFile.length, 1);
  assert.equal(byFile[0]?.series_key, 'payslip|user|workday');
  assert.equal(byFile[0]?.documents.length, 1);
  assert.equal(byFile[0]?.documents[0]?.document.id, 'd2');

  // Series title/institution query keeps full series sub-list
  const byInst = filterDocumentGroups([g1, g2], 'fidelity');
  assert.equal(byInst.length, 1);
  assert.equal(byInst[0]?.documents.length, 1);
});

test('resolveSelectionAfterRefresh preserves valid doc/series and falls back to first series when removed', () => {
  const g1 = makeGroup({
    series_key: 'payslip|user|workday',
    documents: [
      {
        document: makeDoc({ id: 'd1' }),
        period_label: 'Jan 2026',
        period_sort_key: '2026-01-15',
        period_keys: [],
        line_items_count: 1,
        needs_confirmation_count: 0,
      },
    ],
  });
  const g2 = makeGroup({
    series_key: 'w2|user|workday',
    doc_category: 'w2',
    category_label: 'W-2',
    documents: [
      {
        document: makeDoc({ id: 'd2' }),
        period_label: '2026',
        period_sort_key: '2026-01-01',
        period_keys: [],
        line_items_count: 1,
        needs_confirmation_count: 0,
      },
    ],
  });

  // Keeps valid selectedDocId and resolves its owning series
  assert.deepEqual(resolveSelectionAfterRefresh([g1, g2], 'd2', null), {
    selectedDocId: 'd2',
    selectedSeriesKey: 'w2|user|workday',
  });

  // When selected doc is deleted, stays on its series overview if series still exists
  assert.deepEqual(resolveSelectionAfterRefresh([g1, g2], 'deleted-doc', 'w2|user|workday'), {
    selectedDocId: null,
    selectedSeriesKey: 'w2|user|workday',
  });

  // When neither doc nor series exists, falls back to first series overview
  assert.deepEqual(resolveSelectionAfterRefresh([g1, g2], 'deleted-doc', 'gone-series'), {
    selectedDocId: null,
    selectedSeriesKey: 'payslip|user|workday',
  });

  // Empty groups -> null/null
  assert.deepEqual(resolveSelectionAfterRefresh([], 'd1', 'payslip|user|workday'), {
    selectedDocId: null,
    selectedSeriesKey: null,
  });
});
