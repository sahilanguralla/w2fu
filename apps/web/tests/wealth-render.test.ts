import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import type {
  AccountRecord,
  WealthHoldingsResponse,
  WealthOverviewResponse,
  WealthProjectionResponse,
  WealthTransactionsResponse,
} from '@w2fu/shared';
import { buildHtmlCspHeader, generateCspNonce } from '../../api/src/security.js';

const distDirUrl = new URL('../dist/', import.meta.url);
const indexHtmlUrl = new URL('index.html', distDirUrl);
const chromeBin =
  process.env.GOOGLE_CHROME_BIN || process.env.CHROME_BIN || '/usr/bin/google-chrome';

const STATIC_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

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
        reject(new Error('Expected numeric port'));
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
      reject(new Error('Expected Chrome stderr pipe'));
      return;
    }
    let stderrTail = '';
    const cleanup = () => {
      clearTimeout(timer);
      stderr.off('data', onData);
      chrome.off('error', onError);
      chrome.off('exit', onExit);
    };
    const onData = (chunk: Buffer | string) => {
      stderrTail += chunk.toString();
      if (stderrTail.length > 16_384) stderrTail = stderrTail.slice(-16_384);
      const match = stderrTail.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match?.[1]) {
        cleanup();
        stderr.resume();
        resolve(match[1]);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(new Error(`Failed to launch Chrome: ${err.message}\n${stderrTail}`));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Chrome exited early (${code}, ${signal})\n${stderrTail}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for Chrome DevTools\n${stderrTail}`));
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
      for (const fn of listeners.get(message.method) ?? []) fn(message.params);
    }
    if (!message.id || !pending.has(message.id)) return;
    const handlers = pending.get(message.id);
    if (!handlers) return;
    pending.delete(message.id);
    if (message.error) handlers.reject(new Error(message.error.message));
    else handlers.resolve(message.result ?? {});
  });

  return {
    call(method: string, params: Record<string, unknown> = {}) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise<Record<string, unknown>>((resolve, reject) =>
        pending.set(id, { resolve, reject }),
      );
    },
    on(method: string, fn: (params: Record<string, unknown> | undefined) => void) {
      const list = listeners.get(method) ?? [];
      list.push(fn);
      listeners.set(method, list);
    },
    close() {
      socket.close();
    },
  };
}

async function stopChrome(chrome: ChildProcess, browserCdp: CdpClient | undefined): Promise<void> {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return;
  const exited = once(chrome, 'exit');
  try {
    await browserCdp?.call('Browser.close');
  } catch {
    // ignore
  }
  const done = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
  ]);
  if (!done && chrome.pid !== undefined) {
    try {
      process.kill(-chrome.pid, 'SIGTERM');
    } catch {
      // ignore
    }
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
  }
}

async function launchChrome(
  t: { after: (fn: () => unknown) => void },
  prefix: string,
): Promise<{ debugOrigin: string; browserCdp: CdpClient }> {
  const profileDir = await mkdtemp(join(tmpdir(), prefix));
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
  const wsUrl = await waitForDevToolsUrl(chrome);
  const browserCdp = await openCdp(wsUrl);
  t.after(async () => {
    await stopChrome(chrome, browserCdp);
    browserCdp?.close();
    await rm(profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { debugOrigin: new URL(wsUrl).origin.replace(/^ws/, 'http'), browserCdp };
}

async function openPage(debugOrigin: string, url: string): Promise<CdpClient> {
  const targetResponse = await fetch(`${debugOrigin}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  });
  const target = (await targetResponse.json()) as { webSocketDebuggerUrl: string };
  const cdp = await openCdp(target.webSocketDebuggerUrl);
  await cdp.call('Page.enable');
  await cdp.call('Runtime.enable');
  await cdp.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__cspViolations = []; document.addEventListener('securitypolicyviolation', (e) => window.__cspViolations.push(e.violatedDirective + ':' + e.blockedURI));`,
  });
  return cdp;
}

function makeAccount(id: number, overrides: Partial<AccountRecord>): AccountRecord {
  return {
    id,
    institution: 'Fidelity',
    account_label: `Account ${id}`,
    account_last4: String(1000 + id),
    owner: 'user',
    tax_wrapper: 'taxable',
    plan_number: '',
    is_active: true,
    assumptions_json: {},
    account_kind: 'asset',
    account_subtype: 'brokerage',
    source_kind: 'snaptrade',
    include_in_net_worth: true,
    currency: 'USD',
    balance_source_priority: 'snaptrade_first',
    holdings_source_priority: 'snaptrade_first',
    transactions_source_priority: 'snaptrade_first',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function buildPopulatedOverview(reqUrl: URL): WealthOverviewResponse {
  const owner = (reqUrl.searchParams.get('owner') || 'overall') as WealthOverviewResponse['owner'];
  const period = (reqUrl.searchParams.get('period') || '1M') as WealthOverviewResponse['period'];
  const includeRsu = reqUrl.searchParams.get('include_rsu') === '1';
  const includeTax = reqUrl.searchParams.get('include_tax') === '1';
  const includeHalfJoint = reqUrl.searchParams.get('include_half_joint') === '1';
  const accountIdParam = reqUrl.searchParams.get('account_id');
  const accountId = accountIdParam ? Number(accountIdParam) : null;

  const acct1 = makeAccount(1, {
    institution: 'Fidelity',
    account_label: 'Individual Brokerage',
    owner: 'user',
    tax_wrapper: 'taxable',
    account_subtype: 'brokerage',
  });
  const acct2 = makeAccount(2, {
    institution: 'Chase',
    account_label: 'Joint Checking',
    owner: 'joint',
    tax_wrapper: 'taxable',
    account_subtype: 'checking',
    source_kind: 'simplefin',
  });
  const acct3 = makeAccount(3, {
    institution: 'Vanguard',
    account_label: 'Bob 401(k)',
    owner: 'spouse',
    tax_wrapper: 'tax_deferred_401k_ira',
    account_subtype: 'retirement',
    source_kind: 'simplefin',
  });
  const acct4 = makeAccount(4, {
    institution: 'TD Canada',
    account_label: 'Canadian Checking',
    owner: 'user',
    tax_wrapper: 'taxable',
    account_subtype: 'checking',
    currency: 'CAD',
    source_kind: 'simplefin',
  });
  const acct5 = makeAccount(5, {
    institution: 'Chase',
    account_label: 'Sapphire Reserve',
    owner: 'joint',
    tax_wrapper: 'credit_card',
    account_subtype: 'credit_card',
    account_kind: 'liability',
    source_kind: 'simplefin',
  });

  const baseNetWorth = accountId === 1 ? 45_000_000 : 120_000_000;
  const rsuAdd = includeRsu ? 15_000_000 : 0;
  const taxSub = includeTax ? 2_000_000 : 0;
  const deductCards = reqUrl.searchParams.get('deduct_cards_from_accessible') !== '0';
  const wealthScope = (reqUrl.searchParams.get('wealth_scope') || 'all') as NonNullable<
    WealthOverviewResponse['wealth_scope']
  >;
  const accessibleCents = deductCards ? 60_000_000 : 60_300_000;
  const retirementLongTermCents = deductCards ? 60_000_000 : 59_700_000;

  return {
    owner,
    include_half_joint: includeHalfJoint,
    period,
    include_rsu: includeRsu,
    include_tax: includeTax,
    tax_year: 2026,
    account_id: accountId,
    wealth_scope: wealthScope,
    as_of_date: '2026-12-28',
    net_worth_cents: baseNetWorth + rsuAdd - taxSub,
    assets_cents: accountId === 1 ? 45_000_000 : 120_300_000,
    liabilities_cents: accountId === 1 ? 0 : -300_000,
    delta_cents: accountId === 1 ? 1_200_000 : 3_500_000,
    delta_pct: 3.0,
    coverage: period === '1Y' ? 'partial' : 'full',
    baseline_date: period === '1Y' ? '2026-12-18' : '2026-11-28',
    wealth_buckets: {
      total: {
        net_worth_cents: 120_000_000,
        assets_cents: 120_300_000,
        liabilities_cents: -300_000,
        delta_cents: 3_500_000,
        delta_pct: 3.0,
        coverage: 'full',
        baseline_date: '2026-11-28',
      },
      accessible: {
        net_worth_cents: accessibleCents,
        assets_cents: 60_300_000,
        liabilities_cents: deductCards ? -300_000 : 0,
        delta_cents: 1_500_000,
        delta_pct: 2.56,
        coverage: 'full',
        baseline_date: '2026-11-28',
        cash_cents: 15_300_000,
        taxable_investments_cents: 45_000_000,
        short_term_debt_cents: deductCards ? -300_000 : 0,
        deduct_cards: deductCards,
      },
      retirement_long_term: {
        net_worth_cents: retirementLongTermCents,
        assets_cents: 60_000_000,
        liabilities_cents: deductCards ? 0 : -300_000,
        delta_cents: 2_000_000,
        delta_pct: 3.45,
        coverage: 'full',
        baseline_date: '2026-11-28',
        retirement_hsa_529_cents: 60_000_000,
        real_estate_other_cents: 0,
        long_term_debt_cents: deductCards ? 0 : -300_000,
      },
    },
    rsu_double_count_warning: null,
    trend: [
      {
        date: '2026-12-18',
        net_worth_cents: baseNetWorth - 3_500_000 + rsuAdd - taxSub,
        assets_cents: baseNetWorth - 3_200_000,
        liabilities_cents: -300_000,
        rsu_after_tax_cents: includeRsu ? 14_500_000 : 0,
        unpaid_tax_cents: includeTax ? 2_000_000 : 0,
      },
      {
        date: '2026-12-23',
        net_worth_cents: baseNetWorth - 1_100_000 + rsuAdd - taxSub,
        assets_cents: baseNetWorth - 800_000,
        liabilities_cents: -300_000,
        rsu_after_tax_cents: includeRsu ? 14_800_000 : 0,
        unpaid_tax_cents: includeTax ? 2_000_000 : 0,
      },
      {
        date: '2026-12-28',
        net_worth_cents: baseNetWorth + rsuAdd - taxSub,
        assets_cents: baseNetWorth + 300_000,
        liabilities_cents: -300_000,
        rsu_after_tax_cents: rsuAdd,
        unpaid_tax_cents: taxSub,
      },
    ],
    individuals: {
      user: {
        owner: 'user',
        display_name: 'Alice',
        net_worth_cents: 45_000_000 + (includeRsu ? 10_000_000 : 0) - (includeTax ? 1_300_000 : 0),
        assets_cents: 45_000_000 + (includeRsu ? 10_000_000 : 0),
        liabilities_cents: -(includeTax ? 1_300_000 : 0),
        delta_cents: 1_200_000,
        delta_pct: 2.74,
        coverage: 'full',
        baseline_date: '2026-11-28',
        rsu_after_tax_cents: 10_000_000,
        unpaid_tax_cents: 1_300_000,
      },
      spouse: {
        owner: 'spouse',
        display_name: 'Bob',
        net_worth_cents: 60_000_000 + (includeRsu ? 5_000_000 : 0) - (includeTax ? 700_000 : 0),
        assets_cents: 60_000_000 + (includeRsu ? 5_000_000 : 0),
        liabilities_cents: -(includeTax ? 700_000 : 0),
        delta_cents: 2_000_000,
        delta_pct: 3.45,
        coverage: 'full',
        baseline_date: '2026-11-28',
        rsu_after_tax_cents: 5_000_000,
        unpaid_tax_cents: 700_000,
      },
      joint: {
        owner: 'joint',
        display_name: 'Joint',
        net_worth_cents: 15_000_000,
        assets_cents: 15_300_000,
        liabilities_cents: -300_000,
        delta_cents: 300_000,
        delta_pct: 2.04,
        coverage: 'full',
        baseline_date: '2026-11-28',
        rsu_after_tax_cents: 0,
        unpaid_tax_cents: 0,
      },
    },
    rsu_overlay: {
      included: includeRsu,
      after_tax_rsu_value_cents: 15_000_000,
      gross_rsu_value_cents: 25_000_000,
      estimated_rsu_tax_cents: 10_000_000,
      unvested_shares_count: '500',
    },
    tax_overlay: {
      included: includeTax,
      tax_year: 2026,
      unpaid_tax_cents: 2_000_000,
      annual_accrued_tax_cents: 12_000_000,
      ytd_withholding_cents: 10_000_000,
      estimated_payments_cents: 0,
    },
    liquid_cash_vs_tax: {
      liquid_cash_cents: 16_500_000,
      checking_savings_mm_cents: 15_300_000,
      brokerage_cash_sweep_cents: 1_200_000,
      estimated_unpaid_tax_cents: 2_000_000,
      net_cash_after_tax_cents: 14_500_000,
      coverage_ratio: 8.25,
    },
    wrapper_allocation: [
      {
        tax_wrapper: 'taxable',
        label: 'Taxable',
        total_cents: 60_300_000,
        share_pct: 50.12,
        account_count: 2,
      },
      {
        tax_wrapper: 'tax_deferred_401k_ira',
        label: '401(k) / IRA',
        total_cents: 60_000_000,
        share_pct: 49.88,
        account_count: 1,
      },
    ],
    accounts: [
      {
        account: acct1,
        balance_cents: 45_000_000,
        available_balance_cents: 45_000_000,
        delta_cents: 1_200_000,
        delta_pct: 2.74,
        coverage: 'full',
        baseline_date: '2026-11-28',
        last_snapshot_date: '2026-12-28',
        sources: ['simplefin', 'snaptrade'],
        holdings_count: 2,
      },
      {
        account: acct2,
        balance_cents: 15_300_000,
        available_balance_cents: 15_300_000,
        delta_cents: 300_000,
        delta_pct: 2.0,
        coverage: 'full',
        baseline_date: '2026-11-28',
        last_snapshot_date: '2026-12-28',
        sources: ['simplefin'],
        holdings_count: 0,
      },
      {
        account: acct3,
        balance_cents: 60_000_000,
        available_balance_cents: null,
        delta_cents: 2_000_000,
        delta_pct: 3.45,
        coverage: 'full',
        baseline_date: '2026-11-28',
        last_snapshot_date: '2026-12-28',
        sources: ['simplefin'],
        holdings_count: 0,
      },
      {
        account: acct4,
        balance_cents: 2_000_000,
        available_balance_cents: 2_000_000,
        delta_cents: null,
        delta_pct: null,
        coverage: 'none',
        baseline_date: null,
        last_snapshot_date: '2026-12-28',
        sources: ['simplefin'],
        holdings_count: 0,
      },
      {
        account: acct5,
        balance_cents: -300_000,
        available_balance_cents: null,
        delta_cents: -50_000,
        delta_pct: -20.0,
        coverage: 'full',
        baseline_date: '2026-11-28',
        last_snapshot_date: '2026-12-28',
        sources: ['simplefin'],
        holdings_count: 0,
      },
    ],
    pending_review_count: 1,
    non_usd_excluded_summary: [
      {
        account_id: 4,
        account_label: 'Canadian Checking',
        currency: 'CAD',
        balance_cents: 2_000_000,
      },
    ],
    sync_freshness: {
      last_synced_at: '2026-12-28T20:00:00Z',
      latest_run: null,
      has_errors: false,
      warnings: [],
    },
  };
}

function buildEmptyOverview(reqUrl: URL): WealthOverviewResponse {
  const populated = buildPopulatedOverview(reqUrl);
  return {
    ...populated,
    net_worth_cents: 0,
    assets_cents: 0,
    liabilities_cents: 0,
    delta_cents: null,
    delta_pct: null,
    coverage: 'none',
    baseline_date: null,
    trend: [],
    wrapper_allocation: [],
    accounts: [],
    pending_review_count: 0,
    non_usd_excluded_summary: [],
  };
}

const HOLDINGS_STUB: WealthHoldingsResponse = {
  owner: 'overall',
  include_half_joint: false,
  period: '1M',
  account_id: null,
  total_market_value_cents: 45_000_000,
  total_cost_basis_cents: 32_000_000,
  total_unrealized_gain_cents: 13_000_000,
  total_unrealized_gain_pct: 40.63,
  period_delta_cents: 1_200_000,
  period_delta_pct: 2.74,
  needs_review_count: 1,
  non_usd_excluded_count: 0,
  holdings: [
    {
      id: 10,
      account_id: 1,
      source: 'snaptrade',
      external_holding_key: 'VTI',
      symbol: 'VTI',
      security_name: 'Vanguard Total Stock Market ETF',
      asset_type: 'etf',
      currency: 'USD',
      shares: '1000',
      market_price_cents: 43800,
      market_value_cents: 43_800_000,
      raw_cost_basis_cents: 30_800_000,
      cost_basis_total_cents: 30_800_000,
      cost_basis_per_share_cents: 30800,
      cost_basis_mode: 'auto',
      cost_basis_needs_review: true,
      as_of: '2026-12-28T20:00:00Z',
      updated_at: '2026-12-28T20:00:00Z',
      account_label: 'Individual Brokerage',
      account_owner: 'user',
      tax_wrapper: 'taxable',
      ownership_multiplier: 1,
      effective_shares: '1000',
      effective_market_value_cents: 43_800_000,
      effective_cost_basis_total_cents: 30_800_000,
      unrealized_gain_cents: 13_000_000,
      unrealized_gain_pct: 42.21,
      period_delta_cents: 1_200_000,
      period_delta_pct: 2.82,
      price_source: 'yahoo',
    },
    {
      id: 11,
      account_id: 1,
      source: 'manual',
      external_holding_key: 'manual:cash',
      symbol: 'SPAXX',
      security_name: 'Fidelity Money Market',
      asset_type: 'cash',
      currency: 'USD',
      shares: '12000',
      market_price_cents: 100,
      market_value_cents: 1_200_000,
      raw_cost_basis_cents: 1_200_000,
      cost_basis_total_cents: 1_200_000,
      cost_basis_per_share_cents: 100,
      cost_basis_mode: 'manual',
      cost_basis_needs_review: false,
      as_of: '2026-12-28T20:00:00Z',
      updated_at: '2026-12-28T20:00:00Z',
      account_label: 'Individual Brokerage',
      account_owner: 'user',
      tax_wrapper: 'taxable',
      ownership_multiplier: 1,
      effective_shares: '12000',
      effective_market_value_cents: 1_200_000,
      effective_cost_basis_total_cents: 1_200_000,
      unrealized_gain_cents: 0,
      unrealized_gain_pct: 0,
      period_delta_cents: 0,
      period_delta_pct: 0,
      price_source: 'manual',
    },
  ],
};

const TRANSACTIONS_STUB: WealthTransactionsResponse = {
  owner: 'overall',
  include_half_joint: false,
  period: '1M',
  account_id: null,
  inflows_cents: 1_500_000,
  outflows_cents: -450_000,
  net_cash_flow_cents: 1_050_000,
  total_count: 2,
  limit: 50,
  offset: 0,
  transactions: [
    {
      id: 101,
      account_id: 2,
      provider: 'simplefin',
      external_tx_id: 'tx-1',
      posted_date: '2026-12-15',
      transacted_at: '2026-12-15T12:00:00Z',
      amount_cents: 1_500_000,
      currency: 'USD',
      payee: 'Acme Corp Payroll',
      description: 'Direct Deposit',
      tx_type: 'income',
      is_pending: false,
      is_transfer: false,
      user_edited: false,
      tag: 'Salary',
      raw_metadata_json: {},
      created_at: '2026-12-15T12:00:00Z',
      updated_at: '2026-12-15T12:00:00Z',
      account_label: 'Joint Checking',
      account_owner: 'joint',
      tax_wrapper: 'taxable',
    },
    {
      id: 102,
      account_id: 5,
      provider: 'simplefin',
      external_tx_id: 'tx-2',
      posted_date: '2026-12-20',
      transacted_at: '2026-12-20T12:00:00Z',
      amount_cents: -450_000,
      currency: 'USD',
      payee: 'Whole Foods',
      description: 'Groceries',
      tx_type: 'expense',
      is_pending: true,
      is_transfer: false,
      user_edited: false,
      tag: '',
      raw_metadata_json: {},
      created_at: '2026-12-20T12:00:00Z',
      updated_at: '2026-12-20T12:00:00Z',
      account_label: 'Sapphire Reserve',
      account_owner: 'joint',
      tax_wrapper: 'credit_card',
    },
  ],
};

const PROJECTION_STUB: WealthProjectionResponse = {
  owner: 'overall',
  include_half_joint: false,
  deduct_cards_from_accessible: true,
  as_of_date: '2026-12-28',
  horizon_years: 4,
  starting: {
    accessible_cents: 60_000_000,
    retirement_investable_cents: 60_000_000,
    real_estate_other_net_cents: 0,
    retirement_long_term_cents: 60_000_000,
    total_cents: 120_000_000,
    unvested_rsu_after_tax_cents: 15_000_000,
  },
  assumptions: {
    horizon_years: 4,
    annual_net_paycheck_cents: 18_000_000,
    annual_retirement_contrib_cents: 3_000_000,
    rsu_price_multiplier_pct: 100,
    expected_annual_return_pct: 6,
    salary_growth_pct: 3,
    expense_mode: 'off',
    monthly_expense_cents: 800_000,
  },
  paycheck_provenance: {
    source_tax_year: 2026,
    payslip_count: 24,
    earners_included: ['user'],
    has_data: true,
    auto_annual_net_paycheck_cents: 18_000_000,
    auto_annual_retirement_contrib_cents: 3_000_000,
  },
  expense_provenance: {
    has_history: true,
    observed_days: 180,
    transaction_count: 142,
    window_start: '2026-07-01',
    window_end: '2026-12-28',
    estimated_monthly_expense_cents: 800_000,
    confidence: 'high',
  },
  rsu_schedule_base: [
    {
      year_index: 1,
      label: 'Year 1 (2027)',
      period_start: '2026-12-29',
      period_end: '2027-12-28',
      gross_cents: 10_000_000,
      estimated_tax_cents: 4_000_000,
      after_tax_cents: 6_000_000,
      shares_count: '100',
    },
    {
      year_index: 2,
      label: 'Year 2 (2028)',
      period_start: '2027-12-29',
      period_end: '2028-12-28',
      gross_cents: 10_000_000,
      estimated_tax_cents: 4_000_000,
      after_tax_cents: 6_000_000,
      shares_count: '100',
    },
    {
      year_index: 3,
      label: 'Year 3 (2029)',
      period_start: '2028-12-29',
      period_end: '2029-12-28',
      gross_cents: 5_000_000,
      estimated_tax_cents: 2_000_000,
      after_tax_cents: 3_000_000,
      shares_count: '50',
    },
    {
      year_index: 4,
      label: 'Year 4 (2030)',
      period_start: '2029-12-29',
      period_end: '2030-12-28',
      gross_cents: 0,
      estimated_tax_cents: 0,
      after_tax_cents: 0,
      shares_count: '0',
    },
  ],
  rsu_beyond_horizon_after_tax_cents: 0,
  rsu_unscheduled_simplefin_cents: 0,
  rsu_unscheduled_accounts: [],
  points: [
    {
      year_index: 1,
      label: 'Year 1 (2027)',
      period_start: '2026-12-29',
      period_end: '2027-12-28',
      net_paycheck_cents: 18_000_000,
      retirement_contrib_cents: 3_000_000,
      vested_rsu_gross_cents: 10_000_000,
      vested_rsu_tax_cents: 4_000_000,
      vested_rsu_after_tax_cents: 6_000_000,
      expenses_cents: 0,
      accessible_growth_cents: 3_600_000,
      retirement_growth_cents: 3_600_000,
      total_growth_cents: 7_200_000,
      accessible_end_cents: 87_600_000,
      retirement_investable_end_cents: 66_600_000,
      real_estate_other_end_cents: 0,
      retirement_long_term_end_cents: 66_600_000,
      total_end_cents: 154_200_000,
      remaining_unvested_rsu_after_tax_cents: 9_000_000,
    },
    {
      year_index: 2,
      label: 'Year 2 (2028)',
      period_start: '2027-12-29',
      period_end: '2028-12-28',
      net_paycheck_cents: 18_540_000,
      retirement_contrib_cents: 3_000_000,
      vested_rsu_gross_cents: 10_000_000,
      vested_rsu_tax_cents: 4_000_000,
      vested_rsu_after_tax_cents: 6_000_000,
      expenses_cents: 0,
      accessible_growth_cents: 5_256_000,
      retirement_growth_cents: 3_996_000,
      total_growth_cents: 9_252_000,
      accessible_end_cents: 117_396_000,
      retirement_investable_end_cents: 73_596_000,
      real_estate_other_end_cents: 0,
      retirement_long_term_end_cents: 73_596_000,
      total_end_cents: 190_992_000,
      remaining_unvested_rsu_after_tax_cents: 3_000_000,
    },
    {
      year_index: 3,
      label: 'Year 3 (2029)',
      period_start: '2028-12-29',
      period_end: '2029-12-28',
      net_paycheck_cents: 19_096_200,
      retirement_contrib_cents: 3_000_000,
      vested_rsu_gross_cents: 5_000_000,
      vested_rsu_tax_cents: 2_000_000,
      vested_rsu_after_tax_cents: 3_000_000,
      expenses_cents: 0,
      accessible_growth_cents: 7_043_760,
      retirement_growth_cents: 4_415_760,
      total_growth_cents: 11_459_520,
      accessible_end_cents: 146_535_960,
      retirement_investable_end_cents: 81_011_760,
      real_estate_other_end_cents: 0,
      retirement_long_term_end_cents: 81_011_760,
      total_end_cents: 227_547_720,
      remaining_unvested_rsu_after_tax_cents: 0,
    },
    {
      year_index: 4,
      label: 'Year 4 (2030)',
      period_start: '2029-12-29',
      period_end: '2030-12-28',
      net_paycheck_cents: 19_669_086,
      retirement_contrib_cents: 3_000_000,
      vested_rsu_gross_cents: 0,
      vested_rsu_tax_cents: 0,
      vested_rsu_after_tax_cents: 0,
      expenses_cents: 0,
      accessible_growth_cents: 8_792_158,
      retirement_growth_cents: 4_860_706,
      total_growth_cents: 13_652_864,
      accessible_end_cents: 174_997_204,
      retirement_investable_end_cents: 88_872_466,
      real_estate_other_end_cents: 0,
      retirement_long_term_end_cents: 88_872_466,
      total_end_cents: 263_869_670,
      remaining_unvested_rsu_after_tax_cents: 0,
    },
  ],
  has_cash_flow_deficit: false,
};

async function startWealthTestServer(
  opts: { empty?: boolean; includeCadBrokerage?: boolean } = {},
): Promise<{
  server: Server;
  port: number;
  recordedCalls: string[];
}> {
  const indexTemplate = await readFile(indexHtmlUrl, 'utf8');
  const recordedCalls: string[] = [];

  const server = createServer((request, response) => {
    const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
    const reqPath = reqUrl.pathname;

    if (reqPath.startsWith('/static/')) {
      const rel = reqPath.slice('/static/'.length);
      const ext = extname(rel);
      if (rel.includes('..') || !STATIC_TYPES[ext]) {
        response.writeHead(404, { Connection: 'close' }).end();
        return;
      }
      readFile(new URL(`static/${rel}`, distDirUrl))
        .then((body) => {
          response.writeHead(200, { Connection: 'close', 'Content-Type': STATIC_TYPES[ext] });
          response.end(body);
        })
        .catch(() => response.writeHead(404, { Connection: 'close' }).end());
      return;
    }

    if (reqPath.startsWith('/api/')) {
      recordedCalls.push(`${request.method || 'GET'} ${reqPath}${reqUrl.search}`);
      let body: unknown = {};
      if (reqPath === '/api/auth/me') {
        body = { username: 'demo', csrf_token: 'test-csrf' };
      } else if (reqPath === '/api/config/nextcloud') {
        body = { nextcloud_tax_path: '/Taxes', connection: { reachable: true } };
      } else if (reqPath === '/api/settings/household') {
        body = {
          settings: {
            owners: {
              user: { display_name: 'Alice', keywords: [] },
              spouse: { display_name: 'Bob', keywords: [] },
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
          state_catalog: [],
          detected_states: [],
          active_states: [],
          roles: {},
        };
      } else if (reqPath === '/api/documents/groups') {
        body = {
          groups: [],
          available_years: [],
          has_unassigned_year: false,
          available_owners: [],
          total_documents: 0,
          total_missing_periods: 0,
        };
      } else if (reqPath === '/api/wealth/overview') {
        const accountIdParam = reqUrl.searchParams.get('account_id');
        const reqAccountId = accountIdParam ? Number(accountIdParam) : null;
        const payload = opts.empty ? buildEmptyOverview(reqUrl) : buildPopulatedOverview(reqUrl);
        if (opts.includeCadBrokerage) {
          const cadBrokerageAcct = makeAccount(6, {
            institution: 'TD Canada',
            account_label: 'Canadian Brokerage',
            owner: 'user',
            tax_wrapper: 'taxable',
            account_subtype: 'brokerage',
            currency: 'CAD',
            source_kind: 'simplefin',
          });
          payload.accounts.push({
            account: cadBrokerageAcct,
            balance_cents: 2_500_000,
            available_balance_cents: 100_000,
            delta_cents: 150_000,
            delta_pct: 6.38,
            coverage: 'full',
            baseline_date: '2026-11-28',
            last_snapshot_date: '2026-12-28',
            sources: ['simplefin'],
            holdings_count: 1,
          });
          if (reqAccountId === 6) {
            payload.net_worth_cents = 2_500_000;
            payload.assets_cents = 2_500_000;
            payload.liabilities_cents = 0;
            payload.delta_cents = 150_000;
            payload.delta_pct = 6.38;
          }
        }
        if (reqAccountId === 2) {
          setTimeout(() => {
            response.writeHead(200, { Connection: 'close', 'Content-Type': 'application/json' });
            response.end(JSON.stringify(payload));
          }, 250);
          return;
        }
        body = payload;
      } else if (reqPath === '/api/wealth/holdings') {
        const accountIdParam = reqUrl.searchParams.get('account_id');
        const reqAccountId = accountIdParam ? Number(accountIdParam) : null;
        const payload =
          opts.includeCadBrokerage && reqAccountId === 6
            ? {
                ...HOLDINGS_STUB,
                account_id: 6,
                total_market_value_cents: 2_500_000,
                total_cost_basis_cents: 2_000_000,
                total_unrealized_gain_cents: 500_000,
                total_unrealized_gain_pct: 25,
                period_delta_cents: 150_000,
                period_delta_pct: 6.38,
                needs_review_count: 0,
                non_usd_excluded_count: 0,
                holdings: [
                  {
                    ...HOLDINGS_STUB.holdings[0]!,
                    id: 60,
                    account_id: 6,
                    source: 'simplefin' as const,
                    external_holding_key: 'CA-XIU',
                    symbol: 'XIU',
                    security_name: 'iShares S&P/TSX 60 Index ETF',
                    currency: 'CAD',
                    shares: '500',
                    market_price_cents: 5_000,
                    market_value_cents: 2_500_000,
                    cost_basis_total_cents: 2_000_000,
                    cost_basis_per_share_cents: 4_000,
                    cost_basis_needs_review: false,
                    account_label: 'Canadian Brokerage',
                    effective_shares: '500',
                    effective_market_value_cents: 2_500_000,
                    effective_cost_basis_total_cents: 2_000_000,
                    unrealized_gain_cents: 500_000,
                    unrealized_gain_pct: 25,
                    period_delta_cents: 150_000,
                    period_delta_pct: 6.38,
                    price_source: 'snapshot' as const,
                  },
                ],
              }
            : opts.empty || (reqAccountId !== null && reqAccountId !== 1)
              ? {
                  ...HOLDINGS_STUB,
                  account_id: reqAccountId,
                  holdings: [],
                  total_market_value_cents: 0,
                  needs_review_count: 0,
                }
              : { ...HOLDINGS_STUB, account_id: reqAccountId };
        if (reqAccountId === 2) {
          setTimeout(() => {
            response.writeHead(200, { Connection: 'close', 'Content-Type': 'application/json' });
            response.end(JSON.stringify(payload));
          }, 250);
          return;
        }
        body = payload;
      } else if (reqPath === '/api/wealth/transactions') {
        const accountIdParam = reqUrl.searchParams.get('account_id');
        const reqAccountId = accountIdParam ? Number(accountIdParam) : null;
        if (opts.includeCadBrokerage && reqAccountId === 6) {
          body = {
            ...TRANSACTIONS_STUB,
            account_id: 6,
            inflows_cents: 300_000,
            outflows_cents: 50_000,
            net_cash_flow_cents: 250_000,
            total_count: 1,
            transactions: [
              {
                ...TRANSACTIONS_STUB.transactions[0]!,
                id: 601,
                account_id: 6,
                external_tx_id: 'tx-cad-1',
                amount_cents: 300_000,
                currency: 'CAD',
                payee: 'TD Dividend',
                description: 'ETF Distribution',
                tx_type: 'dividend',
                account_label: 'Canadian Brokerage',
              },
            ],
          };
        } else if (opts.empty) {
          body = {
            ...TRANSACTIONS_STUB,
            account_id: reqAccountId,
            transactions: [],
            inflows_cents: 0,
            outflows_cents: 0,
            net_cash_flow_cents: 0,
            total_count: 0,
          };
        } else {
          const filtered =
            reqAccountId !== null
              ? TRANSACTIONS_STUB.transactions.filter((tx) => tx.account_id === reqAccountId)
              : TRANSACTIONS_STUB.transactions;
          body = {
            ...TRANSACTIONS_STUB,
            account_id: reqAccountId,
            transactions: filtered,
            total_count: filtered.length,
          };
        }
      } else if (reqPath === '/api/wealth/projection') {
        body = PROJECTION_STUB;
      } else if (reqPath === '/api/wealth/sync/status') {
        body = {
          job_id: 'job-1',
          status: 'succeeded',
          connection_id: null,
          started_at: '2026-12-28T20:00:00Z',
          completed_at: '2026-12-28T20:00:02Z',
          result: {
            runs: [],
            status: 'success',
            accounts_synced: 5,
            snapshots_written: 5,
            holdings_synced: 2,
            transactions_synced: 2,
            pending_review_count: 1,
            warnings: [],
            errors: [],
          },
          error: null,
        };
      } else if (reqPath === '/api/wealth/connections') {
        body = {
          wealth_sync_enabled: true,
          encryption_key_configured: true,
          snaptrade_configured: false,
          simplefin_allowed_hosts: ['bridge.simplefin.org'],
          simplefin_daily_limit: 20,
          connections: [],
          provider_accounts: [],
          recent_sync_runs: [],
          pending_review_count: 0,
        };
      }

      response.writeHead(200, { Connection: 'close', 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
      return;
    }

    const nonce = generateCspNonce();
    response.writeHead(200, {
      Connection: 'close',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': buildHtmlCspHeader(nonce),
      'Cache-Control': 'no-store',
    });
    response.end(indexTemplate.replaceAll('{{CSP_NONCE}}', nonce));
  });

  const port = await listen(server);
  return { server, port, recordedCalls };
}

test('Wealth page renders Command Center, Accounts Tree, Account Detail routing, overlays, and fits 375px mobile viewport', async (t) => {
  const { server, port, recordedCalls } = await startWealthTestServer();
  t.after(() => closeServer(server));
  const { debugOrigin } = await launchChrome(t, 'w2fu-wealth-render-');
  const cdp = await openPage(debugOrigin, 'about:blank');
  t.after(() => cdp.close());

  const uncaughtErrors: string[] = [];
  cdp.on('Runtime.exceptionThrown', (params) => {
    uncaughtErrors.push(JSON.stringify(params));
  });

  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    screenWidth: 1440,
    screenHeight: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}/wealth` });

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const res = await cdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="wealth-control-bar"]') && document.querySelector('[data-testid="wealth-net-worth-chart"]'))`,
      returnByValue: true,
    });
    if ((res.result as { value?: boolean })?.value) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'Wealth Command Center did not render in time');

  const snapshot = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      taxesPillText: (document.querySelector('[data-testid="workspace-pill-taxes"]')?.textContent || '').trim(),
      wealthPillText: (document.querySelector('[data-testid="workspace-pill-wealth"]')?.textContent || '').trim(),
      spendsPillText: (document.querySelector('[data-testid="workspace-pill-spends"]')?.textContent || '').trim(),
      wealthPillActive: document.querySelector('[data-testid="workspace-pill-wealth"]')?.getAttribute('aria-pressed') === 'true',
      hasSettingsBtn: Boolean(document.querySelector('[data-testid="header-settings-btn"]')),
      hasTaxesSubnavCard: Boolean(document.querySelector('[data-testid="taxes-subnav-card"]')),
      hasTaxYearSelect: Boolean(document.querySelector('[data-testid="topbar-year-select"]')),
      hasNextcloudChip: Boolean(document.querySelector('[data-testid="taxes-nextcloud-chip"]')),
      controlText: document.querySelector('[data-testid="wealth-control-bar"]')?.textContent || '',
      hasPendingReview: Boolean(document.querySelector('[data-testid="wealth-pending-review-alert"]')),
      hasNonUsdWarning: (document.querySelector('#root')?.textContent || '').includes('CAD'),
      hasChartSvg: Boolean(document.querySelector('[data-testid="wealth-net-worth-chart"] svg')),
      hasIndividuals: (document.querySelector('#root')?.textContent || '').includes('Alice') && (document.querySelector('#root')?.textContent || '').includes('Bob'),
      hasLiquidCashCard: Boolean(document.querySelector('[data-testid="wealth-liquid-cash-card"]')),
      hasAllocationCard: Boolean(document.querySelector('[data-testid="wealth-allocation-card"]')),
      hasHoldingsCard: Boolean(document.querySelector('[data-testid="wealth-holdings-card"]')),
      hasTxCard: Boolean(document.querySelector('[data-testid="wealth-transactions-card"]')),
      pageScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      hasTreeGroups:
        (document.querySelector('[data-testid="wealth-accounts-tree"]')?.textContent || '').includes('Cash & Taxable') &&
        (document.querySelector('[data-testid="wealth-accounts-tree"]')?.textContent || '').includes('Retirement & HSA') &&
        (document.querySelector('[data-testid="wealth-accounts-tree"]')?.textContent || '').includes('Credit Cards & Debt'),
    }))()`,
    returnByValue: true,
  });
  const val = (snapshot.result as { value?: Record<string, any> })?.value ?? {};
  assert.equal(val.taxesPillText, 'Taxes');
  assert.equal(val.wealthPillText, 'Wealth');
  assert.equal(val.spendsPillText, 'Spends');
  assert.equal(val.wealthPillActive, true, 'Wealth workspace pill must be active on /wealth');
  assert.equal(val.hasSettingsBtn, true, 'Header must expose dedicated Settings button');
  assert.equal(val.hasTaxesSubnavCard, false, 'Wealth page must not render Taxes sub-tab card');
  assert.equal(val.hasTaxYearSelect, false, 'Wealth page must not render tax year selector');
  assert.equal(val.hasNextcloudChip, false, 'Wealth page must not render Nextcloud status chip');
  assert.equal(val.hasPendingReview, true, 'Expected pending_review alert card');
  assert.equal(val.hasNonUsdWarning, true, 'Expected non-USD warning banner');
  assert.equal(val.hasChartSvg, true, 'Expected pure SVG net worth trend chart');
  assert.equal(val.hasIndividuals, true, 'Expected household individual cards');
  assert.equal(val.hasLiquidCashCard, true, 'Expected Liquid Cash vs Unpaid Tax card');
  assert.equal(val.hasAllocationCard, true, 'Expected Allocation by Tax Wrapper card');
  assert.equal(val.hasHoldingsCard, true, 'Expected Holdings Performance card');
  assert.equal(val.hasTxCard, true, 'Expected Transactions & Cash Flow card');
  assert.equal(val.hasTreeGroups, true, 'Expected grouped Accounts Tree sections');
  assert.match(String(val.controlText), /Overall/);
  assert.match(String(val.controlText), /1D/);
  assert.match(String(val.controlText), /1Y/);
  assert.match(String(val.controlText), /Unvested RSUs/);
  assert.match(String(val.controlText), /Unpaid Tax/);
  assert.ok(
    val.pageScrollWidth <= val.viewportWidth,
    'Desktop Wealth view overflowed horizontally',
  );

  // Toggle overlays and timeframe -> verify query parameters
  await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      document.querySelector('[data-testid="wealth-period-1Y"]')?.click();
      document.querySelector('[data-testid="wealth-overlay-rsu"]')?.click();
      document.querySelector('[data-testid="wealth-overlay-tax"]')?.click();
    })()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.ok(
    recordedCalls.some((c) => c.includes('/api/wealth/overview') && c.includes('period=1Y')),
    `Expected 1Y overview request, saw: ${recordedCalls.filter((c) => c.includes('/wealth/')).join(', ')}`,
  );
  assert.ok(
    recordedCalls.some((c) => c.includes('/api/wealth/overview') && c.includes('include_rsu=1')),
    'Expected include_rsu=1 request',
  );
  assert.ok(
    recordedCalls.some((c) => c.includes('/api/wealth/overview') && c.includes('include_tax=1')),
    'Expected include_tax=1 request',
  );
  const partialLabel = await cdp.call('Runtime.evaluate', {
    expression: `(document.querySelector('#root')?.textContent || '').includes('1Y · since 2026-12-18')`,
    returnByValue: true,
  });
  assert.equal(
    (partialLabel.result as { value?: boolean })?.value,
    true,
    'Expected partial history baseline caption',
  );

  // Click account 1 -> routes to /wealth/accounts/1 and shows Account Detail actions
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="wealth-account-row-1"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const detailSnap = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      pathname: window.location.pathname,
      hasDetailHeader: Boolean(document.querySelector('[data-testid="wealth-account-detail-header"]')),
      detailText: document.querySelector('[data-testid="wealth-account-detail-header"]')?.textContent || '',
      allAccountsText: document.querySelector('[data-testid="wealth-all-accounts-btn"]')?.textContent || '',
    }))()`,
    returnByValue: true,
  });
  const detailVal = (detailSnap.result as { value?: Record<string, any> })?.value ?? {};
  assert.equal(detailVal.pathname, '/wealth/accounts/1');
  assert.equal(detailVal.hasDetailHeader, true);
  assert.match(String(detailVal.detailText), /Update Balance/);
  assert.match(String(detailVal.detailText), /Import History/);
  assert.match(String(detailVal.detailText), /Manage Account/);
  assert.equal(String(detailVal.detailText).includes('Settings / Priority'), false);
  assert.equal(String(detailVal.detailText).includes('Both'), false);
  // With +RSU ($150k) and -Tax ($20k) active, All Accounts button keeps household total ($1,330,000.00), not account 1 ($580,000.00)
  assert.match(String(detailVal.allAccountsText), /\$1,330,000\.00/);

  // Manual holding Edit dialog restricts cost basis modes to manual/unavailable
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('button[aria-label="Edit cost basis for SPAXX"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[aria-labelledby="edit-holding-basis-mode"]')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))`,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const modeOptsSnap = await cdp.call('Runtime.evaluate', {
    expression: `Array.from(document.querySelectorAll('[role="listbox"] [role="option"]')).map((el) => el.getAttribute('data-value'))`,
    returnByValue: true,
  });
  assert.deepEqual(
    (modeOptsSnap.result as { value?: string[] })?.value ?? [],
    ['manual', 'unavailable'],
    'Manual holding edit dialog must only expose manual and unavailable cost basis modes',
  );
  // Close listbox and dialog
  await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      document.querySelector('[role="listbox"] [role="option"][data-value="manual"]')?.click();
      Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => (b.textContent || '').trim() === 'Cancel')?.click();
    })()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 120));

  // Switch from brokerage Account 1 to checking Account 2 (delayed 250ms) -> must NOT flash stale Account 1 holdings/chart while loading
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="wealth-account-row-2"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const transientSnap = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      hasDetailLoadingChart: Boolean(document.querySelector('[data-testid="wealth-detail-chart-loading"]')),
      hasHoldingsCard: Boolean(document.querySelector('[data-testid="wealth-holdings-card"]')),
      hasVti: (document.querySelector('#root')?.textContent || '').includes('VTI'),
    }))()`,
    returnByValue: true,
  });
  const transientVal = (transientSnap.result as { value?: Record<string, any> })?.value ?? {};
  assert.equal(
    transientVal.hasDetailLoadingChart,
    true,
    'Account detail must show loading chart while new account overview is in flight',
  );
  assert.equal(
    transientVal.hasHoldingsCard,
    false,
    'Checking account must not flash brokerage holdings card during load',
  );
  assert.equal(transientVal.hasVti, false, 'Checking account must not flash stale VTI row');

  await new Promise((resolve) => setTimeout(resolve, 350));
  const checkingSnap = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      pathname: window.location.pathname,
      hasHoldingsCard: Boolean(document.querySelector('[data-testid="wealth-holdings-card"]')),
      hasVti: (document.querySelector('#root')?.textContent || '').includes('VTI'),
      hasSettledChart: Boolean(document.querySelector('[data-testid="wealth-net-worth-chart"] svg')),
    }))()`,
    returnByValue: true,
  });
  const checkingVal = (checkingSnap.result as { value?: Record<string, any> })?.value ?? {};
  assert.equal(checkingVal.pathname, '/wealth/accounts/2');
  assert.equal(
    checkingVal.hasHoldingsCard,
    false,
    'Checking account must not display brokerage holdings card',
  );
  assert.equal(checkingVal.hasVti, false, 'Checking account must not render stale brokerage rows');
  assert.equal(
    checkingVal.hasSettledChart,
    true,
    'Checking account chart should render once loaded',
  );

  // Open Import History on liability Account 5 -> verify normalization helper note & negative preview
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="wealth-account-row-5"]')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await cdp.call('Runtime.evaluate', {
    expression: `Array.from(document.querySelectorAll('[data-testid="wealth-account-detail-header"] button')).find((b) => (b.textContent || '').includes('Import History'))?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const ta = Array.from(document.querySelectorAll('[role="dialog"] textarea')).find((el) => el.getAttribute('aria-hidden') !== 'true');
      if (!ta) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(ta, '2026-12-01,2500.50');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const liabCsvText = await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[role="dialog"]')?.textContent || ''`,
    returnByValue: true,
  });
  const modalContent = String((liabCsvText.result as { value?: string })?.value ?? '');
  assert.match(modalContent, /normalized to negative/i);
  assert.match(modalContent, /-\$2,500\.50/);

  // 375px mobile viewport check: Accounts Tree collapses behind toggle with zero horizontal overflow
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 375,
    height: 812,
    screenWidth: 375,
    screenHeight: 812,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}/wealth` });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const mobileSnap = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      hasMobileToggle: Boolean(document.querySelector('[data-testid="wealth-mobile-accounts-toggle"]')),
      viewportWidth: window.innerWidth,
      pageScrollWidth: document.documentElement.scrollWidth,
    }))()`,
    returnByValue: true,
  });
  const mobileVal = (mobileSnap.result as { value?: Record<string, any> })?.value ?? {};
  assert.equal(mobileVal.hasMobileToggle, true, 'Expected collapsible Accounts toggle on mobile');
  assert.ok(
    mobileVal.pageScrollWidth <= mobileVal.viewportWidth,
    `Mobile Wealth page overflowed horizontally: ${JSON.stringify(mobileVal)}`,
  );

  const cspRes = await cdp.call('Runtime.evaluate', {
    expression: `window.__cspViolations || []`,
    returnByValue: true,
  });
  assert.deepEqual((cspRes.result as { value?: string[] })?.value ?? [], []);
  assert.deepEqual(uncaughtErrors, []);
});

test('Wealth page renders guided onboarding empty state when no accounts exist', async (t) => {
  const { server, port } = await startWealthTestServer({ empty: true });
  t.after(() => closeServer(server));
  const { debugOrigin } = await launchChrome(t, 'w2fu-wealth-empty-');
  const cdp = await openPage(debugOrigin, 'about:blank');
  t.after(() => cdp.close());

  await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}/wealth` });
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const res = await cdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="wealth-empty-state"]'))`,
      returnByValue: true,
    });
    if ((res.result as { value?: boolean })?.value) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'Expected guided onboarding empty state');

  const textRes = await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="wealth-empty-state"]')?.textContent || ''`,
    returnByValue: true,
  });
  const text = String((textRes.result as { value?: string })?.value ?? '');
  assert.match(text, /SimpleFIN/);
  assert.match(text, /SnapTrade/);
  assert.match(text, /Manual Asset \/ Liability/);
});

test('Wealth non-USD Account Detail renders Holdings summary and Cash Flow KPIs in native currency', async (t) => {
  const { server, port } = await startWealthTestServer({ includeCadBrokerage: true });
  t.after(() => closeServer(server));
  const { debugOrigin } = await launchChrome(t, 'w2fu-wealth-cad-');
  const cdp = await openPage(debugOrigin, 'about:blank');
  t.after(() => cdp.close());

  const uncaughtErrors: string[] = [];
  cdp.on('Runtime.exceptionThrown', (params) => {
    uncaughtErrors.push(JSON.stringify(params));
  });

  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    screenWidth: 1440,
    screenHeight: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}/wealth/accounts/6` });

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const res = await cdp.call('Runtime.evaluate', {
      expression: `Boolean(
        document.querySelector('[data-testid="wealth-account-detail-header"]') &&
        document.querySelector('[data-testid="wealth-holdings-card"]') &&
        document.querySelector('[data-testid="wealth-transactions-card"]') &&
        (document.querySelector('[data-testid="wealth-holdings-card"]')?.textContent || '').includes('XIU')
      )`,
      returnByValue: true,
    });
    if ((res.result as { value?: boolean })?.value) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'Non-USD Account Detail view did not render in time');

  const snap = await cdp.call('Runtime.evaluate', {
    expression: `(() => {
      const holdingsHeader =
        document.querySelector('[data-testid="wealth-holdings-card"]')?.textContent || '';
      const txCard =
        document.querySelector('[data-testid="wealth-transactions-card"]')?.textContent || '';
      return { holdingsHeader, txCard, csp: window.__cspViolations || [] };
    })()`,
    returnByValue: true,
  });
  const val = (snap.result as { value?: { holdingsHeader: string; txCard: string; csp: string[] } })
    ?.value ?? { holdingsHeader: '', txCard: '', csp: [] };

  assert.match(val.holdingsHeader, /CAD 25,000\.00/);
  assert.match(val.holdingsHeader, /\+CAD 1,500\.00/);
  assert.match(val.holdingsHeader, /\+CAD 5,000\.00/);
  assert.ok(
    !val.holdingsHeader.includes('$'),
    `Expected non-USD holdings card to omit '$', got: ${val.holdingsHeader}`,
  );

  assert.match(val.txCard, /CAD 3,000\.00/);
  assert.match(val.txCard, /CAD 500\.00/);
  assert.match(val.txCard, /\+CAD 2,500\.00/);
  assert.ok(
    !val.txCard.includes('$'),
    `Expected non-USD transactions card to omit '$', got: ${val.txCard}`,
  );

  assert.deepEqual(val.csp, []);
  assert.deepEqual(uncaughtErrors, []);
});

test('Wealth 3-KPI Accessible Strip and 4-Year Projection sub-tab render cleanly without CSP violations', async (t) => {
  const { server, port, recordedCalls } = await startWealthTestServer();
  t.after(() => closeServer(server));
  const { debugOrigin } = await launchChrome(t, 'w2fu-wealth-proj-');
  const cdp = await openPage(debugOrigin, 'about:blank');
  t.after(() => cdp.close());

  const uncaughtErrors: string[] = [];
  cdp.on('Runtime.exceptionThrown', (params) => {
    uncaughtErrors.push(JSON.stringify(params));
  });

  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    screenWidth: 1440,
    screenHeight: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url: `http://127.0.0.1:${port}/wealth` });

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const res = await cdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="wealth-3kpi-strip"]'))`,
      returnByValue: true,
    });
    if ((res.result as { value?: boolean })?.value) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, '3-KPI strip did not render in time');

  const kpiSnap = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      totalText: document.querySelector('[data-testid="wealth-kpi-total"]')?.textContent || '',
      accessibleText: document.querySelector('[data-testid="wealth-kpi-accessible"]')?.textContent || '',
      retirementText: document.querySelector('[data-testid="wealth-kpi-retirement"]')?.textContent || '',
    }))()`,
    returnByValue: true,
  });
  const kpis = (kpiSnap.result as { value?: Record<string, string> })?.value ?? {};
  assert.match(kpis.totalText ?? '', /\$1,200,000\.00/);
  assert.match(kpis.accessibleText ?? '', /\$600,000\.00/);
  assert.match(kpis.retirementText ?? '', /\$600,000\.00/);

  // Click Readily Accessible KPI -> triggers wealth_scope=accessible fetch
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="wealth-kpi-accessible"] button')?.click()`,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.ok(
    recordedCalls.some(
      (c) => c.includes('/api/wealth/overview') && c.includes('wealth_scope=accessible'),
    ),
    `Expected wealth_scope=accessible request, saw: ${recordedCalls.join(', ')}`,
  );

  // Switch to 4-Year Projection sub-tab
  await cdp.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="wealth-subtab-projection"]')?.click()`,
  });
  let projReady = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const res = await cdp.call('Runtime.evaluate', {
      expression: `Boolean(document.querySelector('[data-testid="wealth-projection-view"]') && document.querySelector('[data-testid="wealth-projection-chart"] svg'))`,
      returnByValue: true,
    });
    if ((res.result as { value?: boolean })?.value) {
      projReady = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(projReady, true, '4-Year Projection view & SVG chart did not render in time');

  const projSnap = await cdp.call('Runtime.evaluate', {
    expression: `(() => ({
      pathname: window.location.pathname,
      text: document.querySelector('[data-testid="wealth-projection-view"]')?.textContent || '',
      csp: window.__cspViolations || [],
    }))()`,
    returnByValue: true,
  });
  const projVal = (projSnap.result as { value?: { pathname: string; text: string; csp: string[] } })
    ?.value ?? { pathname: '', text: '', csp: [] };
  assert.equal(projVal.pathname, '/wealth/projection');
  assert.match(projVal.text, /Projection Inputs/);
  assert.match(projVal.text, /Year 1/);
  assert.match(projVal.text, /Year 4/);
  assert.deepEqual(projVal.csp, []);
  assert.deepEqual(uncaughtErrors, []);
});
