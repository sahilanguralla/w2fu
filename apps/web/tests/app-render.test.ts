import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildHtmlCspHeader, generateCspNonce } from '../../api/src/security.js';

const distDirUrl = new URL('../dist/', import.meta.url);
const indexHtmlUrl = new URL('index.html', distDirUrl);
const iconSvgUrl = new URL('static/icon.svg', distDirUrl);
const uiCssUrl = new URL('static/ui.css', distDirUrl);
const uiJsUrl = new URL('static/ui.js', distDirUrl);
const fontsDirUrl = new URL('static/fonts/', distDirUrl);
const chromeBin =
  process.env.GOOGLE_CHROME_BIN || process.env.CHROME_BIN || '/usr/bin/google-chrome';

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
}

interface CdpClient {
  call: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  on: (method: string, fn: (params: Record<string, unknown> | undefined) => void) => void;
  close: () => void;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected server to bind to a numeric port'));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function waitForDevToolsUrl(chrome: ChildProcess, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const { stderr } = chrome;
    if (!stderr) {
      reject(new Error('Expected Chrome stderr pipe to be available'));
      return;
    }

    let stderrTail = '';
    const appendStderr = (chunk: string) => {
      stderrTail += chunk;
      if (stderrTail.length > 16_384) {
        stderrTail = stderrTail.slice(-16_384);
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      stderr.off('data', onData);
      chrome.off('error', onError);
      chrome.off('exit', onExit);
    };

    const onData = (chunk: Buffer | string) => {
      appendStderr(chunk.toString());
      const match = stderrTail.match(/DevTools listening on (ws:\/\/\S+)/);
      const wsUrl = match?.[1];
      if (wsUrl) {
        cleanup();
        stderr.resume();
        resolve(wsUrl);
      }
    };

    const onError = (error: Error) => {
      cleanup();
      reject(new Error(`Failed to launch Chrome: ${error.message}\n${stderrTail.trim()}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Chrome exited before DevTools was ready (code=${code}, signal=${signal})\n${stderrTail.trim()}`,
        ),
      );
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for Chrome DevTools\n${stderrTail.trim()}`,
        ),
      );
    }, timeoutMs);

    stderr.on('data', onData);
    chrome.once('error', onError);
    chrome.once('exit', onExit);
  });
}

async function openCdp(webSocketUrl: string): Promise<CdpClient> {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (reason?: unknown) => void }
  >();
  const listeners = new Map<string, ((params: Record<string, unknown> | undefined) => void)[]>();
  let nextId = 1;

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', (err) => reject(err), { once: true });
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as CdpMessage;
    if (message.method && listeners.has(message.method)) {
      for (const fn of listeners.get(message.method) ?? []) {
        fn(message.params);
      }
    }
    if (!message.id || !pending.has(message.id)) return;
    const handlers = pending.get(message.id);
    if (!handlers) return;
    pending.delete(message.id);
    if (message.error) handlers.reject(new Error(message.error.message));
    else handlers.resolve(message.result ?? {});
  });

  const rejectPending = (reason: Error) => {
    for (const { reject } of pending.values()) reject(reason);
    pending.clear();
  };
  socket.addEventListener('close', () => rejectPending(new Error('CDP closed')));
  socket.addEventListener('error', () => rejectPending(new Error('CDP error')));

  return {
    call(method: string, params: Record<string, unknown> = {}) {
      if (socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('CDP socket is not open'));
      }
      const id = nextId;
      nextId += 1;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise<Record<string, unknown>>((resolve, reject) =>
        pending.set(id, { resolve, reject }),
      );
    },
    on(method: string, fn: (params: Record<string, unknown> | undefined) => void) {
      const existing = listeners.get(method) ?? [];
      existing.push(fn);
      listeners.set(method, existing);
    },
    close() {
      socket.close();
    },
  };
}

async function stopChrome(chrome: ChildProcess, browserCdp: CdpClient | undefined): Promise<void> {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return;
  const exited = once(chrome, 'exit');
  const signal = (name: NodeJS.Signals) => {
    if (process.platform === 'win32') return chrome.kill(name);
    if (chrome.pid === undefined) return false;
    try {
      process.kill(-chrome.pid, name);
      return true;
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: unknown }).code !== 'ESRCH'
      ) {
        throw error;
      }
      return false;
    }
  };
  if (browserCdp) {
    try {
      await browserCdp.call('Browser.close');
    } catch {
      // ignore
    }
    const done = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
    ]);
    if (done) return;
  }
  if (chrome.exitCode === null) {
    signal('SIGTERM');
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3000))]);
  }
  if (chrome.exitCode === null) {
    signal('SIGKILL');
  }
}

test('built index.html links /static/icon.svg and icon.svg satisfies strict SVG CSP safety rules', async () => {
  const html = await readFile(indexHtmlUrl, 'utf8');
  assert.match(
    html,
    /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/static\/icon\.svg"\s*\/>/,
    'dist/index.html must link /static/icon.svg as SVG favicon',
  );

  const svg = await readFile(iconSvgUrl, 'utf8');
  assert.ok(svg.includes('viewBox="0 0 64 64"'), 'icon.svg must declare viewBox="0 0 64 64"');
  assert.equal(/<script\b/i.test(svg), false, 'icon.svg must not contain <script>');
  assert.equal(/\son[a-z]+\s*=/i.test(svg), false, 'icon.svg must not contain event handlers');
  assert.equal(/<foreignObject\b/i.test(svg), false, 'icon.svg must not contain <foreignObject>');
  assert.equal(/<style\b/i.test(svg), false, 'icon.svg must not contain inline <style>');
  assert.equal(/<text\b/i.test(svg), false, 'icon.svg must use pure vector paths, not <text>');
  assert.equal(
    /https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(svg),
    false,
    'icon.svg must not reference external URLs outside the SVG xmlns',
  );
});

test('production ui.js renders authenticated shell and all 6 tabs with zero uncaught errors', async (t) => {
  const [indexHtml, uiCss, uiJs] = await Promise.all([
    readFile(indexHtmlUrl, 'utf8'),
    readFile(uiCssUrl, 'utf8'),
    readFile(uiJsUrl, 'utf8'),
  ]);

  assert.equal(
    /https?:\/\//i.test(uiCss),
    false,
    'dist/static/ui.css must contain zero external http(s) URLs',
  );
  assert.equal(
    /@import\b/i.test(uiCss),
    false,
    'dist/static/ui.css must contain zero @import rules',
  );
  assert.ok(
    indexHtml.includes('{{CSP_NONCE}}'),
    'dist/index.html must include {{CSP_NONCE}} placeholder',
  );

  const apiStubs: Record<string, unknown> = {
    '/api/auth/me': { username: 'demo' },
    '/api/config/nextcloud': {
      nextcloud_tax_path: '/Taxes',
      connection: { reachable: true },
      latest_sync_run: {
        status: 'error',
        trigger: 'manual',
        finished_at: '2026-12-20T18:00:00Z',
        stats_json: { discovered: 5, added: 1, updated: 0, archived: 0, errors: 2 },
      },
    },
    '/api/settings/household': {
      settings: {
        owners: {
          user: { display_name: 'Primary', keywords: [] },
          spouse: { display_name: 'Spouse', keywords: [] },
          joint: { display_name: 'Joint', keywords: ['joint'] },
        },
        filing_status: 'mfj',
        state_settings: {
          mode: 'auto',
          resident_state: null,
          non_resident_states: [],
          custom_state_configs: {},
        },
        nextcloud_tax_root: '/Taxes',
      },
      state_catalog: [
        {
          code: 'CA',
          name: 'California',
          has_income_tax: true,
          engine: 'built_in',
          default_flat_rate: 0.093,
        },
        {
          code: 'TX',
          name: 'Texas',
          has_income_tax: false,
          engine: 'no_income_tax',
          default_flat_rate: 0.0,
        },
      ],
      detected_states: [],
      active_states: [],
      roles: {},
    },
    '/api/documents': {
      documents: [
        {
          id: 'doc-1',
          original_filename: 'W2_2026.pdf',
          tax_year: 2026,
          extraction_status: 'extracted',
          parse_status: 'confirmed',
          status: 'active',
          source: 'nextcloud',
          page_count: 1,
          size_bytes: 24576,
          folder_path: '/2026',
          doc_owner: 'user',
          doc_category: 'w2',
        },
      ],
    },
    '/api/documents/groups': {
      groups: [
        {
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
          earliest_period: 'Feb 1–15, 2026',
          latest_period: 'Feb 1–15, 2026',
          totals: {
            gross_income_cents: 1200000,
            federal_withheld_cents: 300000,
            state_withheld_cents: 110000,
            payroll_tax_withheld_cents: 75000,
            investment_income_cents: 0,
            latest_balance_cents: null,
            period_activity_cents: null,
            period_activity_label: null,
            superseded_by: null,
            is_non_taxable_wrapper: false,
            active_line_items_count: 4,
            superseded_line_items_count: 0,
          },
          year_coverages: [
            {
              tax_year: 2026,
              cadence: 'semi_monthly',
              superseded_by_w2: false,
              superseded_by_1099: false,
              present_count: 1,
              missing_count: 1,
              ignored_count: 0,
              slots: [
                {
                  period_key: '2026-02-H1',
                  label: 'Feb 1–15, 2026',
                  status: 'present',
                  document_ids: ['doc-1'],
                  ignore_reason: null,
                },
                {
                  period_key: '2026-02-H2',
                  label: 'Feb 16–28, 2026',
                  status: 'missing',
                  document_ids: [],
                  ignore_reason: null,
                },
              ],
              totals: {
                gross_income_cents: 1200000,
                federal_withheld_cents: 300000,
                state_withheld_cents: 110000,
                payroll_tax_withheld_cents: 75000,
                investment_income_cents: 0,
                latest_balance_cents: null,
                period_activity_cents: null,
                period_activity_label: null,
                superseded_by: null,
                is_non_taxable_wrapper: false,
                active_line_items_count: 4,
                superseded_line_items_count: 0,
              },
            },
          ],
          documents: [
            {
              document: {
                id: 'doc-1',
                original_filename: 'W2_2026.pdf',
                nextcloud_path: '/Taxes/2026/W2_2026.pdf',
                tax_year: 2026,
                extraction_status: 'extracted',
                parse_status: 'confirmed',
                status: 'active',
                source: 'nextcloud',
                page_count: 1,
                size_bytes: 24576,
                folder_path: '/2026',
                doc_owner: 'user',
                doc_category: 'payslip',
                institution: 'Workday',
              },
              period_label: 'Feb 1–15, 2026',
              period_sort_key: '2026-02-15',
              period_keys: ['2026-02-H1'],
              line_items_count: 4,
              needs_confirmation_count: 0,
            },
          ],
        },
        {
          series_key: 'payslip|spouse|cal employee connect',
          doc_category: 'payslip',
          category_label: 'Payslips',
          doc_owner: 'spouse',
          institution: 'Cal Employee Connect',
          tax_years: [2026],
          has_unassigned_year: false,
          cadence: 'monthly',
          active_count: 1,
          archived_count: 0,
          needs_confirmation_count: 0,
          error_count: 0,
          missing_count: 0,
          ignored_missing_count: 0,
          earliest_period: 'Jan 2026',
          latest_period: 'Jan 2026',
          totals: {
            gross_income_cents: 600000,
            federal_withheld_cents: 120000,
            state_withheld_cents: 40000,
            payroll_tax_withheld_cents: 30000,
            investment_income_cents: 0,
            latest_balance_cents: null,
            period_activity_cents: null,
            period_activity_label: null,
            superseded_by: null,
            is_non_taxable_wrapper: false,
            active_line_items_count: 3,
            superseded_line_items_count: 0,
          },
          year_coverages: [],
          documents: [
            {
              document: {
                id: 'doc-spouse-1',
                original_filename: 'CEC_Jan_2026.pdf',
                nextcloud_path: '/Taxes/2026/CEC_Jan_2026.pdf',
                tax_year: 2026,
                extraction_status: 'extracted',
                parse_status: 'parsed',
                status: 'active',
                source: 'nextcloud',
                page_count: 1,
                size_bytes: 12288,
                folder_path: '/2026',
                doc_owner: 'spouse',
                doc_category: 'payslip',
                institution: 'Cal Employee Connect',
              },
              period_label: 'Jan 2026',
              period_sort_key: '2026-01-28',
              period_keys: ['2026-01'],
              line_items_count: 3,
              needs_confirmation_count: 0,
            },
          ],
        },
      ],
      available_years: [2026],
      has_unassigned_year: false,
      available_owners: ['user', 'spouse'],
      total_documents: 2,
      total_missing_periods: 1,
    },
    '/api/documents/missing-periods/ignore': {
      ignored_period: {
        id: 1,
        series_key: 'payslip|user|workday',
        tax_year: 2026,
        period_key: '2026-02-H2',
        reason: null,
        created_by: 1,
        created_at: '2026-03-01T00:00:00Z',
      },
    },
    '/api/documents/doc-1/archive': {
      document: {
        id: 'doc-1',
        original_filename: 'W2_2026.pdf',
        status: 'archived_user',
      },
      reconciled_years: [2026],
    },
    '/api/documents/doc-1/delete': {
      deleted_document_id: 'doc-1',
      nextcloud_deleted: true,
      nextcloud_already_missing: false,
      reconciled_years: [2026],
    },
    '/api/documents/doc-1': {
      document: {
        id: 'doc-1',
        original_filename: 'W2_2026.pdf',
        nextcloud_path: '/Taxes/2026/W2_2026.pdf',
        tax_year: 2026,
        extraction_status: 'extracted',
        parse_status: 'confirmed',
        status: 'active',
        source: 'nextcloud',
        page_count: 1,
        size_bytes: 24576,
        folder_path: '/2026',
        doc_owner: 'user',
        doc_category: 'w2',
      },
      pages: [{ id: 1, page_number: 1, raw_text: 'Form W-2 SSN ***-**-1234', tables_json: [] }],
      masked: true,
    },
    '/api/documents/doc-1/line-items': { line_items: [] },
    '/api/documents/duplicates': {
      groups: [
        {
          group_id: 'grp-w2-2026',
          match_type: 'semantic_record',
          match_reason: 'Matching 2026 W-2 wages and federal withholding for Acme Corp',
          tax_year: 2026,
          doc_category: 'w2',
          canonical: {
            id: 'doc-1',
            original_filename: 'W2_2026.pdf',
            sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            size_bytes: 24576,
            source: 'nextcloud',
            status: 'active',
            nextcloud_path: '/Taxes/2026/W2_2026.pdf',
            tax_year: 2026,
            doc_category: 'w2',
            doc_owner: 'user',
            institution: 'Acme Corp',
            parse_status: 'parsed',
            statement_dates: [],
            pay_period_ends: [],
            line_items_count: 6,
            overridden_items_count: 0,
            created_at: '2026-12-01T10:00:00Z',
          },
          duplicates: [
            {
              id: 'doc-2',
              original_filename: 'W2_2026_copy.pdf',
              sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              size_bytes: 24812,
              source: 'ui_upload',
              status: 'active',
              nextcloud_path: null,
              tax_year: 2026,
              doc_category: 'w2',
              doc_owner: 'user',
              institution: 'Acme Corp',
              parse_status: 'parsed',
              statement_dates: [],
              pay_period_ends: [],
              line_items_count: 6,
              overridden_items_count: 1,
              created_at: '2026-12-05T12:00:00Z',
            },
          ],
        },
      ],
      total_groups: 1,
      total_duplicate_documents: 1,
    },
    '/api/documents/duplicates/resolve': {
      action: 'archive',
      canonical_document_id: 'doc-1',
      processed_document_ids: ['doc-2'],
      preserved_overrides_count: 1,
      reconciled_years: [2026],
    },
    '/api/tax/2026/summary': {
      tax_year: 2026,
      annual: {
        tax_year: 2026,
        active_states: ['CA', 'NY'],
        combined: {
          total_income_tax_cents: 15099828,
          total_withheld_cents: 13510000,
          total_balance_due_cents: 1589828,
        },
        federal: {
          agi_cents: 45000000,
          total_tax_cents: 11000000,
          withheld_cents: 10000000,
          excess_oasdi_credit_cents: 0,
          balance_due_cents: 1000000,
        },
        california: {
          state_code: 'CA',
          state_name: 'California',
          role: 'resident',
          has_income_tax: true,
          needs_configuration: false,
          agi_cents: 45000000,
          total_tax_cents: 4000000,
          withheld_cents: 3500000,
          balance_due_cents: 500000,
        },
        new_york: {
          state_code: 'NY',
          state_name: 'New York',
          role: 'non_resident',
          has_income_tax: true,
          needs_configuration: false,
          agi_cents: 45000000,
          ny_sourced_wages_cents: 1500000,
          std_deduction_cents: 1605000,
          base_total_tax_cents: 2994840,
          ny_income_pct: '0.033333',
          total_tax_cents: 99828,
          withheld_cents: 10000,
          balance_due_cents: 89828,
        },
        payroll: {},
      },
      projected_annual: {
        tax_year: 2026,
        active_states: ['CA', 'NY'],
        combined: {
          total_income_tax_cents: 15099983,
          total_withheld_cents: 13510000,
          total_balance_due_cents: 1589983,
        },
        federal: {
          agi_cents: 46800000,
          total_tax_cents: 11000000,
          withheld_cents: 10000000,
          excess_oasdi_credit_cents: 0,
          balance_due_cents: 1000000,
        },
        california: {
          state_code: 'CA',
          state_name: 'California',
          role: 'resident',
          has_income_tax: true,
          needs_configuration: false,
          agi_cents: 46800000,
          total_tax_cents: 4000000,
          withheld_cents: 3500000,
          balance_due_cents: 500000,
        },
        new_york: {
          state_code: 'NY',
          state_name: 'New York',
          role: 'non_resident',
          has_income_tax: true,
          needs_configuration: false,
          agi_cents: 46800000,
          ny_sourced_wages_cents: 1500000,
          std_deduction_cents: 1605000,
          base_total_tax_cents: 3119470,
          ny_income_pct: '0.032051',
          total_tax_cents: 99983,
          withheld_cents: 10000,
          balance_due_cents: 89983,
        },
        payroll: {},
      },
      quarterly: {
        as_of_date: '2026-11-30',
        active_states: ['CA', 'NY'],
        jurisdictions: {
          federal: {
            quarterly_weights: ['0.25', '0.25', '0.25', '0.25'],
            current_total_tax_cents: 11000000,
            withheld_cents: 10000000,
            direct_payments_total_cents: 0,
            safe_harbor: {
              rule_used: '110pct_prior',
              annual_target_cents: 10425000,
              annual_remaining_shortfall_cents: 425000,
              next_unpaid_quarter: 4,
              cumulative_catchup_cents: 425000,
              even_remaining_split_cents: 425000,
              quarters: [
                {
                  quarter: 1,
                  due_date: '2026-04-15',
                  weight: '0.25',
                  required_cumulative_cents: 2606250,
                  credited_cumulative_cents: 2206250,
                  raw_cumulative_shortfall_cents: 400000,
                  backfilled_cents: 400000,
                  backfilled_by: [{ quarter: 2, amount_cents: 400000 }],
                  cumulative_shortfall_cents: 0,
                  cumulative_catchup_cents: 0,
                  even_remaining_split_cents: 0,
                  penalty_saved_cents: 0,
                  penalty_accrued_cents: 4679,
                  penalty_if_unpaid_cents: 4679,
                  penalty_days_saved: 0,
                  status: 'backfilled',
                },
                {
                  quarter: 4,
                  due_date: '2027-01-15',
                  weight: '0.25',
                  required_cumulative_cents: 10425000,
                  credited_cumulative_cents: 10000000,
                  cumulative_shortfall_cents: 425000,
                  cumulative_catchup_cents: 425000,
                  even_remaining_split_cents: 425000,
                  penalty_saved_cents: 7336,
                  penalty_accrued_cents: 0,
                  penalty_if_unpaid_cents: 7336,
                  penalty_days_saved: 90,
                  status: 'upcoming',
                },
              ],
            },
            projected_actual: {
              rule_used: '100pct_current',
              annual_target_cents: 11000000,
              cumulative_catchup_cents: 1000000,
              even_remaining_split_cents: 1000000,
              quarters: [],
            },
            penalty_estimate: {
              annual_rate: '0.07',
              filing_due_date: '2027-04-15',
              de_minimis_threshold_cents: 100000,
              is_exempt: false,
              exempt_reason: null,
              safe_harbor_met: false,
              remaining_shortfall_cents: 425000,
              penalty_saved_by_paying_dues_cents: 7336,
              penalty_accrued_to_date_cents: 4679,
              penalty_if_unpaid_until_filing_cents: 12015,
              already_avoided_by_payments_cents: 18500,
            },
          },
          new_york: {
            quarterly_weights: ['0.25', '0.25', '0.25', '0.25'],
            current_total_tax_cents: 99828,
            withheld_cents: 10000,
            direct_payments_total_cents: 0,
            safe_harbor: {
              rule_used: '90pct_current',
              annual_target_cents: 89845,
              annual_remaining_shortfall_cents: 79845,
              next_unpaid_quarter: 4,
              cumulative_catchup_cents: 79845,
              even_remaining_split_cents: 79845,
              quarters: [
                {
                  quarter: 4,
                  due_date: '2027-01-15',
                  weight: '0.25',
                  required_cumulative_cents: 89845,
                  credited_cumulative_cents: 10000,
                  cumulative_shortfall_cents: 79845,
                  cumulative_catchup_cents: 79845,
                  even_remaining_split_cents: 79845,
                  penalty_saved_cents: 1500,
                  penalty_accrued_cents: 0,
                  penalty_if_unpaid_cents: 1500,
                  penalty_days_saved: 90,
                  status: 'upcoming',
                },
              ],
            },
            projected_actual: {
              rule_used: '100pct_current',
              annual_target_cents: 99828,
              cumulative_catchup_cents: 89828,
              even_remaining_split_cents: 89828,
              quarters: [],
            },
            penalty_estimate: {
              annual_rate: '0.075',
              filing_due_date: '2027-04-15',
              de_minimis_threshold_cents: 30000,
              is_exempt: false,
              exempt_reason: null,
              safe_harbor_met: false,
              remaining_shortfall_cents: 79845,
              penalty_saved_by_paying_dues_cents: 1500,
              penalty_accrued_to_date_cents: 0,
              penalty_if_unpaid_until_filing_cents: 1500,
              already_avoided_by_payments_cents: 0,
            },
          },
        },
        penalty_summary: {
          basis: 'safe_harbor',
          filing_due_date: '2027-04-15',
          total_penalty_saved_cents: 7336,
          total_penalty_accrued_cents: 4679,
          total_penalty_if_unpaid_cents: 12015,
          total_already_avoided_cents: 18500,
        },
      },
      earner_breakdown: {
        as_of_date: '2026-11-30',
        active_states: ['CA', 'NY'],
        joint_investment_income_cents: 500000,
        joint_direct_payments_cents: 0,
        both: {
          scope: 'both',
          display_name: 'Both (Household)',
          wages_ytd_cents: 40000000,
          rsu_vested_cents: 5000000,
          investment_income_ytd_cents: 500000,
          earned_ytd_cents: 40500000,
          projected_remaining_wages_cents: 4500000,
          projected_remaining_rsu_cents: 0,
          projected_income_cents: 45000000,
          remaining_paychecks: 3,
          has_w2: false,
          income_share_pct: '100.00',
          total: {
            jurisdiction: 'total',
            label: 'Total',
            withheld_ytd_cents: 14000000,
            direct_payments_cents: 0,
            taxes_paid_ytd_cents: 14000000,
            projected_remaining_withholding_cents: 1200000,
            projected_tax_payments_cents: 15200000,
            projected_tax_liability_cents: 15500000,
            projected_balance_due_cents: 300000,
            income_share_pct: '100.00',
          },
          federal: {
            jurisdiction: 'federal',
            label: 'Federal',
            withheld_ytd_cents: 10000000,
            direct_payments_cents: 0,
            taxes_paid_ytd_cents: 10000000,
            projected_remaining_withholding_cents: 900000,
            projected_tax_payments_cents: 10900000,
            projected_tax_liability_cents: 11000000,
            projected_balance_due_cents: 100000,
            income_share_pct: '100.00',
          },
          states: {
            CA: {
              jurisdiction: 'CA',
              label: 'California',
              withheld_ytd_cents: 3500000,
              direct_payments_cents: 0,
              taxes_paid_ytd_cents: 3500000,
              projected_remaining_withholding_cents: 300000,
              projected_tax_payments_cents: 3800000,
              projected_tax_liability_cents: 4000000,
              projected_balance_due_cents: 200000,
              income_share_pct: '100.00',
            },
            NY: {
              jurisdiction: 'NY',
              label: 'New York',
              withheld_ytd_cents: 500000,
              direct_payments_cents: 0,
              taxes_paid_ytd_cents: 500000,
              projected_remaining_withholding_cents: 0,
              projected_tax_payments_cents: 500000,
              projected_tax_liability_cents: 500000,
              projected_balance_due_cents: 0,
              income_share_pct: '100.00',
            },
          },
        },
        user: {
          scope: 'user',
          display_name: 'Primary',
          wages_ytd_cents: 28000000,
          rsu_vested_cents: 5000000,
          investment_income_ytd_cents: 0,
          earned_ytd_cents: 28000000,
          projected_remaining_wages_cents: 2000000,
          projected_remaining_rsu_cents: 0,
          projected_income_cents: 30000000,
          remaining_paychecks: 2,
          has_w2: false,
          income_share_pct: '67.42',
          total: {
            jurisdiction: 'total',
            label: 'Total',
            withheld_ytd_cents: 10000000,
            direct_payments_cents: 0,
            taxes_paid_ytd_cents: 10000000,
            projected_remaining_withholding_cents: 800000,
            projected_tax_payments_cents: 10800000,
            projected_tax_liability_cents: 10613000,
            projected_balance_due_cents: -187000,
            income_share_pct: '67.42',
          },
          federal: {
            jurisdiction: 'federal',
            label: 'Federal',
            withheld_ytd_cents: 7000000,
            direct_payments_cents: 0,
            taxes_paid_ytd_cents: 7000000,
            projected_remaining_withholding_cents: 600000,
            projected_tax_payments_cents: 7600000,
            projected_tax_liability_cents: 7416200,
            projected_balance_due_cents: -183800,
            income_share_pct: '67.42',
          },
          states: {
            CA: {
              jurisdiction: 'CA',
              label: 'California',
              withheld_ytd_cents: 2500000,
              direct_payments_cents: 0,
              taxes_paid_ytd_cents: 2500000,
              projected_remaining_withholding_cents: 200000,
              projected_tax_payments_cents: 2700000,
              projected_tax_liability_cents: 2696800,
              projected_balance_due_cents: -3200,
              income_share_pct: '67.42',
            },
            NY: {
              jurisdiction: 'NY',
              label: 'New York',
              withheld_ytd_cents: 500000,
              direct_payments_cents: 0,
              taxes_paid_ytd_cents: 500000,
              projected_remaining_withholding_cents: 0,
              projected_tax_payments_cents: 500000,
              projected_tax_liability_cents: 500000,
              projected_balance_due_cents: 0,
              income_share_pct: '100.00',
            },
          },
        },
        spouse: {
          scope: 'spouse',
          display_name: 'Spouse',
          wages_ytd_cents: 12000000,
          rsu_vested_cents: 0,
          investment_income_ytd_cents: 0,
          earned_ytd_cents: 12000000,
          projected_remaining_wages_cents: 2500000,
          projected_remaining_rsu_cents: 0,
          projected_income_cents: 14500000,
          remaining_paychecks: 1,
          has_w2: false,
          income_share_pct: '32.58',
          total: {
            jurisdiction: 'total',
            label: 'Total',
            withheld_ytd_cents: 4000000,
            direct_payments_cents: 0,
            taxes_paid_ytd_cents: 4000000,
            projected_remaining_withholding_cents: 400000,
            projected_tax_payments_cents: 4400000,
            projected_tax_liability_cents: 4887000,
            projected_balance_due_cents: 487000,
            income_share_pct: '32.58',
          },
          federal: {
            jurisdiction: 'federal',
            label: 'Federal',
            withheld_ytd_cents: 3000000,
            direct_payments_cents: 0,
            taxes_paid_ytd_cents: 3000000,
            projected_remaining_withholding_cents: 300000,
            projected_tax_payments_cents: 3300000,
            projected_tax_liability_cents: 3583800,
            projected_balance_due_cents: 283800,
            income_share_pct: '32.58',
          },
          states: {
            CA: {
              jurisdiction: 'CA',
              label: 'California',
              withheld_ytd_cents: 1000000,
              direct_payments_cents: 0,
              taxes_paid_ytd_cents: 1000000,
              projected_remaining_withholding_cents: 100000,
              projected_tax_payments_cents: 1100000,
              projected_tax_liability_cents: 1303200,
              projected_balance_due_cents: 203200,
              income_share_pct: '32.58',
            },
            NY: {
              jurisdiction: 'NY',
              label: 'New York',
              withheld_ytd_cents: 0,
              direct_payments_cents: 0,
              taxes_paid_ytd_cents: 0,
              projected_remaining_withholding_cents: 0,
              projected_tax_payments_cents: 0,
              projected_tax_liability_cents: 0,
              projected_balance_due_cents: 0,
              income_share_pct: '0.00',
            },
          },
        },
      },
      reconciliation_warnings: [],
      estimated_payments: [],
    },
    '/api/tax/2026/waterfall': {
      tax_year: 2026,
      stages: [
        {
          stage_key: 'wages',
          title: 'Wages & Salary',
          active_total_cents: 24500000,
          items: [
            {
              id: 101,
              document_id: 'doc-1',
              document_filename: 'Workday_Payslip.pdf',
              page_number: 1,
              label: 'GTL Imputed Income',
              category: 'wage_imputed',
              owner: 'user',
              amount_cents: 64000,
              amount_scope: 'ytd',
              taxable_fed: true,
              taxable_ca: true,
              taxable_ny: false,
              taxable_fica: true,
              confidence_status: 'needs_confirmation',
              reconciliation_status: 'active',
            },
          ],
        },
      ],
    },
    '/api/line-items/101/confirm': { line_item: { id: 101, confidence_status: 'confirmed' } },
    '/api/estimated-payments': { id: 99, status: 'created' },
    '/api/rsu/grants': {
      grants: [
        {
          id: 1,
          owner: 'user',
          grant_label: 'RSU-2026-A',
          employer: 'Acme Corp',
          ticker: 'ACME',
          ca_allocation_pct: 100,
          ny_allocation_pct: 0,
          effective_ca_pct: 100,
          effective_ny_pct: 0,
          assumed_share_price_cents: 18500,
          vests: [],
        },
      ],
    },
    '/api/rsu/prices': {
      stock_price_enabled: true,
      quotes: {
        ACME: {
          ticker: 'ACME',
          price_cents: 19245,
          previous_close_cents: 19000,
          currency: 'USD',
          market_time: '2026-12-22T20:00:00Z',
          fetched_at: '2026-12-22T20:01:00Z',
          source: 'yahoo_finance',
        },
      },
    },
    '/api/rsu/prices/refresh': {
      stock_price_enabled: true,
      quotes: {
        ACME: {
          ticker: 'ACME',
          price_cents: 19245,
          previous_close_cents: 19000,
          currency: 'USD',
          market_time: '2026-12-22T20:00:00Z',
          fetched_at: '2026-12-22T20:01:00Z',
          source: 'yahoo_finance',
        },
      },
      updated_grant_ids: [1],
      errors: [],
    },
    '/api/withholding/plan': {
      target_year: 2027,
      baselines: { user: {}, spouse: {} },
      paychecks_per_year: { user: 24, spouse: 12 },
      projected_income: {},
      projected_withholding: {},
      annual_taxes: { federal: {}, california: {}, new_york: {}, combined: {} },
      targets: {
        safe_harbor: { federal: {}, california: {}, new_york: {} },
        zero_april_balance: { federal: {}, california: {}, new_york: {} },
      },
    },
    '/api/accounts': { accounts: [] },
    '/api/prior-year/2025': { prior_year_return: null },
    '/api/tax-configs/2026': {
      config: {
        fed_ordinary_brackets: [],
        fed_ltcg_brackets: [],
        ca_brackets: [],
        ny_brackets: [],
      },
      is_default: true,
    },
    '/api/label-mappings': { label_mappings: [] },
    '/api/wealth/overview': {
      owner: 'overall',
      include_half_joint: false,
      period: '1M',
      include_rsu: false,
      include_tax: false,
      tax_year: 2026,
      account_id: null,
      as_of_date: '2026-12-28',
      net_worth_cents: 0,
      assets_cents: 0,
      liabilities_cents: 0,
      delta_cents: null,
      delta_pct: null,
      coverage: 'none',
      baseline_date: null,
      trend: [],
      individuals: {
        user: {
          owner: 'user',
          display_name: 'Primary',
          net_worth_cents: 0,
          assets_cents: 0,
          liabilities_cents: 0,
          delta_cents: null,
          delta_pct: null,
          coverage: 'none',
          baseline_date: null,
          rsu_after_tax_cents: 0,
          unpaid_tax_cents: 0,
        },
        spouse: {
          owner: 'spouse',
          display_name: 'Spouse',
          net_worth_cents: 0,
          assets_cents: 0,
          liabilities_cents: 0,
          delta_cents: null,
          delta_pct: null,
          coverage: 'none',
          baseline_date: null,
          rsu_after_tax_cents: 0,
          unpaid_tax_cents: 0,
        },
        joint: {
          owner: 'joint',
          display_name: 'Joint',
          net_worth_cents: 0,
          assets_cents: 0,
          liabilities_cents: 0,
          delta_cents: null,
          delta_pct: null,
          coverage: 'none',
          baseline_date: null,
          rsu_after_tax_cents: 0,
          unpaid_tax_cents: 0,
        },
      },
      rsu_overlay: {
        included: false,
        after_tax_rsu_value_cents: 0,
        gross_rsu_value_cents: 0,
        estimated_rsu_tax_cents: 0,
        unvested_shares_count: '0',
      },
      tax_overlay: {
        included: false,
        tax_year: 2026,
        unpaid_tax_cents: 0,
        annual_accrued_tax_cents: 0,
        ytd_withholding_cents: 0,
        estimated_payments_cents: 0,
      },
      liquid_cash_vs_tax: {
        liquid_cash_cents: 0,
        checking_savings_mm_cents: 0,
        brokerage_cash_sweep_cents: 0,
        estimated_unpaid_tax_cents: 0,
        net_cash_after_tax_cents: 0,
        coverage_ratio: null,
      },
      wrapper_allocation: [],
      accounts: [],
      pending_review_count: 0,
      non_usd_excluded_summary: [],
      sync_freshness: {
        last_synced_at: null,
        latest_run: null,
        has_errors: false,
        warnings: [],
      },
    },
    '/api/wealth/holdings': {
      owner: 'overall',
      include_half_joint: false,
      period: '1M',
      account_id: null,
      total_market_value_cents: 0,
      total_cost_basis_cents: null,
      total_unrealized_gain_cents: null,
      total_unrealized_gain_pct: null,
      period_delta_cents: null,
      period_delta_pct: null,
      needs_review_count: 0,
      non_usd_excluded_count: 0,
      holdings: [],
    },
    '/api/wealth/transactions': {
      owner: 'overall',
      include_half_joint: false,
      period: '1M',
      account_id: null,
      inflows_cents: 0,
      outflows_cents: 0,
      net_cash_flow_cents: 0,
      total_count: 0,
      limit: 50,
      offset: 0,
      transactions: [],
    },
    '/api/wealth/connections': {
      wealth_sync_enabled: true,
      encryption_key_configured: true,
      snaptrade_configured: false,
      simplefin_allowed_hosts: ['bridge.simplefin.org'],
      simplefin_daily_limit: 20,
      connections: [],
      provider_accounts: [],
      recent_sync_runs: [],
      pending_review_count: 0,
    },
    '/api/auto-filing/preview': { previews: [] },
    '/api/auto-filing/history': { moves: [] },
    '/api/spends/overview': {
      owner: 'overall',
      include_half_joint: false,
      period: '3M',
      window_start: '2026-10-01',
      window_end: '2026-12-31',
      observed_days: 92,
      gross_spend_cents: 1842000,
      refund_offset_cents: 0,
      total_spend_cents: 1842000,
      prior_period_spend_cents: 1920000,
      delta_pct: -4.1,
      monthly_avg_cents: 609400,
      transaction_count: 24,
      categorized_count: 22,
      uncategorized_count: 2,
      coverage_pct: 91.7,
      excluded_count: 3,
      top_category: {
        category_id: 1,
        name: 'Groceries',
        group_name: 'Everyday',
        color: '#0f766e',
        total_cents: 942000,
        pct: 51.1,
        tx_count: 14,
      },
      by_category: [
        {
          category_id: 1,
          name: 'Groceries',
          group_name: 'Everyday',
          color: '#0f766e',
          total_cents: 942000,
          pct: 51.1,
          tx_count: 14,
        },
        {
          category_id: 2,
          name: 'Dining & Coffee',
          group_name: 'Everyday',
          color: '#0369a1',
          total_cents: 650000,
          pct: 35.3,
          tx_count: 8,
        },
        {
          category_id: null,
          name: 'Uncategorized',
          group_name: 'Needs Review',
          color: '#b45309',
          total_cents: 250000,
          pct: 13.6,
          tx_count: 2,
        },
      ],
      monthly_trend: [
        {
          month: '2026-10',
          label: 'Oct',
          total_cents: 600000,
          slices: [
            { category_id: 1, name: 'Groceries', color: '#0f766e', total_cents: 350000 },
            { category_id: 2, name: 'Dining & Coffee', color: '#0369a1', total_cents: 250000 },
          ],
        },
        {
          month: '2026-11',
          label: 'Nov',
          total_cents: 620000,
          slices: [
            { category_id: 1, name: 'Groceries', color: '#0f766e', total_cents: 320000 },
            { category_id: 2, name: 'Dining & Coffee', color: '#0369a1', total_cents: 300000 },
          ],
        },
      ],
      actual_connection: null,
    },
    '/api/spends/categories': {
      categories: [
        {
          id: 1,
          connection_id: null,
          name: 'Groceries',
          group_name: 'Everyday',
          color: '#0f766e',
          source: 'builtin',
          external_id: null,
          is_income: false,
          is_hidden: false,
          sort_order: 1,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
        {
          id: 2,
          connection_id: null,
          name: 'Dining & Coffee',
          group_name: 'Everyday',
          color: '#0369a1',
          source: 'builtin',
          external_id: null,
          is_income: false,
          is_hidden: false,
          sort_order: 2,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
    },
    '/api/spends/transactions': {
      owner: 'overall',
      include_half_joint: false,
      period: '3M',
      total_count: 1,
      limit: 50,
      offset: 0,
      transactions: [
        {
          id: 501,
          account_id: 1,
          account_label: 'Chase Sapphire Reserve',
          account_owner: 'joint',
          posted_date: '2026-12-20',
          amount_cents: -14250,
          spend_cents: 14250,
          currency: 'USD',
          payee: 'TRADER JOES #142',
          normalized_payee: "Trader Joe's",
          description: 'TRADER JOES #142 SAN FRANCISCO CA',
          mcc_code: '5411',
          spend_category_id: 1,
          spend_category_name: 'Groceries',
          spend_category_group: 'Everyday',
          spend_category_color: '#0f766e',
          spend_category_source: 'mcc',
          spend_category_locked: false,
        },
      ],
    },
    '/api/spends/rules': {
      actual_rules: [],
      custom_rules: [],
      actual_connection: null,
    },
    '/api/spends/actual/config': {
      connection: null,
      encryption_key_configured: true,
      allow_http: false,
      allowed_hosts: [],
    },
  };

  const recordedApiCalls: string[] = [];
  const server = createServer((request, response) => {
    const reqUrl = new URL(request.url || '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;
    if (path.startsWith('/api/')) {
      recordedApiCalls.push(`${request.method || 'GET'} ${path}${reqUrl.search}`);
    }

    if (
      path === '/' ||
      path.startsWith('/taxes') ||
      path.startsWith('/spends') ||
      path.startsWith('/overview') ||
      path.startsWith('/wealth') ||
      path.startsWith('/documents') ||
      path === '/rsu' ||
      path === '/planner' ||
      path.startsWith('/settings')
    ) {
      const nonce = generateCspNonce();
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': buildHtmlCspHeader(nonce),
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      response.end(indexHtml.replaceAll('{{CSP_NONCE}}', nonce));
      return;
    }
    if (path === '/static/ui.css') {
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', Connection: 'close' });
      response.end(uiCss);
      return;
    }
    if (path === '/static/icon.svg') {
      readFile(iconSvgUrl)
        .then((buf) => {
          response.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            Connection: 'close',
          });
          response.end(buf);
        })
        .catch(() => {
          response.writeHead(404, { Connection: 'close' });
          response.end('Not found');
        });
      return;
    }
    if (path.startsWith('/static/fonts/')) {
      const fontName = path.slice('/static/fonts/'.length);
      if (!/^[A-Za-z0-9._-]+$/.test(fontName)) {
        response.writeHead(404, { Connection: 'close' });
        response.end('Not found');
        return;
      }
      const contentType = fontName.endsWith('.woff2') ? 'font/woff2' : 'font/woff';
      readFile(new URL(fontName, fontsDirUrl))
        .then((buf) => {
          response.writeHead(200, { 'Content-Type': contentType, Connection: 'close' });
          response.end(buf);
        })
        .catch(() => {
          response.writeHead(404, { Connection: 'close' });
          response.end('Not found');
        });
      return;
    }
    if (path === '/static/ui.js') {
      response.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        Connection: 'close',
      });
      response.end(uiJs);
      return;
    }
    if (path === '/api/documents/doc-1/delete') {
      response.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        Connection: 'close',
      });
      response.end(JSON.stringify({ error: 'Nextcloud DELETE failed with HTTP 500' }));
      return;
    }
    if (path === '/api/documents/groups') {
      const base = apiStubs['/api/documents/groups'] as {
        groups: { doc_owner: string | null }[];
        available_years: number[];
        has_unassigned_year: boolean;
        available_owners: string[];
        total_documents: number;
        total_missing_periods: number;
      };
      const ownerFilter = reqUrl.searchParams.get('owner');
      const groups = ownerFilter
        ? base.groups.filter((g) => g.doc_owner === ownerFilter)
        : base.groups;
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        Connection: 'close',
      });
      response.end(
        JSON.stringify({
          ...base,
          groups,
          total_documents: groups.length,
        }),
      );
      return;
    }
    if (Object.hasOwn(apiStubs, path)) {
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        Connection: 'close',
      });
      response.end(JSON.stringify(apiStubs[path]));
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      Connection: 'close',
    });
    response.end('{}');
  });

  const port = await listen(server);
  t.after(() => closeServer(server));

  const profileDir = await mkdtemp(join(tmpdir(), 'w2fu-render-'));

  let browserCdp: CdpClient | undefined;
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--password-store=basic',
      '--use-mock-keychain',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--no-proxy-server',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const devToolsUrlPromise = waitForDevToolsUrl(chrome);
  t.after(async () => {
    await stopChrome(chrome, browserCdp);
    browserCdp?.close();
    await rm(profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const wsUrl = await devToolsUrlPromise;
  const debugOrigin = new URL(wsUrl).origin.replace(/^ws/, 'http');
  browserCdp = await openCdp(wsUrl);
  const targetResponse = await fetch(
    `${debugOrigin}/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/`)}`,
    { method: 'PUT' },
  );
  assert.equal(targetResponse.ok, true);
  const target = (await targetResponse.json()) as { webSocketDebuggerUrl: string };
  const cdp = await openCdp(target.webSocketDebuggerUrl);
  t.after(() => cdp.close());

  const uncaughtErrors: string[] = [];
  cdp.on('Runtime.exceptionThrown', (params) => {
    const details = params?.exceptionDetails as { text?: string } | undefined;
    uncaughtErrors.push(details?.text || 'Runtime exception');
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params?.type === 'error') {
      const args = Array.isArray(params.args)
        ? (params.args as { value?: unknown; description?: string }[])
        : [];
      const text = args.map((a) => String(a.value || a.description || '')).join(' ');
      uncaughtErrors.push(`console.error: ${text}`);
    }
  });

  await cdp.call('Page.enable');
  await cdp.call('Runtime.enable');
  await cdp.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.__w2fuCspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__w2fuCspViolations.push(e.violatedDirective + ':' + (e.blockedURI || 'inline'));
      });
    `,
  });
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    screenWidth: 1280,
    screenHeight: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.reload', { ignoreCache: true });

  let ready = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const evalRes = await cdp.call('Runtime.evaluate', {
      expression: `(() => ({
        title: document.querySelector('.topbar-title')?.textContent || '',
        brandIconViewBox: document.querySelector('[data-testid="brand-icon"]')?.getAttribute('viewBox') || '',
        tabs: document.querySelectorAll('.nav-tab').length,
        hasWorkspacePills:
          Boolean(document.querySelector('[data-testid="workspace-pill-taxes"]')) &&
          Boolean(document.querySelector('[data-testid="workspace-pill-wealth"]')) &&
          Boolean(document.querySelector('[data-testid="workspace-pill-spends"]')),
        hasHeaderSettingsBtn: Boolean(document.querySelector('[data-testid="header-settings-btn"]')),
        hasUserMenuBtn: Boolean(document.querySelector('[data-testid="header-user-menu-btn"]')),
        rootLen: (document.querySelector('#root')?.textContent || '').trim().length,
        summaryLoaded: Boolean(document.querySelector('.review-callout')) && document.querySelectorAll('.coverage-progress[role="progressbar"]').length > 0,
      }))()`,
      returnByValue: true,
    });
    const resultObj = evalRes.result as
      | {
          value?: {
            title?: string;
            brandIconViewBox?: string;
            tabs?: number;
            hasWorkspacePills?: boolean;
            hasHeaderSettingsBtn?: boolean;
            hasUserMenuBtn?: boolean;
            rootLen?: number;
            summaryLoaded?: boolean;
          };
        }
      | undefined;
    const val = resultObj?.value;
    if (
      val &&
      val.title === 'w2fu' &&
      val.brandIconViewBox === '0 0 64 64' &&
      val.tabs === 4 &&
      val.hasWorkspacePills &&
      val.hasHeaderSettingsBtn &&
      val.hasUserMenuBtn &&
      (val.rootLen ?? 0) > 50 &&
      val.summaryLoaded
    ) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  assert.equal(
    ready,
    true,
    `App shell did not mount cleanly. Errors: ${JSON.stringify(uncaughtErrors)}`,
  );

  // Task 2: Overview sub-tabs, collapsed Scenario Controls with Active badge, Review Now -> Waterfall inline confirm, Quarterly Simple Cards & EstimatedPaymentModal
  const overviewInitial = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      hasDupYear: Boolean(document.querySelector('#dashboard-tax-year')),
      subTabs: Array.from(document.querySelectorAll('.subnav-tab')).map((el) => (el.textContent || '').trim()),
      scenarioExpanded: document.querySelector('[data-testid="scenario-toggle"]')?.getAttribute('aria-expanded') || null,
      hasReviewCallout: Boolean(document.querySelector('.review-callout')),
      hasCoverageProgress: document.querySelectorAll('.coverage-progress[role="progressbar"]').length > 0,
    }))()`,
    returnByValue: true,
  });
  const overviewVal = (
    overviewInitial.result as {
      value?: {
        hasDupYear?: boolean;
        subTabs?: string[];
        scenarioExpanded?: string | null;
        hasReviewCallout?: boolean;
        hasCoverageProgress?: boolean;
      };
    }
  )?.value;
  assert.equal(
    overviewVal?.hasDupYear,
    false,
    'Duplicate dashboard tax-year select must be removed',
  );
  assert.equal(
    overviewVal?.subTabs?.length,
    3,
    `Expected 3 Overview sub-tabs, got: ${JSON.stringify(overviewVal?.subTabs)}`,
  );
  assert.equal(overviewVal?.scenarioExpanded, 'false', 'Scenario Controls should start collapsed');
  assert.equal(
    overviewVal?.hasReviewCallout,
    true,
    'Annual Summary should show Needs Review callout',
  );
  assert.equal(
    overviewVal?.hasCoverageProgress,
    true,
    'Jurisdiction cards should render CSP-safe progress bars',
  );

  // Verify initial clean route URL sync
  const routeInitCheck = await cdp.call('Runtime.evaluate', {
    expression: `window.location.pathname`,
    returnByValue: true,
  });
  assert.equal(
    (routeInitCheck.result as { value?: string })?.value,
    '/taxes/overview/summary',
    'Initial Overview route should normalize to /taxes/overview/summary',
  );

  // Verify Earner Breakdown panel supports switching Both / Primary / Spouse
  // and displays who overpaid vs. who underpaid plus Annual Summary potential penalty panel
  const earnerCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const panel = document.querySelector('[data-testid="earner-breakdown-panel"]');
      const initialText = panel?.textContent || '';
      const overpaymentEl = document.querySelector('[data-testid="earner-overpayment-summary"]');
      const userStandingText = document.querySelector('[data-testid="earner-standing-user"]')?.textContent || '';
      const spouseStandingText = document.querySelector('[data-testid="earner-standing-spouse"]')?.textContent || '';
      const penaltyPanelText = document.querySelector('[data-testid="annual-penalty-panel"]')?.textContent || '';
      document.querySelector('[data-testid="earner-scope-user"]')?.click();
      return {
        hasPanel: Boolean(panel),
        initialText,
        hasOverpaymentSummary: Boolean(overpaymentEl),
        overpaymentText: overpaymentEl?.textContent || '',
        userStandingText,
        spouseStandingText,
        penaltyPanelText,
      };
    })()`,
    returnByValue: true,
  });
  const earnerVal = (
    earnerCheck.result as {
      value?: {
        hasPanel?: boolean;
        initialText?: string;
        hasOverpaymentSummary?: boolean;
        overpaymentText?: string;
        userStandingText?: string;
        spouseStandingText?: string;
        penaltyPanelText?: string;
      };
    }
  )?.value;
  assert.equal(earnerVal?.hasPanel, true, 'Annual Summary should render earner breakdown panel');
  assert.ok(
    (earnerVal?.initialText || '').includes('Both (Household)') &&
      (earnerVal?.initialText || '').includes('$450,000.00'),
    `Expected Both household projected income in earner panel, got: ${earnerVal?.initialText}`,
  );
  assert.equal(
    earnerVal?.hasOverpaymentSummary,
    true,
    'Annual Summary should render Who Overpaid vs. Underpaid comparison',
  );
  assert.ok(
    (earnerVal?.userStandingText || '').includes('Overpaid') &&
      (earnerVal?.userStandingText || '').includes('$1,870.00') &&
      (earnerVal?.userStandingText || '').includes('67.42% of household income'),
    `Expected Primary standing to show Overpaid $1,870.00 and 67.42% of household income, got: ${earnerVal?.userStandingText}`,
  );
  assert.ok(
    (earnerVal?.spouseStandingText || '').includes('Underpaid') &&
      (earnerVal?.spouseStandingText || '').includes('$4,870.00') &&
      (earnerVal?.spouseStandingText || '').includes('32.58% of household income'),
    `Expected Spouse standing to show Underpaid $4,870.00 and 32.58% of household income, got: ${earnerVal?.spouseStandingText}`,
  );
  assert.ok(
    (earnerVal?.spouseStandingText || '').includes('New York: $0.00 (no income)') &&
      !(earnerVal?.spouseStandingText || '').includes('New York: Underpaid'),
    `Expected Spouse standing to show New York: $0.00 (no income) and never underpaid, got: ${earnerVal?.spouseStandingText}`,
  );
  assert.ok(
    (earnerVal?.overpaymentText || '').includes('offsets'),
    `Expected cross-earner offset note, got: ${earnerVal?.overpaymentText}`,
  );
  assert.ok(
    (earnerVal?.penaltyPanelText || '').includes('$120.15') &&
      (earnerVal?.penaltyPanelText || '').includes('7.0%'),
    `Expected Annual Summary potential penalty panel to display $120.15 at 7.0% APR, got: ${earnerVal?.penaltyPanelText}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const primaryCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const primaryText = document.querySelector('[data-testid="earner-breakdown-panel"]')?.textContent || '';
      document.querySelector('[data-testid="earner-scope-spouse"]')?.click();
      return primaryText;
    })()`,
    returnByValue: true,
  });
  const primaryText = (primaryCheck.result as { value?: string })?.value || '';
  assert.ok(
    primaryText.includes('Primary · 2026') &&
      primaryText.includes('$300,000.00') &&
      primaryText.includes('100.00% share') &&
      primaryText.includes('67.42% share'),
    `Expected Primary breakdown with per-jurisdiction shares after switching scope, got: ${primaryText}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const spouseCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const spouseText = document.querySelector('[data-testid="earner-breakdown-panel"]')?.textContent || '';
      document.querySelector('[data-testid="earner-scope-both"]')?.click();
      return spouseText;
    })()`,
    returnByValue: true,
  });
  const spouseText = (spouseCheck.result as { value?: string })?.value || '';
  assert.ok(
    spouseText.includes('Spouse · 2026') &&
      spouseText.includes('$145,000.00') &&
      spouseText.includes('0.00% share') &&
      spouseText.includes('32.58% share'),
    `Expected Spouse breakdown with 0.00% NY share and 32.58% Federal/CA share, got: ${spouseText}`,
  );

  // Verify 1B Action Plan Hero, 1C Horizontal Agency Rows + Safe Harbor cutoff tick,
  // Basis Switcher ($898.28 Current So Far <-> $899.83 Year-End Estimate), Details drawer, and Pay Now modal
  const guidedCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const actionPlanText = document.querySelector('[data-testid="annual-action-plan"]')?.textContent || '';
      const nyRowBefore = document.querySelector('[data-testid="agency-row-new_york"]')?.textContent || '';
      const hasNyCutoff = Boolean(document.querySelector('[data-testid="agency-cutoff-new_york"]'));
      document.querySelector('[data-testid="overview-basis-projected"]')?.click();
      return { actionPlanText, nyRowBefore, hasNyCutoff };
    })()`,
    returnByValue: true,
  });
  const guidedVal = (
    guidedCheck.result as {
      value?: { actionPlanText?: string; nyRowBefore?: string; hasNyCutoff?: boolean };
    }
  )?.value;
  assert.ok(
    (guidedVal?.actionPlanText || '').includes('Step 1') &&
      (guidedVal?.actionPlanText || '').includes('Step 2'),
    `Expected 1B Next-Step Action Plan with Step 1 and Step 2, got: ${guidedVal?.actionPlanText}`,
  );
  assert.ok(
    (guidedVal?.nyRowBefore || '').includes('You owe') &&
      (guidedVal?.nyRowBefore || '').includes('$898.28'),
    `Expected Current So Far NY row to show You owe $898.28, got: ${guidedVal?.nyRowBefore}`,
  );
  assert.equal(
    guidedVal?.hasNyCutoff,
    true,
    'Expected visual Safe Harbor cutoff tick on New York horizontal agency row',
  );

  await new Promise((resolve) => setTimeout(resolve, 80));
  const projectedBasisCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const nyRowProjected = document.querySelector('[data-testid="agency-row-new_york"]')?.textContent || '';
      const actionPlanProjected = document.querySelector('[data-testid="annual-action-plan"]')?.textContent || '';
      document.querySelector('[data-testid="agency-details-toggle-new_york"]')?.click();
      return { nyRowProjected, actionPlanProjected };
    })()`,
    returnByValue: true,
  });
  const projVal = (
    projectedBasisCheck.result as {
      value?: { nyRowProjected?: string; actionPlanProjected?: string };
    }
  )?.value;
  assert.ok(
    (projVal?.nyRowProjected || '').includes('$899.83'),
    `Expected Year-End Estimate NY row to update to $899.83, got: ${projVal?.nyRowProjected}`,
  );
  assert.ok(
    (projVal?.actionPlanProjected || '').includes('+$1.55'),
    `Expected Year-End Estimate Action Plan to note +$1.55 NY AGI-rate shift, got: ${projVal?.actionPlanProjected}`,
  );

  await new Promise((resolve) => setTimeout(resolve, 80));
  const detailsAndPayCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const nyExpandedText = document.querySelector('[data-testid="agency-row-new_york"]')?.textContent || '';
      document.querySelector('[data-testid="overview-basis-current"]')?.click();
      return nyExpandedText;
    })()`,
    returnByValue: true,
  });
  const nyExpandedText = (detailsAndPayCheck.result as { value?: string })?.value || '';
  assert.ok(
    nyExpandedText.includes('Full Form Math (Form IT-203)') &&
      nyExpandedText.includes('NY-Sourced Wages'),
    `Expected expanded NY Details drawer with Form IT-203 math, got: ${nyExpandedText}`,
  );

  await new Promise((resolve) => setTimeout(resolve, 80));
  const payNowCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      document.querySelector('[data-testid="agency-pay-now-new_york"]')?.click();
      return true;
    })()`,
    returnByValue: true,
  });
  assert.equal((payNowCheck.result as { value?: boolean })?.value, true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const modalOpenCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const dialogText = dialog?.textContent || '';
      const amountVal = dialog?.querySelector('input[type="text"], input:not([type="date"])')?.value || '';
      const cancelBtn = Array.from(dialog?.querySelectorAll('button') || []).find((b) =>
        (b.textContent || '').includes('Cancel'),
      );
      cancelBtn?.click();
      return { hasDialog: Boolean(dialog), dialogText, amountVal };
    })()`,
    returnByValue: true,
  });
  const modalVal = (
    modalOpenCheck.result as {
      value?: { hasDialog?: boolean; dialogText?: string; amountVal?: string };
    }
  )?.value;
  assert.equal(modalVal?.hasDialog, true, 'Clicking Pay Now should open EstimatedPaymentModal');
  assert.ok(
    (modalVal?.dialogText || '').includes('New York'),
    `Expected EstimatedPaymentModal pre-filled for New York, got: ${modalVal?.dialogText}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 80));

  // Verify MUI Select components render with aligned dropdown icons (topbar + Scenario Controls)
  const topbarDropdownMetrics = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const dd = document.querySelector('[data-testid="topbar-year-select"]');
      const icon = dd?.querySelector('.MuiSelect-icon');
      const text = dd?.querySelector('[role="combobox"]');
      if (!dd || !icon || !text) return { found: false };
      const boxRect = dd.getBoundingClientRect();
      const iconRect = icon.getBoundingClientRect();
      const textRect = text.getBoundingClientRect();
      return {
        found: true,
        boxCenterY: boxRect.top + boxRect.height / 2,
        iconCenterY: iconRect.top + iconRect.height / 2,
        iconRightGap: boxRect.right - iconRect.right,
        textOverlapRight: textRect.right <= boxRect.right + 1,
      };
    })()`,
    returnByValue: true,
  });
  const topbarDdVal = (
    topbarDropdownMetrics.result as {
      value?: {
        found?: boolean;
        boxCenterY?: number;
        iconCenterY?: number;
        iconRightGap?: number;
        textOverlapRight?: boolean;
      };
    }
  )?.value;
  assert.equal(
    topbarDdVal?.found,
    true,
    'Topbar tax year selector must render as MUI Select with combobox and icon',
  );
  assert.ok(
    Math.abs((topbarDdVal?.iconCenterY ?? 0) - (topbarDdVal?.boxCenterY ?? 0)) <= 2,
    `Topbar dropdown icon must be vertically centered within 2px: ${JSON.stringify(topbarDdVal)}`,
  );
  assert.ok(
    (topbarDdVal?.iconRightGap ?? 0) >= 2 && topbarDdVal?.textOverlapRight,
    `Topbar dropdown icon must align cleanly inside right edge: ${JSON.stringify(topbarDdVal)}`,
  );

  // Open Scenario Controls, verify Pull Live Prices button & MUI Select interaction, select 37%, collapse, and confirm Active badge persists
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="scenario-toggle"]').click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const scenarioCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const priceInput = document.querySelector('#rsu-price-override');
      const hasPullLiveBtn = Boolean(document.querySelector('[data-testid="scenario-pull-live-prices"]'));
      const dd = document.querySelector('[data-testid="rsu-fed-supp-rate"]');
      const combo = dd?.querySelector('[role="combobox"]') || document.querySelector('#rsu-fed-supp-rate');
      const icon = dd?.querySelector('.MuiSelect-icon');
      const boxRect = dd?.getBoundingClientRect();
      const iconRect = icon?.getBoundingClientRect();
      const iconOffsetY = boxRect && iconRect
        ? Math.abs((iconRect.top + iconRect.height / 2) - (boxRect.top + boxRect.height / 2))
        : 999;
      if (combo instanceof HTMLElement) {
        combo.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      }
      return {
        hasPriceInput: Boolean(priceInput),
        hasPullLiveBtn,
        hasMuiSelect: Boolean(dd && combo),
        iconOffsetY,
      };
    })()`,
    returnByValue: true,
  });
  const scenarioVal = (
    scenarioCheck.result as {
      value?: {
        hasPriceInput?: boolean;
        hasPullLiveBtn?: boolean;
        hasMuiSelect?: boolean;
        iconOffsetY?: number;
      };
    }
  )?.value;
  assert.equal(
    scenarioVal?.hasPriceInput,
    true,
    'Opening Scenario Controls should reveal #rsu-price-override',
  );
  assert.equal(
    scenarioVal?.hasPullLiveBtn,
    true,
    'Opening Scenario Controls should reveal Pull Live Prices button',
  );
  assert.equal(scenarioVal?.hasMuiSelect, true, 'RSU Fed Supp Rate must render as a MUI Select');
  assert.ok(
    (scenarioVal?.iconOffsetY ?? 999) <= 2,
    `Scenario dropdown arrow must be vertically centered within 2px, got offset ${scenarioVal?.iconOffsetY}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
  const select37Check = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const listbox = document.querySelector('[role="listbox"]');
      const opt37 = listbox?.querySelector('[role="option"][data-value="0.37"]');
      if (opt37 instanceof HTMLElement) {
        opt37.click();
      }
      return { menuVisible: Boolean(listbox), clicked37: Boolean(opt37) };
    })()`,
    returnByValue: true,
  });
  const sel37Val = (
    select37Check.result as { value?: { menuVisible?: boolean; clicked37?: boolean } }
  )?.value;
  assert.equal(sel37Val?.menuVisible, true, 'Opening MUI Select must open its portal listbox');
  assert.equal(sel37Val?.clicked37, true, 'MUI Select menu must expose 37% option');
  await new Promise((resolve) => setTimeout(resolve, 150));
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="scenario-toggle"]').click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const activeBadgeCheck = await cdp.call('Runtime.evaluate', {
    expression: `Boolean(document.querySelector('.scenario-active-badge'))`,
    returnByValue: true,
  });
  assert.equal(
    (activeBadgeCheck.result as { value?: boolean })?.value,
    true,
    'Collapsed Scenario Controls must display Active badge when overridden',
  );

  // Review Now jumps to Waterfall filtered to Needs Review with inline Confirm button
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('.review-callout button').click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const waterfallCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      hasConfirmBtn: Boolean(document.querySelector('[data-testid="inline-confirm-101"]')),
      needsReviewActive: document.querySelector('[data-testid="wf-filter-needs-review"]')?.getAttribute('aria-pressed') === 'true',
    }))()`,
    returnByValue: true,
  });
  const wfVal = (
    waterfallCheck.result as { value?: { hasConfirmBtn?: boolean; needsReviewActive?: boolean } }
  )?.value;
  assert.equal(
    wfVal?.needsReviewActive,
    true,
    'Review Now should activate Needs Review filter in Waterfall',
  );
  assert.equal(
    wfVal?.hasConfirmBtn,
    true,
    'Waterfall needs_confirmation row should render inline Confirm button',
  );

  // Quarterly & Payments: Simple Cards default -> Record Q4 Payment modal -> Full Accounting Table
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelectorAll('.subnav-tab')[1].click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const qtrSimpleCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      hasGrid: Boolean(document.querySelector('.quarterly-cards-grid')),
      backfillNote: document.querySelector('[data-testid="quarter-backfill-note-1"]')?.textContent || '',
      hasQ1PayBtn: Boolean(document.querySelector('[data-testid="record-q-payment-1"]')),
      penaltyStripText: document.querySelector('[data-testid="quarterly-penalty-savings"]')?.textContent || '',
      q4PenaltySavedText: document.querySelector('[data-testid="quarter-penalty-saved-4"]')?.textContent || '',
    }))()`,
    returnByValue: true,
  });
  const qtrSimpleVal = (
    qtrSimpleCheck.result as {
      value?: {
        hasGrid?: boolean;
        backfillNote?: string;
        hasQ1PayBtn?: boolean;
        penaltyStripText?: string;
        q4PenaltySavedText?: string;
      };
    }
  )?.value;
  assert.equal(
    qtrSimpleVal?.hasGrid,
    true,
    'Quarterly & Payments should default to Simple Cards grid',
  );
  assert.ok(
    (qtrSimpleVal?.backfillNote || '').includes('Backfilled $4,000.00 from Q2'),
    `Expected Q1 backfill note, got: ${qtrSimpleVal?.backfillNote}`,
  );
  assert.equal(
    qtrSimpleVal?.hasQ1PayBtn,
    false,
    'Fully backfilled Q1 must not render Record Q1 Payment button',
  );
  assert.ok(
    (qtrSimpleVal?.penaltyStripText || '').includes('$73.36') &&
      (qtrSimpleVal?.penaltyStripText || '').includes('7.0% APR'),
    `Expected quarterly penalty savings strip to show $73.36 at 7.0% APR, got: ${qtrSimpleVal?.penaltyStripText}`,
  );
  assert.ok(
    (qtrSimpleVal?.q4PenaltySavedText || '').includes('$73.36') &&
      (qtrSimpleVal?.q4PenaltySavedText || '').includes('90d'),
    `Expected Q4 card to show $73.36 (90d) penalty saved, got: ${qtrSimpleVal?.q4PenaltySavedText}`,
  );

  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="record-q-payment-4"]').click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const modalCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const title = document.querySelector('#estimated-payment-modal-title')?.textContent || '';
      const noteEl = document.querySelector('#modal-pmt-notes');
      if (noteEl) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(noteEl, 'Keep this memo across re-render');
        noteEl.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return title;
    })()`,
    returnByValue: true,
  });
  assert.ok(
    ((modalCheck.result as { value?: string })?.value || '').length > 0,
    'Clicking Record Q4 Payment should open EstimatedPaymentModal',
  );
  // Trigger a parent TaxDashboardView re-render (Refresh button) while modal is open and verify typed note is NOT wiped
  await cdp.call('Runtime.evaluate', {
    expression: `Array.from(document.querySelectorAll('.overview-subnav-bar button')).find((b) => (b.textContent || '').includes('Refresh'))?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  const modalSurvivedCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const val = document.querySelector('#modal-pmt-notes')?.value || '';
      document.querySelector('[aria-label="Close payment dialog"]')?.click();
      return val;
    })()`,
    returnByValue: true,
  });
  assert.equal(
    (modalSurvivedCheck.result as { value?: string })?.value,
    'Keep this memo across re-render',
    'EstimatedPaymentModal must preserve typed inputs across parent re-renders',
  );
  await new Promise((resolve) => setTimeout(resolve, 80));

  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="qtr-density-full"]').click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const fullTableCheck = await cdp.call('Runtime.evaluate', {
    expression: `Boolean(document.querySelector('.quarterly-mode-card'))`,
    returnByValue: true,
  });
  assert.equal(
    (fullTableCheck.result as { value?: boolean })?.value,
    true,
    'Switching to Full Accounting Table should render .quarterly-mode-card',
  );

  // Task 3: Option 1C header pills + Taxes in-page sub-tabs, conditional PII warning button, Documents slim sync bar
  const topbarInit = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      tabLabels: Array.from(document.querySelectorAll('.nav-tab')).map((el) => (el.textContent || '').trim()),
      taxesPillSelected: document.querySelector('[data-testid="workspace-pill-taxes"]')?.getAttribute('aria-pressed') === 'true',
      hasTaxesSubnavCard: Boolean(document.querySelector('[data-testid="taxes-subnav-card"]')),
      hasYearInAppBar: Boolean(document.querySelector('header [data-testid="topbar-year-select"]')),
      hasPiiWarningInitially: Boolean(document.querySelector('.pii-warning-btn')),
      hasPermanentPiiBadge: (document.querySelector('.topbar-actions')?.textContent || '').includes('PII Masked'),
    }))()`,
    returnByValue: true,
  });
  const topbarVal = (
    topbarInit.result as {
      value?: {
        tabLabels?: string[];
        taxesPillSelected?: boolean;
        hasTaxesSubnavCard?: boolean;
        hasYearInAppBar?: boolean;
        hasPiiWarningInitially?: boolean;
        hasPermanentPiiBadge?: boolean;
      };
    }
  )?.value;
  assert.equal(
    topbarVal?.hasPiiWarningInitially,
    false,
    'PII warning button should be hidden when masked',
  );
  assert.equal(
    topbarVal?.hasPermanentPiiBadge,
    false,
    'Permanent PII Masked badge should be removed from topbar',
  );
  assert.equal(topbarVal?.taxesPillSelected, true, 'Taxes workspace pill should be active');
  assert.equal(
    topbarVal?.hasTaxesSubnavCard,
    true,
    'Taxes workspace should render in-page sub-tab and action card',
  );
  assert.equal(
    topbarVal?.hasYearInAppBar,
    false,
    'Global AppBar must not contain tax-year selector',
  );
  assert.deepEqual(
    topbarVal?.tabLabels,
    ['Overview', 'Documents', 'RSU Grants', 'Withholding Planner'],
    'Taxes sub-tab card should render the 4 tax sections',
  );

  // Open Documents tab: slim sync bar, grouped series list, owner filter, Aggregated Overview, missing-period ignore, sub-list -> PdfInspector, archive & delete confirmation dialog
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="tax-subtab-documents"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const docsCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      hasSlimSyncBar: Boolean(document.querySelector('.documents-sync-bar')),
      hasSidebarSyncSummary: Boolean(document.querySelector('.sidebar .sync-summary')),
      hasOwnerFilter: Boolean(document.querySelector('[data-testid="owner-filter-tabs"]')),
      seriesCount: document.querySelectorAll('[data-testid^="series-row-"]').length,
      hasGroupOverview: Boolean(document.querySelector('[data-testid="document-group-overview"]')),
      overviewText: document.querySelector('[data-testid="document-group-overview"]')?.textContent || '',
      hasIgnorePeriodBtn: Boolean(document.querySelector('[data-testid="ignore-period-btn-2026-02-H2"]')),
      syncBarText: document.querySelector('.documents-sync-bar')?.textContent || '',
    }))()`,
    returnByValue: true,
  });
  const docsVal = (
    docsCheck.result as {
      value?: {
        hasSlimSyncBar?: boolean;
        hasSidebarSyncSummary?: boolean;
        hasOwnerFilter?: boolean;
        seriesCount?: number;
        hasGroupOverview?: boolean;
        overviewText?: string;
        hasIgnorePeriodBtn?: boolean;
        syncBarText?: string;
      };
    }
  )?.value;
  assert.equal(
    docsVal?.hasSlimSyncBar,
    true,
    'Documents tab should render .documents-sync-bar above workspace',
  );
  assert.equal(
    docsVal?.hasSidebarSyncSummary,
    false,
    'DocumentList sidebar must not render legacy .sync-summary',
  );
  assert.equal(docsVal?.hasOwnerFilter, true, 'DocumentList should render individual owner filter');
  assert.equal(docsVal?.seriesCount, 2, 'Grouped sidebar should render 2 series rows');
  assert.equal(
    docsVal?.hasGroupOverview,
    true,
    'Documents tab should show DocumentGroupOverview by default',
  );
  assert.ok(
    (docsVal?.overviewText || '').includes('Payslips · Workday') &&
      (docsVal?.overviewText || '').includes('$12,000.00'),
    `DocumentGroupOverview should display aggregated title and totals, got: ${docsVal?.overviewText}`,
  );
  assert.equal(
    docsVal?.hasIgnorePeriodBtn,
    true,
    'DocumentGroupOverview should expose Ignore button for missing period',
  );
  assert.ok(
    (docsVal?.syncBarText || '').includes('Errors: 2'),
    `Documents sync bar must display partial sync Errors count, got: ${docsVal?.syncBarText}`,
  );

  // Click Ignore missing period button -> triggers POST /api/documents/missing-periods/ignore
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="ignore-period-btn-2026-02-H2"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.ok(
    recordedApiCalls.some((c) => c.startsWith('POST /api/documents/missing-periods/ignore')),
    `Expected POST /api/documents/missing-periods/ignore, saw: ${JSON.stringify(recordedApiCalls)}`,
  );

  // Filter to Primary individual -> shows only 1 series row (owner=user)
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="owner-filter-user"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 220));
  const ownerFilterCheck = await cdp.call('Runtime.evaluate', {
    expression: `document.querySelectorAll('[data-testid^="series-row-"]').length`,
    returnByValue: true,
  });
  assert.equal(
    (ownerFilterCheck.result as { value?: number })?.value,
    1,
    'Selecting Primary individual filter should show only Primary series',
  );

  // Expand series sub-list and open doc-1 in PdfInspector
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="series-toggle-payslip|user|workday"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="series-doc-doc-1"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 220));
  const inspectorCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      hasRevealBtn: Array.from(document.querySelectorAll('button')).some((b) => (b.textContent || '').includes('Reveal Unmasked')),
      hasArchiveBtn: Boolean(document.querySelector('[data-testid="inspector-archive-btn"]')),
      hasDeleteBtn: Boolean(document.querySelector('[data-testid="inspector-delete-btn"]')),
      hasBackBtn: Boolean(document.querySelector('[data-testid="back-to-series-btn"]')),
    }))()`,
    returnByValue: true,
  });
  const inspVal = (
    inspectorCheck.result as {
      value?: {
        hasRevealBtn?: boolean;
        hasArchiveBtn?: boolean;
        hasDeleteBtn?: boolean;
        hasBackBtn?: boolean;
      };
    }
  )?.value;
  assert.equal(inspVal?.hasRevealBtn, true, 'PdfInspector should expose Reveal Unmasked toggle');
  assert.equal(inspVal?.hasArchiveBtn, true, 'PdfInspector should expose Archive button');
  assert.equal(inspVal?.hasDeleteBtn, true, 'PdfInspector should expose Delete button');
  assert.equal(inspVal?.hasBackBtn, true, 'PdfInspector should expose Back to series button');

  // Clicking Archive sends POST /api/documents/doc-1/archive; clicking Delete opens MUI Dialog
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="inspector-archive-btn"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.ok(
    recordedApiCalls.some((c) => c.startsWith('POST /api/documents/doc-1/archive')),
    'Archive button should call POST /api/documents/doc-1/archive',
  );
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="inspector-delete-btn"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  const delDialogCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const dlg = document.querySelector('[data-testid="delete-document-dialog"]');
      const text = dlg?.textContent || '';
      const confirmBtn = dlg?.querySelector('[data-testid="confirm-delete-document-btn"]');
      confirmBtn?.click();
      return { open: Boolean(dlg), text };
    })()`,
    returnByValue: true,
  });
  const delDlgVal = (delDialogCheck.result as { value?: { open?: boolean; text?: string } })?.value;
  assert.equal(delDlgVal?.open, true, 'Delete button must open MUI confirmation dialog');
  assert.ok(
    (delDlgVal?.text || '').includes('Nextcloud'),
    `Delete dialog must warn about Nextcloud deletion, got: ${delDlgVal?.text}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Failed 502 delete must display error alert INSIDE DeleteDocumentDialog so it isn't hidden behind the modal backdrop
  const delErrCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const errEl = document.querySelector('[data-testid="delete-document-error"]');
      const errText = errEl?.textContent || '';
      const dlg = document.querySelector('[data-testid="delete-document-dialog"]');
      const cancelBtn = Array.from(dlg?.querySelectorAll('button') || []).find((b) => (b.textContent || '').trim() === 'Cancel');
      cancelBtn?.click();
      return { hasError: Boolean(errEl), errText };
    })()`,
    returnByValue: true,
  });
  const delErrVal = (delErrCheck.result as { value?: { hasError?: boolean; errText?: string } })
    ?.value;
  assert.equal(
    delErrVal?.hasError,
    true,
    'Failed 502 delete must surface an inline error alert inside DeleteDocumentDialog',
  );
  assert.ok(
    (delErrVal?.errText || '').includes('Nextcloud DELETE failed with HTTP 500'),
    `Expected inline error text in DeleteDocumentDialog, got: ${delErrVal?.errText}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));

  // Open Duplicate Review modal from Documents sync toolbar and verify stubbed duplicate group renders
  const dupBtnCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const btn = document.querySelector('[data-testid="review-duplicates-btn"]');
      const badge = document.querySelector('[data-testid="duplicates-count-badge"]');
      const badgeText = (badge?.textContent || '').trim();
      btn?.click();
      return { hasBtn: Boolean(btn), badgeText };
    })()`,
    returnByValue: true,
  });
  const dupBtnVal = (dupBtnCheck.result as { value?: { hasBtn?: boolean; badgeText?: string } })
    ?.value;
  assert.equal(
    dupBtnVal?.hasBtn,
    true,
    'Documents sync toolbar must expose Review Duplicates button',
  );
  assert.equal(
    dupBtnVal?.badgeText,
    '1',
    'Review Duplicates button should show duplicate count badge',
  );
  await new Promise((resolve) => setTimeout(resolve, 180));
  const dupModalCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const title = (document.querySelector('#duplicates-modal-title')?.textContent || '').trim();
      const text = (document.querySelector('[data-testid="duplicates-modal"]')?.textContent || '').trim();
      document.querySelector('[aria-label="Close duplicate review dialog"]')?.click();
      return { title, text };
    })()`,
    returnByValue: true,
  });
  const dupModalVal = (dupModalCheck.result as { value?: { title?: string; text?: string } })
    ?.value;
  assert.equal(dupModalVal?.title, 'Review Duplicate Documents');
  assert.ok(
    (dupModalVal?.text || '').includes('Semantic Record') &&
      (dupModalVal?.text || '').includes('W2_2026_copy.pdf') &&
      (dupModalVal?.text || '').includes('1 user override will migrate to canonical'),
    `DuplicatesModal did not render expected group details: ${dupModalVal?.text}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 80));

  // Reveal Unmasked -> switch back to Overview -> topbar shows clickable .pii-warning-btn -> clicking it re-masks
  await cdp.call('Runtime.evaluate', {
    expression: `Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('Reveal Unmasked')).click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="tax-subtab-overview"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const piiActiveCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const btn = document.querySelector('.pii-warning-btn');
      const visible = Boolean(btn);
      btn?.click();
      return visible;
    })()`,
    returnByValue: true,
  });
  assert.equal(
    (piiActiveCheck.result as { value?: boolean })?.value,
    true,
    'Unmasked PII must show clickable .pii-warning-btn on other tabs',
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  const piiClearedCheck = await cdp.call('Runtime.evaluate', {
    expression: `Boolean(document.querySelector('.pii-warning-btn'))`,
    returnByValue: true,
  });
  assert.equal(
    (piiClearedCheck.result as { value?: boolean })?.value,
    false,
    'Clicking .pii-warning-btn should re-mask and hide the warning button',
  );

  // Task 4: RSU Grants collapsible Add Vest & Withholding Planner 2-column split + disclosures
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="tax-subtab-rsu"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const rsuCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const hiddenBefore = !document.querySelector('[data-testid="add-vest-form-1"]');
      const hasRefreshPricesBtn = Boolean(document.querySelector('[data-testid="refresh-rsu-prices"]'));
      const rsuText = document.querySelector('#root')?.textContent || '';
      const toggle = document.querySelector('[data-testid="toggle-add-vest-1"]');
      toggle?.click();
      return { hiddenBefore, hasToggle: Boolean(toggle), hasRefreshPricesBtn, hasLivePriceBadge: rsuText.includes('$192.45') };
    })()`,
    returnByValue: true,
  });
  const rsuVal = (
    rsuCheck.result as {
      value?: {
        hiddenBefore?: boolean;
        hasToggle?: boolean;
        hasRefreshPricesBtn?: boolean;
        hasLivePriceBadge?: boolean;
      };
    }
  )?.value;
  assert.equal(
    rsuVal?.hiddenBefore,
    true,
    'RSU grant Add Vest form should be collapsed by default',
  );
  assert.equal(rsuVal?.hasToggle, true, 'RSU grant card should expose + Add Vest toggle button');
  assert.equal(
    rsuVal?.hasRefreshPricesBtn,
    true,
    'RSU Grants header should expose Refresh Stock Prices button',
  );
  assert.equal(
    rsuVal?.hasLivePriceBadge,
    true,
    'RSU grant should render cached live price badge ($192.45)',
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const rsuOpenCheck = await cdp.call('Runtime.evaluate', {
    expression: `Boolean(document.querySelector('[data-testid="add-vest-form-1"]'))`,
    returnByValue: true,
  });
  assert.equal(
    (rsuOpenCheck.result as { value?: boolean })?.value,
    true,
    'Clicking + Add Vest should reveal the grant Add Vest form',
  );

  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="tax-subtab-planner"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 220));
  const plannerCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      hasSplitGrid: Boolean(document.querySelector('.planner-split-grid')),
      hasLeversCol: Boolean(document.querySelector('.planner-levers-col')),
      hasTargetsCol: Boolean(document.querySelector('.planner-targets-col')),
      secondaryClosed: document.querySelector('[data-testid="planner-secondary-fields"] [aria-expanded]')?.getAttribute('aria-expanded') === 'false',
      detailClosed: document.querySelector('[data-testid="planner-detail-breakdown"] [aria-expanded]')?.getAttribute('aria-expanded') === 'false',
    }))()`,
    returnByValue: true,
  });
  const plannerVal = (
    plannerCheck.result as {
      value?: {
        hasSplitGrid?: boolean;
        hasLeversCol?: boolean;
        hasTargetsCol?: boolean;
        secondaryClosed?: boolean;
        detailClosed?: boolean;
      };
    }
  )?.value;
  assert.equal(
    plannerVal?.hasSplitGrid,
    true,
    'Withholding Planner should render .planner-split-grid',
  );
  assert.equal(
    plannerVal?.hasLeversCol,
    true,
    'Withholding Planner should render .planner-levers-col',
  );
  assert.equal(
    plannerVal?.hasTargetsCol,
    true,
    'Withholding Planner should render .planner-targets-col',
  );
  assert.equal(
    plannerVal?.secondaryClosed,
    true,
    'Secondary planner inputs should start collapsed',
  );
  assert.equal(
    plannerVal?.detailClosed,
    true,
    'Detailed Jurisdiction Breakdown should start collapsed',
  );

  await cdp.call('Runtime.evaluate', {
    expression: `Array.from(document.querySelectorAll('.planner-levers-col button')).find((b) => (b.textContent || '').includes('Compare Both')).click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const compareOpenCheck = await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="planner-detail-breakdown"] [aria-expanded]')?.getAttribute('aria-expanded') === 'true'`,
    returnByValue: true,
  });
  assert.equal(
    (compareOpenCheck.result as { value?: boolean })?.value,
    true,
    'Selecting Compare Both should auto-open Detailed Jurisdiction Breakdown',
  );

  // Task 5: Settings via header button (zero tax chrome) & 6-section left nav
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="header-settings-btn"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const settingsCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      pathname: window.location.pathname,
      hasTaxesSubnavCard: Boolean(document.querySelector('[data-testid="taxes-subnav-card"]')),
      hasYearSelect: Boolean(document.querySelector('[data-testid="topbar-year-select"]')),
      navItems: Array.from(document.querySelectorAll('.settings-nav .settings-nav-item')).map((el) => (el.textContent || '').trim()),
      hasAllSections: (document.querySelector('#root')?.textContent || '').includes('All Sections'),
      customStateClosed: document.querySelector('[data-testid="custom-state-disclosure"] [aria-expanded]')?.getAttribute('aria-expanded') === 'false',
    }))()`,
    returnByValue: true,
  });
  const settingsVal = (
    settingsCheck.result as {
      value?: {
        pathname?: string;
        hasTaxesSubnavCard?: boolean;
        hasYearSelect?: boolean;
        navItems?: string[];
        hasAllSections?: boolean;
        customStateClosed?: boolean;
      };
    }
  )?.value;
  assert.ok(
    (settingsVal?.pathname || '').startsWith('/settings/'),
    `Expected /settings/* path, got: ${settingsVal?.pathname}`,
  );
  assert.equal(
    settingsVal?.hasTaxesSubnavCard,
    false,
    'Settings page must not render Taxes sub-tab card',
  );
  assert.equal(
    settingsVal?.hasYearSelect,
    false,
    'Settings page must not render tax-year selector',
  );
  assert.equal(
    settingsVal?.navItems?.length,
    6,
    `Expected 6 Settings nav items, got: ${JSON.stringify(settingsVal?.navItems)}`,
  );
  assert.equal(settingsVal?.hasAllSections, false, 'Settings must not include All Sections option');
  assert.equal(
    settingsVal?.customStateClosed,
    true,
    'Custom State Rate / Brackets Override should be collapsed when unused',
  );
  // Open custom-state disclosure, switch to flat then back to default -> disclosure must stay open
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="custom-state-disclosure"] [aria-expanded]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('#hh-custom-mode')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))`,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[role="listbox"] [role="option"][data-value="flat"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('#hh-custom-mode')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))`,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[role="listbox"] [role="option"][data-value="default"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const customStaysOpen = await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="custom-state-disclosure"] [aria-expanded]')?.getAttribute('aria-expanded') === 'true'`,
    returnByValue: true,
  });
  assert.equal(
    (customStaysOpen.result as { value?: boolean })?.value,
    true,
    'Custom State disclosure must stay open when resetting a state back to default',
  );

  // Verify Semantic UI Theme switching persists to document.documentElement.dataset.theme and localStorage
  const expectedBrandBgStart: Record<'dark' | 'classic' | 'light', string> = {
    dark: '#2dd4bf',
    classic: '#1976d2',
    light: '#0f766e',
  };
  const themeTransitions: ('dark' | 'classic' | 'light')[] = ['dark', 'classic', 'light'];
  for (const targetTheme of themeTransitions) {
    await cdp.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="theme-option-${targetTheme}"]')?.click()`,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const themeCheck = await cdp.call('Runtime.evaluate', {
      expression: `(() => ({
        datasetTheme: document.documentElement.dataset.theme || '',
        storedTheme: window.localStorage.getItem('w2fu_ui_theme') || '',
        pressed: document.querySelector('[data-testid="theme-option-${targetTheme}"]')?.getAttribute('aria-pressed') || '',
        brandStopColor: document.querySelector('[data-testid="brand-icon"] linearGradient stop')?.getAttribute('stop-color') || '',
      }))()`,
      returnByValue: true,
    });
    const themeVal = (
      themeCheck.result as {
        value?: {
          datasetTheme?: string;
          storedTheme?: string;
          pressed?: string;
          brandStopColor?: string;
        };
      }
    )?.value;
    assert.equal(
      themeVal?.datasetTheme,
      targetTheme,
      `Expected document.documentElement.dataset.theme to be ${targetTheme}`,
    );
    assert.equal(
      themeVal?.storedTheme,
      targetTheme,
      `Expected localStorage w2fu_ui_theme to persist ${targetTheme}`,
    );
    assert.equal(
      themeVal?.pressed,
      'true',
      `Expected theme button ${targetTheme} to have aria-pressed="true"`,
    );
    assert.equal(
      themeVal?.brandStopColor,
      expectedBrandBgStart[targetTheme],
      `Expected BrandIcon gradient stop-color to adapt to ${targetTheme} theme`,
    );
  }
  for (let sIdx = 0; sIdx < 6; sIdx += 1) {
    await cdp.call('Runtime.evaluate', {
      expression: `document.querySelectorAll('.settings-nav .settings-nav-item')[${sIdx}].click()`,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const paneLen = await cdp.call('Runtime.evaluate', {
      expression: `(document.querySelector('.settings-content')?.textContent || '').trim().length`,
      returnByValue: true,
    });
    assert.ok(
      ((paneLen.result as { value?: number })?.value ?? 0) > 20,
      `Settings section ${sIdx} rendered empty`,
    );
  }

  // Verify Option 1C top-level workspace switching: Wealth, Spends, back to Taxes (remembers Planner sub-tab), and User menu
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="workspace-pill-wealth"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  const wealthSwitchCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      pathname: window.location.pathname,
      hasTaxesSubnavCard: Boolean(document.querySelector('[data-testid="taxes-subnav-card"]')),
      hasYearSelect: Boolean(document.querySelector('[data-testid="topbar-year-select"]')),
      rootLen: (document.querySelector('#root')?.textContent || '').trim().length,
    }))()`,
    returnByValue: true,
  });
  const wealthSwitchVal = (
    wealthSwitchCheck.result as {
      value?: {
        pathname?: string;
        hasTaxesSubnavCard?: boolean;
        hasYearSelect?: boolean;
        rootLen?: number;
      };
    }
  )?.value;
  assert.equal(wealthSwitchVal?.pathname, '/wealth');
  assert.equal(wealthSwitchVal?.hasTaxesSubnavCard, false, 'Wealth must not render tax sub-tabs');
  assert.equal(wealthSwitchVal?.hasYearSelect, false, 'Wealth must not render tax year select');
  assert.ok((wealthSwitchVal?.rootLen ?? 0) > 50, 'Wealth view rendered empty');

  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="workspace-pill-spends"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const spendsSwitchCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      pathname: window.location.pathname,
      hasSpendsView: Boolean(document.querySelector('[data-testid="spends-view"]')),
      hasTaxesSubnavCard: Boolean(document.querySelector('[data-testid="taxes-subnav-card"]')),
      hasYearSelect: Boolean(document.querySelector('[data-testid="topbar-year-select"]')),
    }))()`,
    returnByValue: true,
  });
  const spendsSwitchVal = (
    spendsSwitchCheck.result as {
      value?: {
        pathname?: string;
        hasSpendsView?: boolean;
        hasTaxesSubnavCard?: boolean;
        hasYearSelect?: boolean;
      };
    }
  )?.value;
  assert.equal(spendsSwitchVal?.pathname, '/spends');
  assert.equal(spendsSwitchVal?.hasSpendsView, true, 'Spends workspace must render SpendsView');
  assert.equal(spendsSwitchVal?.hasTaxesSubnavCard, false, 'Spends must not render tax sub-tabs');
  assert.equal(spendsSwitchVal?.hasYearSelect, false, 'Spends must not render tax year select');

  // Switch back to Taxes -> should remember Withholding Planner (/taxes/planner) and show 4 tax sub-tabs
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="workspace-pill-taxes"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const taxesReturnCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      pathname: window.location.pathname,
      tabsCount: document.querySelectorAll('.nav-tab').length,
    }))()`,
    returnByValue: true,
  });
  const taxesReturnVal = (
    taxesReturnCheck.result as { value?: { pathname?: string; tabsCount?: number } }
  )?.value;
  assert.equal(
    taxesReturnVal?.pathname,
    '/taxes/planner',
    'Returning to Taxes pill should restore last active Taxes sub-tab',
  );
  assert.equal(taxesReturnVal?.tabsCount, 4, 'Taxes workspace should render 4 .nav-tab sub-tabs');

  for (let idx = 0; idx < 4; idx += 1) {
    await cdp.call('Runtime.evaluate', {
      expression: `document.querySelectorAll('.nav-tab')[${idx}].click()`,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const checkRes = await cdp.call('Runtime.evaluate', {
      expression: `(document.querySelector('#root')?.textContent || '').trim().length`,
      returnByValue: true,
    });
    const checkVal = (checkRes.result as { value?: number } | undefined)?.value ?? 0;
    assert.ok(checkVal > 50, `Tax sub-tab ${idx} rendered empty root`);
  }

  // Verify User menu opens and shows username + Sign Out
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="header-user-menu-btn"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const userMenuCheck = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const text = document.querySelector('#header-user-menu')?.textContent || '';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return text;
    })()`,
    returnByValue: true,
  });
  const userMenuText = String((userMenuCheck.result as { value?: string })?.value ?? '');
  assert.ok(
    userMenuText.includes('Signed in as demo') && userMenuText.includes('Sign Out'),
    `Expected user menu to show Signed in as demo and Sign Out, got: ${userMenuText}`,
  );

  const cspCheck = await cdp.call('Runtime.evaluate', {
    expression: `window.__w2fuCspViolations || []`,
    returnByValue: true,
  });
  const cspViolations = (cspCheck.result as { value?: string[] })?.value ?? [];
  assert.deepEqual(
    cspViolations,
    [],
    `Expected 0 CSP violations under per-request nonce CSP, got: ${JSON.stringify(cspViolations)}`,
  );

  assert.deepEqual(
    uncaughtErrors,
    [],
    `Expected 0 runtime/console errors, got: ${JSON.stringify(uncaughtErrors)}`,
  );
});
