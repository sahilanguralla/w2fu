import { randomUUID } from 'node:crypto';
import type {
  AccountKind,
  AccountRecord,
  AccountSubtype,
  ActualBudgetConnectionRecord,
  ActualBudgetPayeeRecord,
  ArchiveAccountResponse,
  DocumentPageRecord,
  DocumentRecord,
  DuplicateResolveAction,
  EstimatedPaymentRecord,
  ExtractionStatus,
  HouseholdSettings,
  IgnoredMissingPeriodRecord,
  LabelMappingRecord,
  LineItemAuditRecord,
  LineItemRecord,
  MoveLogRecord,
  PriorYearReturnRecord,
  ReconciliationStatus,
  RestoreAccountResponse,
  RsuGrantRecord,
  RsuVestRecord,
  SpendCategorizationRuleRecord,
  SpendCategoryRecord,
  SyncRunRecord,
  SyncRunStats,
  TaxConfig,
  TaxWrapper,
  WealthBalanceSnapshotRecord,
  WealthConnectionRecord,
  WealthDataSource,
  WealthHoldingRecord,
  WealthHoldingSnapshotRecord,
  WealthProviderAccountRecord,
  WealthSyncRunRecord,
  WealthTransactionRecord,
} from '@w2fu/shared';
import {
  AccountRestoreConflictError,
  type ActiveSessionRecord,
  ActualBudgetConnectionWithCredentialsRecord,
  BatchUpdateWealthTransactionCategoryInput,
  CreateEstimatedPaymentInput,
  CreateSpendCategorizationRuleInput,
  CreateSpendCategoryInput,
  CreateWealthConnectionInput,
  CreateWealthSyncRunInput,
  DatabasePort,
  DocumentPageInput,
  FinishWealthSyncRunInput,
  LineItemInsertInput,
  ListDocumentsOptions,
  ListLineItemsOptions,
  ListSpendCategoriesOptions,
  ListSpendCategorizationRulesOptions,
  ListWealthBalanceSnapshotsOptions,
  ListWealthConnectionsOptions,
  ListWealthHoldingSnapshotsOptions,
  ListWealthHoldingsOptions,
  ListWealthProviderAccountsOptions,
  ListWealthSyncRunsOptions,
  ListWealthTransactionsOptions,
  ListWealthTransactionsResult,
  OverrideLineItemDbInput,
  RecordMoveLogInput,
  SaveDocumentParseInput,
  SchemaReadinessResult,
  SessionRecord,
  SyncActualBudgetSnapshotInput,
  SyncActualBudgetSnapshotResult,
  TaxConfigRow,
  UpdateAccountInput,
  UpdateActualBudgetConnectionSyncStateInput,
  UpdateDocumentPathInput,
  UpdateRsuGrantInput,
  UpdateRsuVestInput,
  UpdateSpendCategorizationRuleInput,
  UpdateWealthConnectionSyncStateInput,
  UpdateWealthHoldingInput,
  UpdateWealthProviderAccountLinkInput,
  UpdateWealthTransactionCategoryInput,
  UpdateWealthTransactionInput,
  UpsertAccountInput,
  UpsertActualBudgetConnectionInput,
  UpsertDocumentInput,
  UpsertLabelMappingInput,
  UpsertPriorYearInput,
  UpsertRsuGrantInput,
  UpsertRsuVestInput,
  UpsertWealthBalanceSnapshotInput,
  UpsertWealthHoldingInput,
  UpsertWealthHoldingSnapshotInput,
  UpsertWealthProviderAccountInput,
  UpsertWealthTransactionInput,
  UserRecord,
  UserWithPasswordRecord,
  WealthConnectionWithCredentialsRecord,
} from '../../src/types/db.js';
import {
  BUILTIN_SPEND_CATEGORIES,
  deterministicCategoryColor,
} from '../../src/spends/spends-repository.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clone<T>(val: T): T {
  return structuredClone(val);
}

function stripNul(text: string): string {
  return text.replaceAll('\x00', '');
}

function stripNulJson<T>(value: T): T {
  if (typeof value === 'string') {
    return stripNul(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripNulJson(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[stripNul(k)] = stripNulJson(v);
    }
    return out as T;
  }
  return value;
}

function toIsoDate(val: string | Date | null | undefined): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

function toIsoTs(val: string | Date | null | undefined): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function defaultHouseholdSettings(): HouseholdSettings {
  return {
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
  };
}

function defaultAccountKindForWrapper(wrapper: TaxWrapper): AccountKind {
  if (wrapper === 'credit_card' || wrapper === 'loan_mortgage' || wrapper === 'other_liability') {
    return 'liability';
  }
  return 'asset';
}

function defaultAccountSubtypeForWrapper(wrapper: TaxWrapper): AccountSubtype {
  switch (wrapper) {
    case 'credit_card':
      return 'credit_card';
    case 'hsa':
      return 'hsa';
    case '529':
      return '529';
    case 'tax_deferred_401k_ira':
    case 'roth':
      return 'retirement';
    case 'real_estate':
      return 'real_estate';
    case 'loan_mortgage':
      return 'loan';
    default:
      return 'general';
  }
}

function stripEncryptedCredentials(
  row: WealthConnectionWithCredentialsRecord,
): WealthConnectionRecord {
  const safe = clone(row) as Partial<WealthConnectionWithCredentialsRecord>;
  delete safe.encrypted_credentials;
  return safe as WealthConnectionRecord;
}

export class FakeDatabase implements DatabasePort {
  public users = new Map<string, UserWithPasswordRecord>();

  public usersById = new Map<number, UserWithPasswordRecord>();

  public sessions = new Map<string, SessionRecord>();

  public documents = new Map<string, DocumentRecord>();

  public documentPages = new Map<string, DocumentPageRecord[]>();

  public syncRuns: SyncRunRecord[] = [];

  public accounts = new Map<number, AccountRecord>();

  public lineItems = new Map<number, LineItemRecord>();

  public lineItemAudit: LineItemAuditRecord[] = [];

  public labelMappings: LabelMappingRecord[] = [];

  public moveLogs: MoveLogRecord[] = [];

  public taxConfigs = new Map<number, TaxConfigRow>();

  public priorYearReturns = new Map<number, PriorYearReturnRecord>();

  public rsuGrants = new Map<number, RsuGrantRecord>();

  public rsuVests = new Map<number, RsuVestRecord>();

  public estimatedPayments = new Map<number, EstimatedPaymentRecord>();

  public appSettings = new Map<string, Record<string, unknown>>();

  public ignoredMissingPeriods: IgnoredMissingPeriodRecord[] = [];

  public wealthConnections = new Map<number, WealthConnectionWithCredentialsRecord>();

  public wealthProviderAccounts = new Map<number, WealthProviderAccountRecord>();

  public wealthBalanceSnapshots = new Map<string, WealthBalanceSnapshotRecord>();

  public wealthHoldings = new Map<number, WealthHoldingRecord>();

  public wealthHoldingSnapshots = new Map<string, WealthHoldingSnapshotRecord>();

  public wealthTransactions = new Map<number, WealthTransactionRecord>();

  public wealthSyncRuns = new Map<number, WealthSyncRunRecord>();

  public actualBudgetConnections = new Map<number, ActualBudgetConnectionWithCredentialsRecord>();

  public spendCategories = new Map<number, SpendCategoryRecord>();

  public actualBudgetPayees = new Map<number, ActualBudgetPayeeRecord>();

  public spendCategorizationRules = new Map<number, SpendCategorizationRuleRecord>();

  public householdSettings: HouseholdSettings = defaultHouseholdSettings();

  public raiseOnList: Error | null = null;

  public missingSchemaTables: string[] = [];

  public raiseOnSchemaReadiness: Error | null = null;

  public closed = false;

  public events: string[] = [];

  private nextUserId = 1;

  private nextSessionId = 1;

  private nextAccountId = 1;

  private nextLineItemId = 1;

  private nextAuditId = 1;

  private nextMappingId = 1;

  private nextIgnoredPeriodId = 1;

  private nextMoveId = 1;

  private nextGrantId = 1;

  private nextVestId = 1;

  private nextActualConnId = 1;

  private nextSpendCategoryId = 1;

  private nextActualPayeeId = 1;

  private nextSpendRuleId = 1;

  constructor() {
    const now = new Date().toISOString();
    for (const def of BUILTIN_SPEND_CATEGORIES) {
      const id = this.nextSpendCategoryId++;
      this.spendCategories.set(id, {
        id,
        connection_id: null,
        name: def.name,
        group_name: def.group_name,
        color: def.color,
        source: 'builtin',
        external_id: null,
        is_income: false,
        is_hidden: false,
        sort_order: def.sort_order,
        created_at: now,
        updated_at: now,
      });
    }
  }

  private nextPaymentId = 1;

  private nextPageId = 1;

  private nextWealthConnectionId = 1;

  private nextWealthProviderAccountId = 1;

  private nextWealthBalanceSnapshotId = 1;

  private nextWealthHoldingId = 1;

  private nextWealthHoldingSnapshotId = 1;

  private nextWealthTransactionId = 1;

  private nextWealthSyncRunId = 1;

  async open(): Promise<void> {
    this.closed = false;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.events.push('db_closed');
  }

  async initSchema(): Promise<void> {
    // No-op for in-memory fake
  }

  async checkSchemaReadiness(requiredTables?: readonly string[]): Promise<SchemaReadinessResult> {
    this.events.push('check_schema_readiness');
    if (this.raiseOnSchemaReadiness) {
      throw this.raiseOnSchemaReadiness;
    }
    const missing = requiredTables
      ? this.missingSchemaTables.filter((t) => requiredTables.includes(t))
      : [...this.missingSchemaTables];
    return {
      ready: missing.length === 0,
      missingTables: missing,
    };
  }

  async ensureAdminUser(username: string, passwordHash: string): Promise<UserRecord> {
    const existing = this.users.get(username);
    if (!existing) {
      const now = new Date().toISOString();
      const user: UserWithPasswordRecord = {
        id: this.nextUserId++,
        username,
        password_hash: passwordHash,
        role: 'admin',
        is_active: true,
        created_at: now,
        updated_at: now,
      };
      this.users.set(username, user);
      this.usersById.set(user.id, user);
    }
    const stored = this.users.get(username)!;
    return clone({
      id: stored.id,
      username: stored.username,
      role: stored.role,
      is_active: stored.is_active,
      created_at: stored.created_at,
      updated_at: stored.updated_at,
    });
  }

  async getUserByUsername(username: string): Promise<UserWithPasswordRecord | null> {
    const u = this.users.get(username);
    return u ? clone(u) : null;
  }

  async createSession(
    userId: number,
    tokenHash: string,
    csrfToken: string,
    expiresAt: Date,
  ): Promise<SessionRecord> {
    const now = new Date().toISOString();
    const row: SessionRecord = {
      id: this.nextSessionId++,
      user_id: userId,
      token_hash: tokenHash,
      csrf_token: csrfToken,
      expires_at: expiresAt.toISOString(),
      created_at: now,
    };
    this.sessions.set(tokenHash, row);
    return clone(row);
  }

  async getSessionByTokenHash(tokenHash: string): Promise<ActiveSessionRecord | null> {
    const sess = this.sessions.get(tokenHash);
    if (!sess) return null;
    const user = this.usersById.get(sess.user_id);
    if (!user || !user.is_active) return null;
    if (new Date(sess.expires_at).getTime() <= Date.now()) return null;
    return clone({
      ...sess,
      username: user.username,
      role: user.role,
      is_active: user.is_active,
    });
  }

  async deleteUserSessions(userId: number): Promise<void> {
    for (const [k, v] of this.sessions.entries()) {
      if (v.user_id === userId) {
        this.sessions.delete(k);
      }
    }
  }

  async upsertDocument(doc: UpsertDocumentInput): Promise<DocumentRecord> {
    const now = new Date().toISOString();
    const ncPath = doc.nextcloud_path ?? null;
    if (ncPath !== null) {
      for (const existing of this.documents.values()) {
        if (existing.nextcloud_path === ncPath && existing.sha256 !== doc.sha256) {
          existing.nextcloud_path = null;
          if (existing.status !== 'archived_duplicate' && existing.status !== 'archived_user') {
            existing.status = 'archived_missing_in_nextcloud';
          }
          existing.updated_at = now;
        }
      }
    }

    let existingBySha: DocumentRecord | undefined;
    for (const d of this.documents.values()) {
      if (d.sha256 === doc.sha256) {
        existingBySha = d;
        break;
      }
    }

    if (existingBySha) {
      existingBySha.nextcloud_path = ncPath ?? existingBySha.nextcloud_path;
      existingBySha.nextcloud_etag = doc.nextcloud_etag ?? existingBySha.nextcloud_etag;
      existingBySha.original_filename = doc.original_filename;
      existingBySha.cache_filename = doc.cache_filename;
      existingBySha.tax_year = doc.tax_year ?? existingBySha.tax_year;
      existingBySha.folder_path = doc.folder_path ?? '';
      existingBySha.status = doc.status ?? 'active';
      existingBySha.last_synced_at = toIsoTs(doc.last_synced_at) ?? existingBySha.last_synced_at;
      existingBySha.updated_at = now;
      return clone(existingBySha);
    }

    const id = doc.id ? (UUID_RE.test(doc.id) ? doc.id.toLowerCase() : '') : randomUUID();
    if (!id) throw new Error('Invalid document UUID');

    const record: DocumentRecord = {
      id,
      sha256: doc.sha256,
      nextcloud_path: ncPath,
      nextcloud_etag: doc.nextcloud_etag ?? null,
      original_filename: doc.original_filename,
      cache_filename: doc.cache_filename,
      size_bytes: doc.size_bytes,
      tax_year: doc.tax_year ?? null,
      folder_path: doc.folder_path ?? '',
      source: doc.source,
      status: doc.status ?? 'active',
      extraction_status: doc.extraction_status ?? 'pending',
      page_count: doc.page_count ?? 0,
      text_char_count: doc.text_char_count ?? 0,
      extraction_error: doc.extraction_error ? stripNul(doc.extraction_error) : null,
      account_id: doc.account_id ?? null,
      last_synced_at: toIsoTs(doc.last_synced_at),
      doc_owner: null,
      doc_category: null,
      institution: null,
      parser_name: null,
      parser_version: null,
      parse_status: 'pending',
      parse_metadata_json: {},
      parsed_at: null,
      duplicate_of_document_id: null,
      created_at: now,
      updated_at: now,
    };
    this.documents.set(record.id, record);
    return clone(record);
  }

  async getDocument(docId: string): Promise<DocumentRecord | null> {
    if (!UUID_RE.test(docId)) return null;
    const d = this.documents.get(docId.toLowerCase()) ?? this.documents.get(docId);
    return d ? clone(d) : null;
  }

  async getDocumentBySha256(sha256: string): Promise<DocumentRecord | null> {
    for (const d of this.documents.values()) {
      if (d.sha256 === sha256) return clone(d);
    }
    return null;
  }

  async getDocumentByNextcloudPath(nextcloudPath: string): Promise<DocumentRecord | null> {
    for (const d of this.documents.values()) {
      if (d.nextcloud_path === nextcloudPath) return clone(d);
    }
    return null;
  }

  async listDocuments(opts?: ListDocumentsOptions): Promise<DocumentRecord[]> {
    if (this.raiseOnList) throw this.raiseOnList;
    const taxYear = opts?.taxYear ?? null;
    const status = opts?.status ?? null;
    const includeArchived = opts?.includeArchived ?? false;

    const docs = Array.from(this.documents.values()).filter((d) => {
      if (taxYear !== null && d.tax_year !== taxYear) return false;
      if (status !== null) return d.status === status;
      if (!includeArchived && d.status !== 'active') return false;
      return true;
    });

    docs.sort((a, b) => {
      const ay = a.tax_year ?? -1;
      const by = b.tax_year ?? -1;
      if (ay !== by) return by - ay;
      if (a.folder_path !== b.folder_path) return a.folder_path < b.folder_path ? -1 : 1;
      return a.original_filename < b.original_filename
        ? -1
        : a.original_filename > b.original_filename
          ? 1
          : 0;
    });
    return clone(docs);
  }

  async markMissingDocuments(presentPaths: Set<string>): Promise<number> {
    let count = 0;
    const now = new Date().toISOString();
    for (const d of this.documents.values()) {
      if (
        d.status === 'active' &&
        d.nextcloud_path !== null &&
        !presentPaths.has(d.nextcloud_path)
      ) {
        d.status = 'archived_missing_in_nextcloud';
        d.updated_at = now;
        count += 1;
      }
    }
    return count;
  }

  async saveExtraction(
    docId: string,
    pages: DocumentPageInput[],
    extractionStatus: ExtractionStatus,
    pageCount: number,
    textCharCount: number,
    errorMessage?: string | null,
  ): Promise<void> {
    if (!UUID_RE.test(docId)) throw new Error('Invalid document UUID');
    const doc = this.documents.get(docId);
    if (!doc) throw new Error(`Document not found: ${docId}`);

    doc.extraction_status = extractionStatus;
    doc.page_count = pageCount;
    doc.text_char_count = textCharCount;
    doc.extraction_error = errorMessage ? stripNul(errorMessage) : null;
    doc.updated_at = new Date().toISOString();

    const now = new Date().toISOString();
    const storedPages: DocumentPageRecord[] = pages.map((p) => ({
      id: this.nextPageId++,
      document_id: docId,
      page_number: p.page_number,
      raw_text: stripNul(String(p.raw_text ?? '')),
      tables_json: stripNulJson(p.tables_json ?? p.tables ?? []),
      created_at: now,
    }));
    storedPages.sort((a, b) => a.page_number - b.page_number);
    this.documentPages.set(docId, storedPages);
  }

  async getDocumentPages(docId: string): Promise<DocumentPageRecord[]> {
    if (!UUID_RE.test(docId)) return [];
    const pages = this.documentPages.get(docId) ?? [];
    return clone(pages);
  }

  async updateDocumentTaxYear(docId: string, taxYear: number | null): Promise<boolean> {
    if (!UUID_RE.test(docId)) return false;
    const doc = this.documents.get(docId);
    if (!doc) return false;
    doc.tax_year = taxYear;
    doc.updated_at = new Date().toISOString();
    return true;
  }

  async saveDocumentParse(
    docId: string,
    opts: SaveDocumentParseInput,
  ): Promise<DocumentRecord | null> {
    if (!UUID_RE.test(docId)) throw new Error('Invalid document UUID');
    const doc = this.documents.get(docId);
    if (!doc) return null;
    const now = new Date().toISOString();
    doc.doc_owner = opts.docOwner;
    doc.doc_category = opts.docCategory;
    doc.institution = opts.institution ? stripNul(opts.institution) : opts.institution;
    doc.parser_name = opts.parserName;
    doc.parser_version = opts.parserVersion;
    doc.parse_status = opts.parseStatus;
    doc.parse_metadata_json = stripNulJson(opts.parseMetadataJson);
    if (opts.accountId !== undefined && opts.accountId !== null) {
      doc.account_id = opts.accountId;
    }
    if (opts.taxYear !== undefined && opts.taxYear !== null) {
      doc.tax_year = opts.taxYear;
    }
    doc.parsed_at = now;
    doc.updated_at = now;
    return clone(doc);
  }

  async updateDocumentPathAfterMove(
    docId: string,
    opts: UpdateDocumentPathInput,
  ): Promise<DocumentRecord | null> {
    if (!UUID_RE.test(docId)) throw new Error('Invalid document UUID');
    const doc = this.documents.get(docId);
    if (!doc) return null;
    doc.nextcloud_path = stripNul(opts.nextcloudPath);
    doc.folder_path = stripNul(opts.folderPath);
    doc.original_filename = stripNul(opts.originalFilename);
    if (opts.taxYear !== null && opts.taxYear !== undefined) {
      doc.tax_year = opts.taxYear;
    }
    if (opts.nextcloudEtag !== null && opts.nextcloudEtag !== undefined) {
      doc.nextcloud_etag = opts.nextcloudEtag;
    }
    doc.updated_at = new Date().toISOString();
    return clone(doc);
  }

  async createSyncRun(trigger: string): Promise<number> {
    const row: SyncRunRecord = {
      id: this.syncRuns.length + 1,
      trigger,
      status: 'running',
      stats_json: {},
      error_message: null,
      started_at: new Date().toISOString(),
      finished_at: null,
    };
    this.syncRuns.push(row);
    return row.id;
  }

  async finishSyncRun(
    runId: number,
    status: 'success' | 'error',
    statsJson: SyncRunStats,
    errorMessage?: string | null,
  ): Promise<void> {
    const run = this.syncRuns.find((r) => r.id === runId);
    if (run) {
      run.status = status;
      run.stats_json = clone(statsJson);
      run.error_message = errorMessage ? stripNul(errorMessage) : null;
      run.finished_at = new Date().toISOString();
    }
  }

  async getLatestSyncRun(): Promise<SyncRunRecord | null> {
    const last = this.syncRuns.at(-1);
    return last ? clone(last) : null;
  }

  async listAccounts(opts?: {
    activeOnly?: boolean;
    includeArchived?: boolean;
  }): Promise<AccountRecord[]> {
    const activeOnly = opts?.activeOnly ?? false;
    const includeArchived = opts?.includeArchived ?? false;
    const rows = Array.from(this.accounts.values()).filter((a) => {
      if (!activeOnly && !includeArchived) return true;
      if (a.is_active) return true;
      if (
        includeArchived &&
        a.assumptions_json?.archived_reason === 'user' &&
        (a.assumptions_json?.merged_into_account_id === undefined ||
          a.assumptions_json?.merged_into_account_id === null)
      ) {
        return true;
      }
      return false;
    });
    rows.sort((a, b) => {
      if (a.owner !== b.owner) return a.owner < b.owner ? -1 : 1;
      if (a.institution !== b.institution) return a.institution < b.institution ? -1 : 1;
      if (a.account_last4 !== b.account_last4) return a.account_last4 < b.account_last4 ? -1 : 1;
      return a.id - b.id;
    });
    return clone(rows);
  }

  async getAccount(accountId: number): Promise<AccountRecord | null> {
    const row = this.accounts.get(accountId);
    return row ? clone(row) : null;
  }

  async upsertAccount(input: UpsertAccountInput): Promise<AccountRecord> {
    const cleanInst = stripNul(input.institution.trim());
    const cleanLabel = stripNul(input.account_label.trim());
    const cleanLast4 = stripNul((input.account_last4 ?? '').trim());
    const cleanPlan = stripNul((input.plan_number ?? '').trim());
    const cleanDisambiguator = stripNul((input.disambiguator ?? '').trim());
    const owner = input.owner ?? 'joint';
    const taxWrapper = input.tax_wrapper ?? 'taxable';

    for (const existing of this.accounts.values()) {
      if (
        existing.institution.toLowerCase() === cleanInst.toLowerCase() &&
        existing.account_last4 === cleanLast4 &&
        existing.owner === owner &&
        existing.plan_number === cleanPlan &&
        (existing.disambiguator ?? '') === cleanDisambiguator
      ) {
        return clone(existing);
      }
    }

    const now = new Date().toISOString();
    const row: AccountRecord = {
      id: this.nextAccountId++,
      institution: cleanInst,
      account_label: cleanLabel,
      account_last4: cleanLast4,
      owner,
      tax_wrapper: taxWrapper,
      plan_number: cleanPlan,
      disambiguator: cleanDisambiguator,
      is_active: input.is_active ?? true,
      assumptions_json: stripNulJson(input.assumptions_json ?? {}),
      account_kind: input.account_kind ?? defaultAccountKindForWrapper(taxWrapper),
      account_subtype: input.account_subtype ?? defaultAccountSubtypeForWrapper(taxWrapper),
      rsu_balance_mode: input.rsu_balance_mode ?? 'full_balance',
      source_kind: input.source_kind ?? 'document',
      include_in_net_worth: input.include_in_net_worth ?? true,
      currency: stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD',
      balance_source_priority: input.balance_source_priority ?? 'snaptrade_first',
      holdings_source_priority: input.holdings_source_priority ?? 'snaptrade_first',
      transactions_source_priority: input.transactions_source_priority ?? 'snaptrade_first',
      created_at: now,
      updated_at: now,
    };
    this.accounts.set(row.id, row);
    return clone(row);
  }

  async updateAccount(accountId: number, input: UpdateAccountInput): Promise<AccountRecord | null> {
    const existing = this.accounts.get(accountId);
    if (!existing) return null;
    if (input.parent_account_id !== undefined) {
      if (input.parent_account_id != null) {
        const parent = this.accounts.get(input.parent_account_id);
        const card = (account: AccountRecord) =>
          account.tax_wrapper === 'credit_card' || account.account_subtype === 'credit_card';
        if (
          !parent?.is_active ||
          parent.parent_account_id != null ||
          !card(parent) ||
          !card(existing) ||
          parent.id === accountId ||
          parent.currency !== existing.currency
        )
          throw new Error('Invalid primary credit card');
      }
      if (
        input.include_in_net_worth == null &&
        input.parent_account_id !== (existing.parent_account_id ?? null)
      )
        existing.include_in_net_worth = input.parent_account_id == null;
      existing.parent_account_id = input.parent_account_id;
    }
    if (input.account_label !== undefined && input.account_label !== null) {
      existing.account_label = stripNul(input.account_label.trim());
    }
    if (input.owner !== undefined && input.owner !== null) {
      existing.owner = input.owner;
    }
    if (input.tax_wrapper !== undefined && input.tax_wrapper !== null) {
      existing.tax_wrapper = input.tax_wrapper;
    }
    if (input.plan_number !== undefined && input.plan_number !== null) {
      existing.plan_number = stripNul(input.plan_number.trim());
    }
    if (input.assumptions_json !== undefined && input.assumptions_json !== null) {
      existing.assumptions_json = stripNulJson(input.assumptions_json);
    }
    if (input.is_active !== undefined && input.is_active !== null) {
      existing.is_active = Boolean(input.is_active);
    }
    if (input.account_kind !== undefined && input.account_kind !== null) {
      existing.account_kind = input.account_kind;
    }
    if (input.account_subtype !== undefined && input.account_subtype !== null) {
      existing.account_subtype = input.account_subtype;
    }
    if (input.rsu_balance_mode !== undefined && input.rsu_balance_mode !== null) {
      existing.rsu_balance_mode = input.rsu_balance_mode;
    }
    if (input.disambiguator !== undefined && input.disambiguator !== null) {
      existing.disambiguator = stripNul(input.disambiguator.trim());
    }
    if (input.source_kind !== undefined && input.source_kind !== null) {
      existing.source_kind = input.source_kind;
    }
    if (input.include_in_net_worth !== undefined && input.include_in_net_worth !== null) {
      existing.include_in_net_worth = Boolean(input.include_in_net_worth);
    }
    if (input.currency !== undefined && input.currency !== null) {
      existing.currency = stripNul(input.currency.trim().toUpperCase()) || 'USD';
    }
    if (input.balance_source_priority !== undefined && input.balance_source_priority !== null) {
      existing.balance_source_priority = input.balance_source_priority;
    }
    if (input.holdings_source_priority !== undefined && input.holdings_source_priority !== null) {
      existing.holdings_source_priority = input.holdings_source_priority;
    }
    if (
      input.transactions_source_priority !== undefined &&
      input.transactions_source_priority !== null
    ) {
      existing.transactions_source_priority = input.transactions_source_priority;
    }
    existing.updated_at = new Date().toISOString();
    return clone(existing);
  }

  async archiveAccount(accountId: number): Promise<ArchiveAccountResponse | null> {
    const id = Math.trunc(accountId);
    const existing = this.accounts.get(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    existing.is_active = false;
    existing.parent_account_id = null;
    for (const account of this.accounts.values())
      if (account.parent_account_id === id) {
        account.parent_account_id = null;
        account.include_in_net_worth = true;
      }
    for (const tx of this.wealthTransactions.values())
      if (
        tx.account_id === id ||
        (tx.duplicate_of_tx_id != null &&
          this.wealthTransactions.get(tx.duplicate_of_tx_id)?.account_id === id)
      )
        tx.duplicate_of_tx_id = null;
    existing.assumptions_json = {
      ...(existing.assumptions_json ?? {}),
      archived_at: now,
      archived_reason: 'user',
    };
    existing.updated_at = now;

    const ignoredIds: number[] = [];
    for (const pa of this.wealthProviderAccounts.values()) {
      if (
        pa.canonical_account_id === id &&
        (pa.sync_status === 'linked' || pa.sync_status === 'pending_review')
      ) {
        pa.sync_status = 'ignored';
        pa.canonical_account_id = null;
        pa.metadata_json = {
          ...(pa.metadata_json ?? {}),
          archived_from_account_id: id,
        };
        pa.updated_at = now;
        ignoredIds.push(pa.id);
      }
    }

    let linkedDocumentCount = 0;
    for (const doc of this.documents.values()) {
      if (doc.account_id === id && doc.status === 'active') {
        linkedDocumentCount += 1;
      }
    }

    return {
      account: clone(existing),
      ignored_provider_account_ids: ignoredIds,
      linked_document_count: linkedDocumentCount,
    };
  }

  async restoreAccount(accountId: number): Promise<RestoreAccountResponse | null> {
    const id = Math.trunc(accountId);
    const existing = this.accounts.get(id);
    if (!existing) return null;

    if (existing.is_active) {
      return {
        account: clone(existing),
        relinked_provider_account_ids: [],
      };
    }

    const prevAssumptions = { ...(existing.assumptions_json ?? {}) };
    if (
      prevAssumptions.merged_into_account_id !== undefined &&
      prevAssumptions.merged_into_account_id !== null
    ) {
      throw new AccountRestoreConflictError('Merged duplicate accounts cannot be restored');
    }
    if (prevAssumptions.archived_reason !== 'user') {
      throw new AccountRestoreConflictError('Legacy inactive accounts cannot be restored');
    }

    const now = new Date().toISOString();
    delete prevAssumptions.archived_at;
    delete prevAssumptions.archived_reason;
    existing.is_active = true;
    existing.assumptions_json = prevAssumptions;
    existing.updated_at = now;

    const relinkedIds: number[] = [];
    for (const pa of this.wealthProviderAccounts.values()) {
      if (
        pa.sync_status === 'ignored' &&
        pa.canonical_account_id === null &&
        Number(pa.metadata_json?.archived_from_account_id) === id &&
        this.wealthConnections.has(pa.connection_id)
      ) {
        pa.sync_status = 'linked';
        pa.canonical_account_id = id;
        const nextMeta = { ...(pa.metadata_json ?? {}) };
        delete nextMeta.archived_from_account_id;
        pa.metadata_json = nextMeta;
        pa.updated_at = now;
        relinkedIds.push(pa.id);
      }
    }

    return {
      account: clone(existing),
      relinked_provider_account_ids: relinkedIds,
    };
  }

  async replaceDocumentLineItems(
    docId: string,
    items: LineItemInsertInput[],
    opts?: { preserveOverridden?: boolean },
  ): Promise<LineItemRecord[]> {
    if (!UUID_RE.test(docId)) throw new Error('Invalid document UUID');
    const preserveOverridden = opts?.preserveOverridden ?? true;
    for (const [id, item] of this.lineItems.entries()) {
      if (item.document_id === docId) {
        if (!preserveOverridden || item.confidence_status !== 'overridden') {
          this.lineItems.delete(id);
        }
      }
    }

    const now = new Date().toISOString();
    const inserted: LineItemRecord[] = [];
    for (const item of items) {
      const rec: LineItemRecord = {
        id: this.nextLineItemId++,
        document_id: docId,
        account_id: item.account_id ?? null,
        tax_year: item.tax_year,
        page_number: item.page_number ?? null,
        category: stripNul(item.category),
        label: stripNul(item.label),
        raw_line:
          item.raw_line !== undefined && item.raw_line !== null ? stripNul(item.raw_line) : null,
        amount_cents: item.amount_cents,
        owner: item.owner ?? 'joint',
        jurisdiction: item.jurisdiction ?? 'all',
        state_code:
          item.state_code !== undefined && item.state_code !== null
            ? stripNul(item.state_code)
            : null,
        taxable_fed: item.taxable_fed ?? true,
        taxable_ca: item.taxable_ca ?? true,
        taxable_ny: item.taxable_ny ?? false,
        taxable_fica: item.taxable_fica ?? false,
        amount_scope: item.amount_scope ?? 'period',
        pay_period_start: toIsoDate(item.pay_period_start),
        pay_period_end: toIsoDate(item.pay_period_end),
        parser_tier: item.parser_tier ?? 'tier1',
        confidence_status: item.confidence_status ?? 'confirmed',
        reconciliation_status: item.reconciliation_status ?? 'active',
        reconciliation_note:
          item.reconciliation_note !== undefined && item.reconciliation_note !== null
            ? stripNul(item.reconciliation_note)
            : null,
        explanation:
          item.explanation !== undefined && item.explanation !== null
            ? stripNul(item.explanation)
            : null,
        statement_date: toIsoDate(item.statement_date),
        source_metadata_json: stripNulJson(item.source_metadata_json ?? {}),
        original_amount_cents: null,
        original_category: null,
        created_at: now,
        updated_at: now,
      };
      this.lineItems.set(rec.id, rec);
      inserted.push(clone(rec));
    }
    return inserted;
  }

  async listLineItems(opts?: ListLineItemsOptions): Promise<LineItemRecord[]> {
    const taxYear = opts?.taxYear ?? null;
    const documentId = opts?.documentId ?? null;
    if (documentId !== null && !UUID_RE.test(documentId)) return [];
    const activeDocsOnly = opts?.activeDocsOnly ?? true;

    const out = Array.from(this.lineItems.values()).filter((li) => {
      if (taxYear !== null && li.tax_year !== taxYear) return false;
      if (documentId !== null && li.document_id !== documentId) return false;
      const doc = this.documents.get(li.document_id);
      if (!doc) return false;
      if (activeDocsOnly && doc.status !== 'active') return false;
      return true;
    });

    out.sort((a, b) => {
      if (a.tax_year !== b.tax_year) return b.tax_year - a.tax_year;
      if (a.document_id !== b.document_id) return a.document_id < b.document_id ? -1 : 1;
      const ap = a.page_number ?? Number.MAX_SAFE_INTEGER;
      const bp = b.page_number ?? Number.MAX_SAFE_INTEGER;
      if (ap !== bp) return ap - bp;
      return a.id - b.id;
    });
    return clone(out);
  }

  async getLineItem(itemId: number): Promise<LineItemRecord | null> {
    const item = this.lineItems.get(itemId);
    return item ? clone(item) : null;
  }

  async updateLineItemReconciliation(
    updates:
      Map<number, [ReconciliationStatus, string]> | Record<number, [ReconciliationStatus, string]>,
  ): Promise<number> {
    const entries: [number, [ReconciliationStatus, string]][] =
      updates instanceof Map
        ? Array.from(updates.entries())
        : Object.entries(updates).map(([k, v]) => [Number(k), v]);
    let count = 0;
    const now = new Date().toISOString();
    for (const [id, [status, note]] of entries) {
      const item = this.lineItems.get(id);
      if (
        item &&
        item.confidence_status !== 'excluded' &&
        item.reconciliation_status !== 'excluded_user'
      ) {
        item.reconciliation_status = status;
        item.reconciliation_note = note !== null && note !== undefined ? stripNul(note) : null;
        item.updated_at = now;
        count += 1;
      }
    }
    return count;
  }

  async overrideLineItem(
    itemId: number,
    input: OverrideLineItemDbInput,
  ): Promise<LineItemRecord | null> {
    const before = this.lineItems.get(itemId);
    if (!before) return null;

    const beforeSnapshot = {
      amount_cents: before.amount_cents,
      category: before.category,
      taxable_fed: before.taxable_fed,
      taxable_ca: before.taxable_ca,
      taxable_ny: before.taxable_ny,
      taxable_fica: before.taxable_fica,
      confidence_status: before.confidence_status,
      reconciliation_status: before.reconciliation_status,
    };

    if (before.original_amount_cents === null) before.original_amount_cents = before.amount_cents;
    if (before.original_category === null) before.original_category = before.category;

    if (input.amountCents !== undefined && input.amountCents !== null) {
      before.amount_cents = input.amountCents;
    }
    if (input.category !== undefined && input.category !== null) {
      before.category = stripNul(input.category.trim());
    }
    if (input.taxableFed !== undefined && input.taxableFed !== null) {
      before.taxable_fed = Boolean(input.taxableFed);
    }
    if (input.taxableCa !== undefined && input.taxableCa !== null) {
      before.taxable_ca = Boolean(input.taxableCa);
    }
    if (input.taxableNy !== undefined && input.taxableNy !== null) {
      before.taxable_ny = Boolean(input.taxableNy);
    }
    if (input.taxableFica !== undefined && input.taxableFica !== null) {
      before.taxable_fica = Boolean(input.taxableFica);
    }

    let action = 'override';
    if (input.exclude === true) {
      before.confidence_status = 'excluded';
      before.reconciliation_status = 'excluded_user';
      action = 'exclude';
    } else if (input.exclude === false) {
      before.confidence_status = 'overridden';
      before.reconciliation_status = 'active';
      action = 'restore';
    } else {
      before.confidence_status = 'overridden';
      if (before.reconciliation_status === 'excluded_user') {
        before.reconciliation_status = 'active';
      }
    }
    const now = new Date().toISOString();
    before.updated_at = now;

    const afterSnapshot = {
      amount_cents: before.amount_cents,
      category: before.category,
      taxable_fed: before.taxable_fed,
      taxable_ca: before.taxable_ca,
      taxable_ny: before.taxable_ny,
      taxable_fica: before.taxable_fica,
      confidence_status: before.confidence_status,
      reconciliation_status: before.reconciliation_status,
    };

    const user = input.userId !== null ? this.usersById.get(input.userId) : undefined;
    this.lineItemAudit.push({
      id: this.nextAuditId++,
      line_item_id: itemId,
      user_id: input.userId,
      username: user?.username ?? null,
      action,
      before_json: beforeSnapshot,
      after_json: afterSnapshot,
      reason: input.reason ? stripNul(input.reason.trim()) : null,
      created_at: now,
    });

    return clone(before);
  }

  async confirmLineItem(
    itemId: number,
    opts: { userId: number | null },
  ): Promise<LineItemRecord | null> {
    const item = this.lineItems.get(itemId);
    if (!item) return null;
    const prevConf = item.confidence_status;
    const now = new Date().toISOString();
    item.confidence_status = 'confirmed';
    item.updated_at = now;

    const user = opts.userId !== null ? this.usersById.get(opts.userId) : undefined;
    this.lineItemAudit.push({
      id: this.nextAuditId++,
      line_item_id: itemId,
      user_id: opts.userId,
      username: user?.username ?? null,
      action: 'confirm',
      before_json: { confidence_status: prevConf },
      after_json: { confidence_status: 'confirmed' },
      reason: 'User confirmed Tier 2 extracted item',
      created_at: now,
    });
    return clone(item);
  }

  async listLineItemAudit(itemId: number): Promise<LineItemAuditRecord[]> {
    const rows = this.lineItemAudit.filter((a) => a.line_item_id === itemId);
    rows.sort((a, b) => b.id - a.id);
    return clone(rows);
  }

  async listLabelMappings(institution?: string | null): Promise<LabelMappingRecord[]> {
    const filtered = institution
      ? this.labelMappings.filter((m) => m.institution.toLowerCase() === institution.toLowerCase())
      : [...this.labelMappings];
    filtered.sort((a, b) => {
      if (a.institution !== b.institution) return a.institution < b.institution ? -1 : 1;
      return a.raw_label < b.raw_label ? -1 : a.raw_label > b.raw_label ? 1 : 0;
    });
    return clone(filtered);
  }

  async upsertLabelMapping(input: UpsertLabelMappingInput): Promise<LabelMappingRecord> {
    const inst = stripNul(input.institution.trim());
    const rawLabel = stripNul(input.raw_label.trim());
    const mappedCat = stripNul(input.mapped_category.trim());
    const explanation = input.explanation ? stripNul(input.explanation.trim()) : null;
    const now = new Date().toISOString();

    const existing = this.labelMappings.find(
      (m) => m.institution === inst && m.raw_label === rawLabel,
    );
    if (existing) {
      existing.mapped_category = mappedCat;
      existing.taxable_fed = Boolean(input.taxable_fed);
      existing.taxable_ca = Boolean(input.taxable_ca);
      existing.taxable_ny = Boolean(input.taxable_ny);
      existing.taxable_fica = Boolean(input.taxable_fica ?? false);
      existing.explanation = explanation;
      existing.updated_at = now;
      return clone(existing);
    }

    const row: LabelMappingRecord = {
      id: this.nextMappingId++,
      institution: inst,
      raw_label: rawLabel,
      mapped_category: mappedCat,
      taxable_fed: Boolean(input.taxable_fed),
      taxable_ca: Boolean(input.taxable_ca),
      taxable_ny: Boolean(input.taxable_ny),
      taxable_fica: Boolean(input.taxable_fica ?? false),
      explanation,
      created_at: now,
      updated_at: now,
    };
    this.labelMappings.push(row);
    return clone(row);
  }

  async recordMoveLog(input: RecordMoveLogInput): Promise<MoveLogRecord> {
    if (!UUID_RE.test(input.documentId)) throw new Error('Invalid document UUID');
    const row: MoveLogRecord = {
      id: this.nextMoveId++,
      document_id: input.documentId,
      from_path: stripNul(input.fromPath),
      to_path: stripNul(input.toPath),
      reason: stripNul(input.reason),
      status: 'moved',
      undone_at: null,
      initiated_by: stripNul(input.initiatedBy),
      created_at: new Date().toISOString(),
    };
    this.moveLogs.push(row);
    return clone(row);
  }

  async listMoveLogs(limit = 100): Promise<MoveLogRecord[]> {
    const capped = Math.max(1, Math.min(limit, 500));
    const sorted = [...this.moveLogs].sort((a, b) => b.id - a.id).slice(0, capped);
    return clone(
      sorted.map((m) => ({
        ...m,
        original_filename: this.documents.get(m.document_id)?.original_filename ?? null,
      })),
    );
  }

  async getMoveLog(moveId: number): Promise<MoveLogRecord | null> {
    const row = this.moveLogs.find((m) => m.id === moveId);
    return row ? clone(row) : null;
  }

  async markMoveUndone(moveId: number): Promise<MoveLogRecord | null> {
    const row = this.moveLogs.find((m) => m.id === moveId);
    if (!row) return null;
    row.status = 'undone';
    row.undone_at = new Date().toISOString();
    return clone(row);
  }

  async getTaxConfig(taxYear: number): Promise<TaxConfigRow | null> {
    const row = this.taxConfigs.get(taxYear);
    return row ? clone(row) : null;
  }

  async upsertTaxConfig(taxYear: number, configJson: TaxConfig): Promise<TaxConfigRow> {
    const now = new Date().toISOString();
    const existing = this.taxConfigs.get(taxYear);
    const row: TaxConfigRow = {
      id: existing?.id ?? this.taxConfigs.size + 1,
      tax_year: taxYear,
      config_json: stripNulJson(clone(configJson)),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.taxConfigs.set(taxYear, row);
    return clone(row);
  }

  async getPriorYearReturn(taxYear: number): Promise<PriorYearReturnRecord | null> {
    const row = this.priorYearReturns.get(taxYear);
    return row ? clone(row) : null;
  }

  async upsertPriorYearReturn(
    taxYear: number,
    data: UpsertPriorYearInput,
  ): Promise<PriorYearReturnRecord> {
    const existing = this.priorYearReturns.get(taxYear);
    const sourceDocId =
      data.source_document_id && UUID_RE.test(data.source_document_id)
        ? data.source_document_id
        : (existing?.source_document_id ?? null);
    const row: PriorYearReturnRecord = {
      tax_year: taxYear,
      filing_status: data.filing_status ?? 'mfj',
      fed_agi_cents: data.fed_agi_cents ?? 0,
      fed_total_tax_cents: data.fed_total_tax_cents ?? 0,
      ca_agi_cents: data.ca_agi_cents ?? 0,
      ca_total_tax_cents: data.ca_total_tax_cents ?? 0,
      ny_agi_cents: data.ny_agi_cents ?? 0,
      ny_total_tax_cents: data.ny_total_tax_cents ?? 0,
      fed_cap_loss_carryforward_cents: data.fed_cap_loss_carryforward_cents ?? 0,
      ca_cap_loss_carryforward_cents: data.ca_cap_loss_carryforward_cents ?? 0,
      state_returns_json: stripNulJson(data.state_returns_json ?? {}),
      source_document_id: sourceDocId,
      confirmed: Boolean(data.confirmed ?? false),
      notes: data.notes !== undefined && data.notes !== null ? stripNul(String(data.notes)) : null,
      updated_at: new Date().toISOString(),
    };
    this.priorYearReturns.set(taxYear, row);
    return clone(row);
  }

  async listRsuGrants(): Promise<RsuGrantRecord[]> {
    const rows = Array.from(this.rsuGrants.values()).sort((a, b) =>
      a.grant_label < b.grant_label ? -1 : a.grant_label > b.grant_label ? 1 : 0,
    );
    return clone(rows);
  }

  async getRsuGrant(grantId: number): Promise<RsuGrantRecord | null> {
    const row = this.rsuGrants.get(grantId);
    return row ? clone(row) : null;
  }

  async upsertRsuGrant(data: UpsertRsuGrantInput): Promise<RsuGrantRecord> {
    const label = stripNul(data.grant_label.trim());
    const now = new Date().toISOString();
    let existing: RsuGrantRecord | undefined;
    for (const g of this.rsuGrants.values()) {
      if (g.grant_label === label) {
        existing = g;
        break;
      }
    }
    const ticker = stripNul((data.ticker ?? '').trim());
    const employer = stripNul((data.employer ?? '').trim());
    const stateAllocs = stripNulJson(data.state_allocations_json ?? {});

    if (existing) {
      if (ticker) existing.ticker = ticker;
      if (data.assumed_share_price_cents !== undefined && data.assumed_share_price_cents !== null) {
        existing.assumed_share_price_cents = data.assumed_share_price_cents;
      }
      if (data.ny_allocation_pct !== undefined) {
        existing.ny_allocation_pct = String(data.ny_allocation_pct);
      }
      if (data.ca_allocation_pct !== undefined) {
        existing.ca_allocation_pct = String(data.ca_allocation_pct);
      }
      if (Object.keys(stateAllocs).length > 0) {
        existing.state_allocations_json = stateAllocs;
      }
      existing.owner = data.owner ?? 'user';
      if (employer) existing.employer = employer;
      if (data.ny_workdays !== undefined && data.ny_workdays !== null) {
        existing.ny_workdays = data.ny_workdays;
      }
      if (data.total_workdays !== undefined && data.total_workdays !== null) {
        existing.total_workdays = data.total_workdays;
      }
      if (data.grant_date !== undefined && data.grant_date !== null) {
        existing.grant_date = toIsoDate(data.grant_date);
      }
      if (data.notes !== undefined && data.notes !== null) {
        existing.notes = stripNul(String(data.notes));
      }
      existing.updated_at = now;
      return clone(existing);
    }

    const row: RsuGrantRecord = {
      id: this.nextGrantId++,
      grant_label: label,
      ticker,
      owner: data.owner ?? 'user',
      employer,
      assumed_share_price_cents: data.assumed_share_price_cents ?? null,
      ny_allocation_pct: String(data.ny_allocation_pct ?? 0),
      ca_allocation_pct: String(data.ca_allocation_pct ?? 100),
      ny_workdays: data.ny_workdays ?? null,
      total_workdays: data.total_workdays ?? null,
      grant_date: toIsoDate(data.grant_date),
      state_allocations_json: stateAllocs,
      notes: data.notes !== undefined && data.notes !== null ? stripNul(String(data.notes)) : null,
      created_at: now,
      updated_at: now,
    };
    this.rsuGrants.set(row.id, row);
    return clone(row);
  }

  async updateRsuGrant(grantId: number, data: UpdateRsuGrantInput): Promise<RsuGrantRecord | null> {
    const existing = this.rsuGrants.get(grantId);
    if (!existing) return null;
    if (data.grant_label) existing.grant_label = stripNul(data.grant_label.trim());
    if (data.owner === 'user' || data.owner === 'spouse') existing.owner = data.owner;
    if (data.employer !== undefined && data.employer !== null) {
      existing.employer = stripNul(data.employer.trim());
    }
    if (data.ticker !== undefined && data.ticker !== null) existing.ticker = stripNul(data.ticker);
    if ('assumed_share_price_cents' in data) {
      existing.assumed_share_price_cents = data.assumed_share_price_cents ?? null;
    }
    if (data.ny_allocation_pct !== undefined && data.ny_allocation_pct !== null) {
      existing.ny_allocation_pct = String(data.ny_allocation_pct);
    }
    if (data.ca_allocation_pct !== undefined && data.ca_allocation_pct !== null) {
      existing.ca_allocation_pct = String(data.ca_allocation_pct);
    }
    if (data.state_allocations_json && typeof data.state_allocations_json === 'object') {
      existing.state_allocations_json = stripNulJson(data.state_allocations_json);
    }
    if ('ny_workdays' in data) existing.ny_workdays = data.ny_workdays ?? null;
    if ('total_workdays' in data) existing.total_workdays = data.total_workdays ?? null;
    if ('grant_date' in data) existing.grant_date = toIsoDate(data.grant_date);
    if (data.notes !== undefined && data.notes !== null) existing.notes = stripNul(data.notes);
    existing.updated_at = new Date().toISOString();
    return clone(existing);
  }

  async listRsuVests(grantId?: number | null): Promise<RsuVestRecord[]> {
    const rows = Array.from(this.rsuVests.values()).filter(
      (v) => grantId === undefined || grantId === null || v.grant_id === grantId,
    );
    rows.sort((a, b) => {
      if (a.vest_date !== b.vest_date) return a.vest_date < b.vest_date ? -1 : 1;
      return a.id - b.id;
    });
    return clone(rows);
  }

  async upsertRsuVest(data: UpsertRsuVestInput): Promise<RsuVestRecord> {
    const vestDate = toIsoDate(data.vest_date)!;
    const now = new Date().toISOString();
    const docId =
      data.reconciled_document_id && UUID_RE.test(data.reconciled_document_id)
        ? data.reconciled_document_id
        : null;

    let existing: RsuVestRecord | undefined;
    for (const v of this.rsuVests.values()) {
      if (v.grant_id === data.grant_id && v.vest_date === vestDate) {
        existing = v;
        break;
      }
    }

    if (existing) {
      existing.shares = String(data.shares);
      existing.status = data.status ?? 'projected';
      if (data.actual_fmv_cents !== undefined && data.actual_fmv_cents !== null) {
        existing.actual_fmv_cents = data.actual_fmv_cents;
      }
      if (data.actual_gross_cents !== undefined && data.actual_gross_cents !== null) {
        existing.actual_gross_cents = data.actual_gross_cents;
      }
      if (data.tax_shares_sold !== undefined && data.tax_shares_sold !== null) {
        existing.tax_shares_sold = String(data.tax_shares_sold);
      }
      if (data.net_shares !== undefined && data.net_shares !== null) {
        existing.net_shares = String(data.net_shares);
      }
      if (data.sale_price_cents !== undefined && data.sale_price_cents !== null) {
        existing.sale_price_cents = data.sale_price_cents;
      }
      if (data.total_taxes_cents !== undefined && data.total_taxes_cents !== null) {
        existing.total_taxes_cents = data.total_taxes_cents;
      }
      if (docId !== null) existing.reconciled_document_id = docId;
      existing.updated_at = now;
      return clone(existing);
    }

    const row: RsuVestRecord = {
      id: this.nextVestId++,
      grant_id: data.grant_id,
      vest_date: vestDate,
      shares: String(data.shares),
      status: data.status ?? 'projected',
      actual_fmv_cents: data.actual_fmv_cents ?? null,
      actual_gross_cents: data.actual_gross_cents ?? null,
      tax_shares_sold:
        data.tax_shares_sold !== undefined && data.tax_shares_sold !== null
          ? String(data.tax_shares_sold)
          : null,
      net_shares:
        data.net_shares !== undefined && data.net_shares !== null ? String(data.net_shares) : null,
      sale_price_cents: data.sale_price_cents ?? null,
      total_taxes_cents: data.total_taxes_cents ?? null,
      reconciled_document_id: docId,
      created_at: now,
      updated_at: now,
    };
    this.rsuVests.set(row.id, row);
    return clone(row);
  }

  async updateRsuVest(vestId: number, data: UpdateRsuVestInput): Promise<RsuVestRecord | null> {
    const existing = this.rsuVests.get(vestId);
    if (!existing) return null;
    if ('vest_date' in data && data.vest_date) existing.vest_date = toIsoDate(data.vest_date)!;
    if ('shares' in data && data.shares !== undefined && data.shares !== null) {
      existing.shares = String(data.shares);
    }
    if ('status' in data && data.status) existing.status = data.status;
    if ('actual_fmv_cents' in data) existing.actual_fmv_cents = data.actual_fmv_cents ?? null;
    if ('actual_gross_cents' in data) existing.actual_gross_cents = data.actual_gross_cents ?? null;
    if ('tax_shares_sold' in data) {
      existing.tax_shares_sold =
        data.tax_shares_sold !== undefined && data.tax_shares_sold !== null
          ? String(data.tax_shares_sold)
          : null;
    }
    if ('net_shares' in data) {
      existing.net_shares =
        data.net_shares !== undefined && data.net_shares !== null ? String(data.net_shares) : null;
    }
    if ('sale_price_cents' in data) existing.sale_price_cents = data.sale_price_cents ?? null;
    if ('total_taxes_cents' in data) existing.total_taxes_cents = data.total_taxes_cents ?? null;
    if (data.reconciled_document_id && UUID_RE.test(data.reconciled_document_id)) {
      existing.reconciled_document_id = data.reconciled_document_id;
    }
    existing.updated_at = new Date().toISOString();
    return clone(existing);
  }

  async deleteRsuVest(vestId: number): Promise<boolean> {
    return this.rsuVests.delete(vestId);
  }

  async deleteProjectedRsuVests(grantId: number, afterDate: string): Promise<number> {
    let deleted = 0;
    for (const [id, v] of this.rsuVests.entries()) {
      if (v.grant_id === grantId && v.status === 'projected' && v.vest_date > afterDate) {
        this.rsuVests.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }

  async upsertProjectedRsuVest(input: {
    grant_id: number;
    vest_date: string;
    shares: string;
  }): Promise<RsuVestRecord | null> {
    const vestDate = toIsoDate(input.vest_date)!;
    const now = new Date().toISOString();

    let existing: RsuVestRecord | undefined;
    for (const v of this.rsuVests.values()) {
      if (v.grant_id === input.grant_id && v.vest_date === vestDate) {
        existing = v;
        break;
      }
    }

    if (existing) {
      if (existing.status !== 'projected') {
        return null;
      }
      existing.shares = String(input.shares);
      existing.updated_at = now;
      return clone(existing);
    }

    const row: RsuVestRecord = {
      id: this.nextVestId++,
      grant_id: input.grant_id,
      vest_date: vestDate,
      shares: String(input.shares),
      status: 'projected',
      actual_fmv_cents: null,
      actual_gross_cents: null,
      tax_shares_sold: null,
      net_shares: null,
      sale_price_cents: null,
      total_taxes_cents: null,
      reconciled_document_id: null,
      created_at: now,
      updated_at: now,
    };
    this.rsuVests.set(row.id, row);
    return clone(row);
  }

  async listEstimatedPayments(taxYear: number): Promise<EstimatedPaymentRecord[]> {
    const rows = Array.from(this.estimatedPayments.values()).filter((p) => p.tax_year === taxYear);
    rows.sort((a, b) => {
      if (a.payment_date !== b.payment_date) return a.payment_date < b.payment_date ? -1 : 1;
      return a.id - b.id;
    });
    return clone(rows);
  }

  async createEstimatedPayment(
    input: CreateEstimatedPaymentInput,
  ): Promise<EstimatedPaymentRecord> {
    const row: EstimatedPaymentRecord = {
      id: this.nextPaymentId++,
      tax_year: input.taxYear,
      jurisdiction: input.jurisdiction,
      payment_date: toIsoDate(input.paymentDate)!,
      amount_cents: input.amountCents,
      quarter: input.quarter ?? null,
      notes: input.notes !== undefined && input.notes !== null ? stripNul(input.notes) : null,
      created_at: new Date().toISOString(),
    };
    this.estimatedPayments.set(row.id, row);
    return clone(row);
  }

  async deleteEstimatedPayment(paymentId: number): Promise<boolean> {
    return this.estimatedPayments.delete(paymentId);
  }

  async getAppSetting(key: string): Promise<Record<string, unknown> | null> {
    const val = this.appSettings.get(key);
    return val ? clone(val) : null;
  }

  async upsertAppSetting(
    key: string,
    valueJson: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const cleaned = stripNulJson(clone(valueJson));
    this.appSettings.set(stripNul(key), cleaned);
    return clone(cleaned);
  }

  async getHouseholdSettings(): Promise<HouseholdSettings> {
    return clone(this.householdSettings);
  }

  async saveHouseholdSettings(payload: HouseholdSettings): Promise<HouseholdSettings> {
    this.householdSettings = clone(payload);
    this.appSettings.set(
      'household_settings',
      clone(payload) as unknown as Record<string, unknown>,
    );
    return clone(this.householdSettings);
  }

  async resolveDuplicateDocuments(opts: {
    canonicalDocumentId: string;
    duplicateDocumentIds: string[];
    action: DuplicateResolveAction;
    userId: number | null;
    reason?: string;
  }): Promise<{
    processedDocumentIds: string[];
    preservedOverridesCount: number;
    affectedTaxYears: number[];
  }> {
    if (!UUID_RE.test(opts.canonicalDocumentId)) {
      throw new Error('Invalid canonical document UUID');
    }
    const canonical =
      this.documents.get(opts.canonicalDocumentId.toLowerCase()) ??
      this.documents.get(opts.canonicalDocumentId);
    if (!canonical || canonical.status !== 'active') {
      throw new Error('Canonical document not found or not active');
    }

    const now = new Date().toISOString();
    const affectedYears = new Set<number>();
    if (canonical.tax_year !== null && canonical.tax_year !== undefined) {
      affectedYears.add(canonical.tax_year);
    }

    const canonicalItems = Array.from(this.lineItems.values()).filter(
      (li) => li.document_id === canonical.id,
    );
    const matchKeyFor = (li: LineItemRecord): string =>
      [
        li.amount_scope,
        li.original_category ?? li.category,
        li.label.trim().toLowerCase(),
        String(li.original_amount_cents ?? li.amount_cents),
        li.pay_period_start ?? '',
        li.pay_period_end ?? '',
        li.statement_date ?? '',
      ].join('\0');

    const canonicalByKey = new Map<string, LineItemRecord[]>();
    for (const cli of canonicalItems) {
      const k = matchKeyFor(cli);
      const bucket = canonicalByKey.get(k);
      if (bucket) bucket.push(cli);
      else canonicalByKey.set(k, [cli]);
    }

    const processedDocumentIds: string[] = [];
    let preservedOverridesCount = 0;
    const user = opts.userId !== null ? this.usersById.get(opts.userId) : undefined;
    const reasonText = opts.reason?.trim() || 'Resolved duplicate document';

    for (const rawDupId of opts.duplicateDocumentIds) {
      if (!UUID_RE.test(rawDupId)) continue;
      const dup = this.documents.get(rawDupId.toLowerCase()) ?? this.documents.get(rawDupId);
      if (!dup || dup.id === canonical.id) continue;

      if (dup.tax_year !== null && dup.tax_year !== undefined) {
        affectedYears.add(dup.tax_year);
      }

      const dupItems = Array.from(this.lineItems.values()).filter(
        (li) => li.document_id === dup.id,
      );
      const usedCanonicalIds = new Set<number>();

      for (const dItem of dupItems) {
        const auditRows = this.lineItemAudit.filter((a) => a.line_item_id === dItem.id);
        const hasOverride =
          dItem.confidence_status === 'overridden' ||
          dItem.confidence_status === 'excluded' ||
          auditRows.length > 0;
        if (!hasOverride) continue;

        const candidates = canonicalByKey.get(matchKeyFor(dItem)) ?? [];
        const target = candidates.find((c) => !usedCanonicalIds.has(c.id)) ?? null;

        if (target) {
          usedCanonicalIds.add(target.id);
          const beforeSnapshot = {
            amount_cents: target.amount_cents,
            category: target.category,
            taxable_fed: target.taxable_fed,
            taxable_ca: target.taxable_ca,
            taxable_ny: target.taxable_ny,
            taxable_fica: target.taxable_fica,
            confidence_status: target.confidence_status,
            reconciliation_status: target.reconciliation_status,
          };

          if (
            target.confidence_status !== 'overridden' &&
            target.confidence_status !== 'excluded'
          ) {
            if (target.original_amount_cents === null) {
              target.original_amount_cents = target.amount_cents;
            }
            if (target.original_category === null) {
              target.original_category = target.category;
            }
            target.amount_cents = dItem.amount_cents;
            target.category = dItem.category;
            target.taxable_fed = dItem.taxable_fed;
            target.taxable_ca = dItem.taxable_ca;
            target.taxable_ny = dItem.taxable_ny;
            target.taxable_fica = dItem.taxable_fica;
            target.confidence_status = dItem.confidence_status;
            target.reconciliation_status = dItem.reconciliation_status;
            target.reconciliation_note = dItem.reconciliation_note;
            target.updated_at = now;
          }

          for (const a of auditRows) {
            a.line_item_id = target.id;
          }
          this.lineItemAudit.push({
            id: this.nextAuditId++,
            line_item_id: target.id,
            user_id: opts.userId,
            username: user?.username ?? null,
            action: 'dedup_merge',
            before_json: beforeSnapshot,
            after_json: {
              amount_cents: target.amount_cents,
              category: target.category,
              taxable_fed: target.taxable_fed,
              taxable_ca: target.taxable_ca,
              taxable_ny: target.taxable_ny,
              taxable_fica: target.taxable_fica,
              confidence_status: target.confidence_status,
              reconciliation_status: target.reconciliation_status,
              merged_from_document_id: dup.id,
            },
            reason: stripNul(reasonText),
            created_at: now,
          });
          preservedOverridesCount += 1;
        } else {
          dItem.document_id = canonical.id;
          dItem.updated_at = now;
          this.lineItemAudit.push({
            id: this.nextAuditId++,
            line_item_id: dItem.id,
            user_id: opts.userId,
            username: user?.username ?? null,
            action: 'dedup_merge',
            before_json: { document_id: dup.id },
            after_json: { document_id: canonical.id },
            reason: stripNul(reasonText),
            created_at: now,
          });
          preservedOverridesCount += 1;
        }
      }

      for (const vest of this.rsuVests.values()) {
        if (vest.reconciled_document_id === dup.id) {
          vest.reconciled_document_id = canonical.id;
          vest.updated_at = now;
        }
      }
      for (const pyr of this.priorYearReturns.values()) {
        if (pyr.source_document_id === dup.id) {
          pyr.source_document_id = canonical.id;
          pyr.updated_at = now;
        }
      }

      if (opts.action === 'archive') {
        dup.status = 'archived_duplicate';
        dup.duplicate_of_document_id = canonical.id;
        dup.parse_metadata_json = {
          ...(dup.parse_metadata_json ?? {}),
          duplicate_of_document_id: canonical.id,
          duplicate_resolved_reason: stripNul(reasonText),
          duplicate_resolved_at: now,
        };
        dup.updated_at = now;
      } else {
        for (const [itemId, li] of this.lineItems.entries()) {
          if (li.document_id === dup.id) {
            this.lineItems.delete(itemId);
          }
        }
        this.documentPages.delete(dup.id);
        this.documents.delete(dup.id);
      }
      processedDocumentIds.push(dup.id);
    }

    return {
      processedDocumentIds,
      preservedOverridesCount,
      affectedTaxYears: Array.from(affectedYears).sort((a, b) => a - b),
    };
  }

  async archiveDocument(docId: string, opts?: { reason?: string }): Promise<DocumentRecord | null> {
    const doc = this.documents.get(docId.toLowerCase());
    if (!doc) {
      return null;
    }
    const now = new Date().toISOString();
    doc.status = 'archived_user';
    const nextMeta: Record<string, unknown> = {
      ...(doc.parse_metadata_json ?? {}),
      archived_at: now,
    };
    if (opts?.reason !== undefined && opts.reason.trim().length > 0) {
      nextMeta.archived_reason = stripNul(opts.reason.trim());
    }
    doc.parse_metadata_json = nextMeta;
    doc.updated_at = now;
    return clone(doc);
  }

  async restoreDocument(docId: string): Promise<DocumentRecord | null> {
    const doc = this.documents.get(docId.toLowerCase());
    if (!doc) {
      return null;
    }
    doc.status = 'active';
    doc.duplicate_of_document_id = null;
    doc.updated_at = new Date().toISOString();
    return clone(doc);
  }

  async deleteDocument(
    docId: string,
  ): Promise<{ deleted: boolean; taxYear: number | null; cacheFilename: string | null }> {
    const key = docId.toLowerCase();
    const doc = this.documents.get(key);
    if (!doc) {
      return { deleted: false, taxYear: null, cacheFilename: null };
    }
    const taxYear = doc.tax_year ?? null;
    const cacheFilename = doc.cache_filename ?? null;

    for (const [itemId, li] of this.lineItems.entries()) {
      if (li.document_id === doc.id) {
        this.lineItems.delete(itemId);
      }
    }
    this.documentPages.delete(doc.id);
    this.moveLogs = this.moveLogs.filter((m) => m.document_id !== doc.id);
    for (const vest of this.rsuVests.values()) {
      if (vest.reconciled_document_id === doc.id) {
        vest.reconciled_document_id = null;
      }
    }
    for (const pyr of this.priorYearReturns.values()) {
      if (pyr.source_document_id === doc.id) {
        pyr.source_document_id = null;
      }
    }
    for (const other of this.documents.values()) {
      if (other.duplicate_of_document_id === doc.id) {
        other.duplicate_of_document_id = null;
      }
    }
    this.documents.delete(key);
    return { deleted: true, taxYear, cacheFilename };
  }

  async listIgnoredMissingPeriods(opts?: {
    taxYear?: number | null;
  }): Promise<IgnoredMissingPeriodRecord[]> {
    const taxYear = opts?.taxYear ?? null;
    const rows = this.ignoredMissingPeriods.filter(
      (r) => taxYear === null || r.tax_year === taxYear,
    );
    rows.sort((a, b) => {
      if (a.tax_year !== b.tax_year) return b.tax_year - a.tax_year;
      if (a.series_key !== b.series_key) return a.series_key.localeCompare(b.series_key);
      return a.period_key.localeCompare(b.period_key);
    });
    return clone(rows);
  }

  async upsertIgnoredMissingPeriod(input: {
    seriesKey: string;
    taxYear: number;
    periodKey: string;
    reason?: string | null;
    userId?: number | null;
  }): Promise<IgnoredMissingPeriodRecord> {
    const seriesKey = stripNul(input.seriesKey.trim());
    const taxYear = Math.trunc(input.taxYear);
    const periodKey = stripNul(input.periodKey.trim());
    const reason =
      input.reason !== undefined && input.reason !== null ? stripNul(input.reason) : null;
    const existing = this.ignoredMissingPeriods.find(
      (r) => r.series_key === seriesKey && r.tax_year === taxYear && r.period_key === periodKey,
    );
    if (existing) {
      existing.reason = reason;
      if (input.userId !== undefined && input.userId !== null) {
        existing.created_by = input.userId;
      }
      return clone(existing);
    }
    const record: IgnoredMissingPeriodRecord = {
      id: this.nextIgnoredPeriodId++,
      series_key: seriesKey,
      tax_year: taxYear,
      period_key: periodKey,
      reason,
      created_by: input.userId ?? null,
      created_at: new Date().toISOString(),
    };
    this.ignoredMissingPeriods.push(record);
    return clone(record);
  }

  async deleteIgnoredMissingPeriod(input: {
    seriesKey: string;
    taxYear: number;
    periodKey: string;
  }): Promise<boolean> {
    const seriesKey = stripNul(input.seriesKey.trim());
    const taxYear = Math.trunc(input.taxYear);
    const periodKey = stripNul(input.periodKey.trim());
    const before = this.ignoredMissingPeriods.length;
    this.ignoredMissingPeriods = this.ignoredMissingPeriods.filter(
      (r) => !(r.series_key === seriesKey && r.tax_year === taxYear && r.period_key === periodKey),
    );
    return this.ignoredMissingPeriods.length < before;
  }

  // --- Total Wealth Monitoring ---

  async createWealthConnection(
    input: CreateWealthConnectionInput,
  ): Promise<WealthConnectionRecord> {
    const now = new Date().toISOString();
    const row: WealthConnectionWithCredentialsRecord = {
      id: this.nextWealthConnectionId++,
      provider: input.provider,
      label: stripNul(input.label.trim()),
      default_owner: input.default_owner ?? 'joint',
      status: input.status ?? 'active',
      external_user_id:
        input.external_user_id !== undefined && input.external_user_id !== null
          ? stripNul(input.external_user_id)
          : null,
      encrypted_credentials: stripNul(input.encrypted_credentials),
      last_synced_at: null,
      last_error: null,
      requests_today_count: 0,
      requests_today_date: null,
      created_at: now,
      updated_at: now,
    };
    this.wealthConnections.set(row.id, row);
    return stripEncryptedCredentials(row);
  }

  async getWealthConnection(connectionId: number): Promise<WealthConnectionRecord | null> {
    const row = this.wealthConnections.get(Math.trunc(connectionId));
    return row ? stripEncryptedCredentials(row) : null;
  }

  async getWealthConnectionWithCredentials(
    connectionId: number,
  ): Promise<WealthConnectionWithCredentialsRecord | null> {
    const row = this.wealthConnections.get(Math.trunc(connectionId));
    return row ? clone(row) : null;
  }

  async listWealthConnections(
    opts?: ListWealthConnectionsOptions,
  ): Promise<WealthConnectionRecord[]> {
    const rows = Array.from(this.wealthConnections.values()).filter((row) => {
      if (opts?.provider && row.provider !== opts.provider) return false;
      if (opts?.status && row.status !== opts.status) return false;
      return true;
    });
    rows.sort((a, b) => a.id - b.id);
    return rows.map((row) => stripEncryptedCredentials(row));
  }

  async updateWealthConnectionSyncState(
    connectionId: number,
    input: UpdateWealthConnectionSyncStateInput,
  ): Promise<WealthConnectionRecord | null> {
    const existing = this.wealthConnections.get(Math.trunc(connectionId));
    if (!existing) return null;
    if (input.label !== undefined && input.label !== null) {
      existing.label = stripNul(input.label.trim());
    }
    if (input.default_owner !== undefined && input.default_owner !== null) {
      existing.default_owner = input.default_owner;
    }
    if (input.status !== undefined && input.status !== null) {
      existing.status = input.status;
    }
    if ('external_user_id' in input && input.external_user_id !== undefined) {
      existing.external_user_id =
        input.external_user_id !== null ? stripNul(input.external_user_id) : null;
    }
    if (input.encrypted_credentials !== undefined && input.encrypted_credentials !== null) {
      existing.encrypted_credentials = stripNul(input.encrypted_credentials);
    }
    if ('last_synced_at' in input && input.last_synced_at !== undefined) {
      existing.last_synced_at = toIsoTs(input.last_synced_at);
    }
    if ('last_error' in input && input.last_error !== undefined) {
      existing.last_error = input.last_error !== null ? stripNul(input.last_error) : null;
    }
    if (input.requests_today_count !== undefined && input.requests_today_count !== null) {
      existing.requests_today_count = Math.max(0, Math.trunc(input.requests_today_count));
    }
    if ('requests_today_date' in input && input.requests_today_date !== undefined) {
      existing.requests_today_date = toIsoDate(input.requests_today_date);
    }
    existing.updated_at = new Date().toISOString();
    return stripEncryptedCredentials(existing);
  }

  async incrementWealthConnectionRequestCount(
    connectionId: number,
    utcDate?: string,
  ): Promise<WealthConnectionRecord | null> {
    const existing = this.wealthConnections.get(Math.trunc(connectionId));
    if (!existing) return null;
    const targetDate = toIsoDate(utcDate) ?? new Date().toISOString().slice(0, 10);
    if (existing.requests_today_date === targetDate) {
      existing.requests_today_count += 1;
    } else {
      existing.requests_today_count = 1;
      existing.requests_today_date = targetDate;
    }
    existing.updated_at = new Date().toISOString();
    return stripEncryptedCredentials(existing);
  }

  async deleteWealthConnection(connectionId: number): Promise<boolean> {
    const id = Math.trunc(connectionId);
    const existed = this.wealthConnections.delete(id);
    if (existed) {
      for (const [paId, pa] of this.wealthProviderAccounts.entries()) {
        if (pa.connection_id === id) {
          this.wealthProviderAccounts.delete(paId);
        }
      }
      for (const run of this.wealthSyncRuns.values()) {
        if (run.connection_id === id) {
          run.connection_id = null;
        }
      }
    }
    return existed;
  }

  async upsertWealthProviderAccount(
    input: UpsertWealthProviderAccountInput,
  ): Promise<WealthProviderAccountRecord> {
    const connId = Math.trunc(input.connection_id);
    const extId = stripNul(input.external_account_id.trim());
    const now = new Date().toISOString();

    let existing: WealthProviderAccountRecord | undefined;
    for (const pa of this.wealthProviderAccounts.values()) {
      if (pa.connection_id === connId && pa.external_account_id === extId) {
        existing = pa;
        break;
      }
    }

    if (existing) {
      existing.institution_name = stripNul((input.institution_name ?? '').trim());
      existing.account_name = stripNul((input.account_name ?? '').trim());
      existing.account_number_last4 = stripNul((input.account_number_last4 ?? '').trim());
      existing.account_type_raw = stripNul((input.account_type_raw ?? '').trim());
      existing.currency = stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD';
      if (input.canonical_account_id !== undefined && input.canonical_account_id !== null) {
        existing.canonical_account_id = Math.trunc(input.canonical_account_id);
      }
      if (input.sync_status !== undefined && input.sync_status !== null) {
        existing.sync_status = input.sync_status;
      }
      existing.raw_balance_cents =
        input.raw_balance_cents !== undefined && input.raw_balance_cents !== null
          ? Math.trunc(input.raw_balance_cents)
          : null;
      existing.available_balance_cents =
        input.available_balance_cents !== undefined && input.available_balance_cents !== null
          ? Math.trunc(input.available_balance_cents)
          : null;
      existing.balance_as_of = toIsoTs(input.balance_as_of);
      existing.last_synced_at = toIsoTs(input.last_synced_at);
      existing.metadata_json = stripNulJson(input.metadata_json ?? {});
      existing.updated_at = now;
      return clone(existing);
    }

    const row: WealthProviderAccountRecord = {
      id: this.nextWealthProviderAccountId++,
      connection_id: connId,
      provider: input.provider,
      external_account_id: extId,
      institution_name: stripNul((input.institution_name ?? '').trim()),
      account_name: stripNul((input.account_name ?? '').trim()),
      account_number_last4: stripNul((input.account_number_last4 ?? '').trim()),
      account_type_raw: stripNul((input.account_type_raw ?? '').trim()),
      currency: stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD',
      canonical_account_id:
        input.canonical_account_id !== undefined && input.canonical_account_id !== null
          ? Math.trunc(input.canonical_account_id)
          : null,
      sync_status: input.sync_status ?? 'linked',
      raw_balance_cents:
        input.raw_balance_cents !== undefined && input.raw_balance_cents !== null
          ? Math.trunc(input.raw_balance_cents)
          : null,
      available_balance_cents:
        input.available_balance_cents !== undefined && input.available_balance_cents !== null
          ? Math.trunc(input.available_balance_cents)
          : null,
      balance_as_of: toIsoTs(input.balance_as_of),
      last_synced_at: toIsoTs(input.last_synced_at),
      metadata_json: stripNulJson(input.metadata_json ?? {}),
      created_at: now,
      updated_at: now,
    };
    this.wealthProviderAccounts.set(row.id, row);
    return clone(row);
  }

  async getWealthProviderAccount(
    providerAccountId: number,
  ): Promise<WealthProviderAccountRecord | null> {
    const row = this.wealthProviderAccounts.get(Math.trunc(providerAccountId));
    return row ? clone(row) : null;
  }

  async listWealthProviderAccounts(
    opts?: ListWealthProviderAccountsOptions,
  ): Promise<WealthProviderAccountRecord[]> {
    const rows = Array.from(this.wealthProviderAccounts.values()).filter((pa) => {
      if (
        opts?.connectionId !== undefined &&
        opts.connectionId !== null &&
        pa.connection_id !== opts.connectionId
      ) {
        return false;
      }
      if (
        opts?.canonicalAccountId !== undefined &&
        opts.canonicalAccountId !== null &&
        pa.canonical_account_id !== opts.canonicalAccountId
      ) {
        return false;
      }
      if (opts?.provider && pa.provider !== opts.provider) return false;
      if (opts?.syncStatus && pa.sync_status !== opts.syncStatus) return false;
      return true;
    });
    rows.sort((a, b) => {
      if (a.connection_id !== b.connection_id) return a.connection_id - b.connection_id;
      if (a.institution_name !== b.institution_name) {
        return a.institution_name < b.institution_name ? -1 : 1;
      }
      if (a.account_name !== b.account_name) return a.account_name < b.account_name ? -1 : 1;
      return a.id - b.id;
    });
    return clone(rows);
  }

  async updateWealthProviderAccountLink(
    providerAccountId: number,
    input: UpdateWealthProviderAccountLinkInput,
  ): Promise<WealthProviderAccountRecord | null> {
    const existing = this.wealthProviderAccounts.get(Math.trunc(providerAccountId));
    if (!existing) return null;
    if ('canonical_account_id' in input) {
      existing.canonical_account_id =
        input.canonical_account_id !== null && input.canonical_account_id !== undefined
          ? Math.trunc(input.canonical_account_id)
          : null;
    }
    if (input.sync_status !== undefined && input.sync_status !== null) {
      existing.sync_status = input.sync_status;
    }
    existing.updated_at = new Date().toISOString();
    return clone(existing);
  }

  async mergeCanonicalAccounts(sourceAccountId: number, targetAccountId: number): Promise<void> {
    const sourceId = Math.trunc(sourceAccountId);
    const targetId = Math.trunc(targetAccountId);
    if (sourceId === targetId) {
      throw new Error('Cannot merge an account into the same account');
    }
    const source = this.accounts.get(sourceId);
    const target = this.accounts.get(targetId);
    if (!source || !target) {
      throw new Error('Source or target canonical account not found');
    }

    const now = new Date().toISOString();
    if (target.parent_account_id === sourceId) target.parent_account_id = null;
    for (const account of this.accounts.values())
      if (account.parent_account_id === sourceId && account.id !== targetId)
        account.parent_account_id = targetId;
    source.parent_account_id = null;

    // 1. Repoint provider accounts
    for (const pa of this.wealthProviderAccounts.values()) {
      if (pa.canonical_account_id === sourceId) {
        pa.canonical_account_id = targetId;
        pa.updated_at = now;
      }
    }

    // 2. Merge non-overlapping balance snapshots (keep target on date collisions)
    const sourceSnapshots = Array.from(this.wealthBalanceSnapshots.values()).filter(
      (s) => s.account_id === sourceId,
    );
    for (const snap of sourceSnapshots) {
      const targetKey = `${targetId}|${snap.snapshot_date}`;
      if (!this.wealthBalanceSnapshots.has(targetKey)) {
        this.wealthBalanceSnapshots.set(targetKey, {
          ...clone(snap),
          id: this.nextWealthBalanceSnapshotId++,
          account_id: targetId,
        });
      }
    }

    // 3a. Repoint holdings (target wins on unique-key conflict)
    const targetHoldingKeys = new Set<string>();
    for (const h of this.wealthHoldings.values()) {
      if (h.account_id === targetId) {
        targetHoldingKeys.add(`${h.source}|${h.external_holding_key}`);
      }
    }
    for (const [hId, h] of this.wealthHoldings.entries()) {
      if (h.account_id === sourceId) {
        const uniq = `${h.source}|${h.external_holding_key}`;
        if (targetHoldingKeys.has(uniq)) {
          this.wealthHoldings.delete(hId);
        } else {
          h.account_id = targetId;
          h.updated_at = now;
          targetHoldingKeys.add(uniq);
        }
      }
    }

    // 3b. Repoint holding snapshots (target wins on unique-key conflict)
    const sourceHSnaps = Array.from(this.wealthHoldingSnapshots.entries()).filter(
      ([, s]) => s.account_id === sourceId,
    );
    for (const [oldKey, snap] of sourceHSnaps) {
      const targetKey = `${targetId}|${snap.snapshot_date}|${snap.holding_key}`;
      this.wealthHoldingSnapshots.delete(oldKey);
      if (!this.wealthHoldingSnapshots.has(targetKey)) {
        snap.account_id = targetId;
        this.wealthHoldingSnapshots.set(targetKey, snap);
      }
    }

    // 3c. Repoint transactions (target wins on unique-key conflict)
    const targetTxKeys = new Set<string>();
    for (const tx of this.wealthTransactions.values()) {
      if (tx.account_id === targetId) {
        targetTxKeys.add(`${tx.provider}|${tx.external_tx_id}`);
      }
    }
    for (const [txId, tx] of this.wealthTransactions.entries()) {
      if (tx.account_id === sourceId) {
        const uniq = `${tx.provider}|${tx.external_tx_id}`;
        if (targetTxKeys.has(uniq)) {
          this.wealthTransactions.delete(txId);
        } else {
          tx.account_id = targetId;
          tx.updated_at = now;
          targetTxKeys.add(uniq);
        }
      }
    }

    // 4. Repoint documents and line items
    for (const doc of this.documents.values()) {
      if (doc.account_id === sourceId) {
        doc.account_id = targetId;
        doc.updated_at = now;
      }
    }
    for (const li of this.lineItems.values()) {
      if (li.account_id === sourceId) {
        li.account_id = targetId;
        li.updated_at = now;
      }
    }

    // 5. Deactivate source account and mark merged_into_account_id
    source.is_active = false;
    source.include_in_net_worth = false;
    source.assumptions_json = {
      ...(source.assumptions_json ?? {}),
      merged_into_account_id: targetId,
    };
    source.updated_at = now;
  }

  async upsertWealthBalanceSnapshot(
    input: UpsertWealthBalanceSnapshotInput,
  ): Promise<WealthBalanceSnapshotRecord> {
    const accountId = Math.trunc(input.account_id);
    const snapshotDate = toIsoDate(input.snapshot_date)!;
    const key = `${accountId}|${snapshotDate}`;
    const existing = this.wealthBalanceSnapshots.get(key);
    const capturedAt = toIsoTs(input.captured_at) ?? new Date().toISOString();

    if (existing) {
      existing.balance_cents = Math.trunc(input.balance_cents);
      existing.available_balance_cents =
        input.available_balance_cents !== undefined && input.available_balance_cents !== null
          ? Math.trunc(input.available_balance_cents)
          : null;
      existing.source = input.source;
      existing.captured_at = capturedAt;
      return clone(existing);
    }

    const row: WealthBalanceSnapshotRecord = {
      id: this.nextWealthBalanceSnapshotId++,
      account_id: accountId,
      snapshot_date: snapshotDate,
      balance_cents: Math.trunc(input.balance_cents),
      available_balance_cents:
        input.available_balance_cents !== undefined && input.available_balance_cents !== null
          ? Math.trunc(input.available_balance_cents)
          : null,
      source: input.source,
      captured_at: capturedAt,
    };
    this.wealthBalanceSnapshots.set(key, row);
    return clone(row);
  }

  async batchUpsertWealthBalanceSnapshots(
    inputs: UpsertWealthBalanceSnapshotInput[],
  ): Promise<WealthBalanceSnapshotRecord[]> {
    const out: WealthBalanceSnapshotRecord[] = [];
    for (const input of inputs) {
      out.push(await this.upsertWealthBalanceSnapshot(input));
    }
    return out;
  }

  async listWealthBalanceSnapshots(
    opts?: ListWealthBalanceSnapshotsOptions,
  ): Promise<WealthBalanceSnapshotRecord[]> {
    if (opts?.accountIds !== undefined && opts.accountIds.length === 0) {
      return [];
    }
    const idSet = opts?.accountIds ? new Set(opts.accountIds.map((id) => Math.trunc(id))) : null;
    const fromDate = toIsoDate(opts?.fromDate);
    const toDate = toIsoDate(opts?.toDate);
    const rows = Array.from(this.wealthBalanceSnapshots.values()).filter((s) => {
      if (idSet && !idSet.has(s.account_id)) return false;
      if (fromDate && s.snapshot_date < fromDate) return false;
      if (toDate && s.snapshot_date > toDate) return false;
      return true;
    });
    rows.sort((a, b) => {
      if (a.snapshot_date !== b.snapshot_date) return a.snapshot_date < b.snapshot_date ? -1 : 1;
      return a.account_id - b.account_id;
    });
    return clone(rows);
  }

  async upsertWealthHolding(input: UpsertWealthHoldingInput): Promise<WealthHoldingRecord> {
    const accountId = Math.trunc(input.account_id);
    const extKey = stripNul(input.external_holding_key.trim());
    const now = new Date().toISOString();

    let existing: WealthHoldingRecord | undefined;
    for (const h of this.wealthHoldings.values()) {
      if (
        h.account_id === accountId &&
        h.source === input.source &&
        h.external_holding_key === extKey
      ) {
        existing = h;
        break;
      }
    }

    if (existing) {
      existing.symbol = stripNul((input.symbol ?? '').trim());
      existing.security_name = stripNul((input.security_name ?? '').trim());
      existing.asset_type = stripNul((input.asset_type ?? 'equity').trim()) || 'equity';
      existing.currency = stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD';
      existing.shares = String(input.shares);
      existing.market_price_cents =
        input.market_price_cents !== undefined && input.market_price_cents !== null
          ? Math.trunc(input.market_price_cents)
          : null;
      existing.market_value_cents = Math.trunc(input.market_value_cents);
      existing.raw_cost_basis_cents =
        input.raw_cost_basis_cents !== undefined && input.raw_cost_basis_cents !== null
          ? Math.trunc(input.raw_cost_basis_cents)
          : null;
      if (existing.cost_basis_mode !== 'manual') {
        existing.cost_basis_total_cents =
          input.cost_basis_total_cents !== undefined && input.cost_basis_total_cents !== null
            ? Math.trunc(input.cost_basis_total_cents)
            : null;
        existing.cost_basis_per_share_cents =
          input.cost_basis_per_share_cents !== undefined &&
          input.cost_basis_per_share_cents !== null
            ? Math.trunc(input.cost_basis_per_share_cents)
            : null;
        existing.cost_basis_needs_review = Boolean(input.cost_basis_needs_review ?? false);
      }
      existing.as_of = toIsoTs(input.as_of);
      existing.updated_at = now;
      return clone(existing);
    }

    const row: WealthHoldingRecord = {
      id: this.nextWealthHoldingId++,
      account_id: accountId,
      source: input.source,
      external_holding_key: extKey,
      symbol: stripNul((input.symbol ?? '').trim()),
      security_name: stripNul((input.security_name ?? '').trim()),
      asset_type: stripNul((input.asset_type ?? 'equity').trim()) || 'equity',
      currency: stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD',
      shares: String(input.shares),
      market_price_cents:
        input.market_price_cents !== undefined && input.market_price_cents !== null
          ? Math.trunc(input.market_price_cents)
          : null,
      market_value_cents: Math.trunc(input.market_value_cents),
      raw_cost_basis_cents:
        input.raw_cost_basis_cents !== undefined && input.raw_cost_basis_cents !== null
          ? Math.trunc(input.raw_cost_basis_cents)
          : null,
      cost_basis_total_cents:
        input.cost_basis_total_cents !== undefined && input.cost_basis_total_cents !== null
          ? Math.trunc(input.cost_basis_total_cents)
          : null,
      cost_basis_per_share_cents:
        input.cost_basis_per_share_cents !== undefined && input.cost_basis_per_share_cents !== null
          ? Math.trunc(input.cost_basis_per_share_cents)
          : null,
      cost_basis_mode: input.cost_basis_mode ?? 'auto',
      cost_basis_needs_review: Boolean(input.cost_basis_needs_review ?? false),
      as_of: toIsoTs(input.as_of),
      updated_at: now,
    };
    this.wealthHoldings.set(row.id, row);
    return clone(row);
  }

  async deleteMissingProviderHoldings(
    accountId: number,
    source: WealthDataSource,
    keepKeys: string[],
  ): Promise<number> {
    const keepSet = new Set(keepKeys.map((k) => stripNul(k.trim())));
    let deleted = 0;
    for (const [hId, h] of this.wealthHoldings.entries()) {
      if (
        h.account_id === Math.trunc(accountId) &&
        h.source === source &&
        !keepSet.has(h.external_holding_key)
      ) {
        this.wealthHoldings.delete(hId);
        deleted += 1;
      }
    }
    return deleted;
  }

  async listWealthHoldings(opts?: ListWealthHoldingsOptions): Promise<WealthHoldingRecord[]> {
    if (opts?.accountIds !== undefined && opts.accountIds.length === 0) {
      return [];
    }
    if (opts?.sources !== undefined && opts.sources.length === 0) {
      return [];
    }
    const idSet = opts?.accountIds ? new Set(opts.accountIds.map((id) => Math.trunc(id))) : null;
    const sourceSet = opts?.sources ? new Set(opts.sources) : null;
    const rows = Array.from(this.wealthHoldings.values()).filter((h) => {
      if (idSet && !idSet.has(h.account_id)) return false;
      if (sourceSet && !sourceSet.has(h.source)) return false;
      if (opts?.needsReviewOnly && !h.cost_basis_needs_review) return false;
      return true;
    });
    rows.sort((a, b) => {
      if (a.market_value_cents !== b.market_value_cents) {
        return b.market_value_cents - a.market_value_cents;
      }
      if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
      return a.id - b.id;
    });
    return clone(rows);
  }

  async getWealthHolding(holdingId: number): Promise<WealthHoldingRecord | null> {
    const row = this.wealthHoldings.get(Math.trunc(holdingId));
    return row ? clone(row) : null;
  }

  async updateWealthHolding(
    holdingId: number,
    input: UpdateWealthHoldingInput,
  ): Promise<WealthHoldingRecord | null> {
    const existing = this.wealthHoldings.get(Math.trunc(holdingId));
    if (!existing) return null;
    if (input.symbol !== undefined && input.symbol !== null) {
      existing.symbol = stripNul(input.symbol.trim());
    }
    if (input.security_name !== undefined && input.security_name !== null) {
      existing.security_name = stripNul(input.security_name.trim());
    }
    if (input.asset_type !== undefined && input.asset_type !== null) {
      existing.asset_type = stripNul(input.asset_type.trim());
    }
    if (input.currency !== undefined && input.currency !== null) {
      existing.currency = stripNul(input.currency.trim().toUpperCase());
    }
    if (input.shares !== undefined && input.shares !== null) {
      existing.shares = String(input.shares);
    }
    if ('market_price_cents' in input) {
      existing.market_price_cents =
        input.market_price_cents !== null && input.market_price_cents !== undefined
          ? Math.trunc(input.market_price_cents)
          : null;
    }
    if (input.market_value_cents !== undefined && input.market_value_cents !== null) {
      existing.market_value_cents = Math.trunc(input.market_value_cents);
    }
    if ('raw_cost_basis_cents' in input) {
      existing.raw_cost_basis_cents =
        input.raw_cost_basis_cents !== null && input.raw_cost_basis_cents !== undefined
          ? Math.trunc(input.raw_cost_basis_cents)
          : null;
    }
    if ('cost_basis_total_cents' in input) {
      existing.cost_basis_total_cents =
        input.cost_basis_total_cents !== null && input.cost_basis_total_cents !== undefined
          ? Math.trunc(input.cost_basis_total_cents)
          : null;
    }
    if ('cost_basis_per_share_cents' in input) {
      existing.cost_basis_per_share_cents =
        input.cost_basis_per_share_cents !== null && input.cost_basis_per_share_cents !== undefined
          ? Math.trunc(input.cost_basis_per_share_cents)
          : null;
    }
    if (input.cost_basis_mode !== undefined && input.cost_basis_mode !== null) {
      existing.cost_basis_mode = input.cost_basis_mode;
    }
    if (input.cost_basis_needs_review !== undefined && input.cost_basis_needs_review !== null) {
      existing.cost_basis_needs_review = Boolean(input.cost_basis_needs_review);
    }
    if ('as_of' in input) {
      existing.as_of = toIsoTs(input.as_of);
    }
    existing.updated_at = new Date().toISOString();
    return clone(existing);
  }

  async deleteManualWealthHolding(holdingId: number): Promise<boolean> {
    const id = Math.trunc(holdingId);
    const existing = this.wealthHoldings.get(id);
    if (!existing || existing.source !== 'manual') {
      return false;
    }
    return this.wealthHoldings.delete(id);
  }

  async upsertWealthHoldingSnapshot(
    input: UpsertWealthHoldingSnapshotInput,
  ): Promise<WealthHoldingSnapshotRecord> {
    const accountId = Math.trunc(input.account_id);
    const snapshotDate = toIsoDate(input.snapshot_date)!;
    const holdingKey = stripNul(input.holding_key.trim());
    const key = `${accountId}|${snapshotDate}|${holdingKey}`;
    const existing = this.wealthHoldingSnapshots.get(key);

    if (existing) {
      existing.symbol = stripNul((input.symbol ?? '').trim());
      existing.shares = String(input.shares);
      existing.market_value_cents = Math.trunc(input.market_value_cents);
      existing.cost_basis_total_cents =
        input.cost_basis_total_cents !== undefined && input.cost_basis_total_cents !== null
          ? Math.trunc(input.cost_basis_total_cents)
          : null;
      return clone(existing);
    }

    const row: WealthHoldingSnapshotRecord = {
      id: this.nextWealthHoldingSnapshotId++,
      account_id: accountId,
      snapshot_date: snapshotDate,
      holding_key: holdingKey,
      symbol: stripNul((input.symbol ?? '').trim()),
      shares: String(input.shares),
      market_value_cents: Math.trunc(input.market_value_cents),
      cost_basis_total_cents:
        input.cost_basis_total_cents !== undefined && input.cost_basis_total_cents !== null
          ? Math.trunc(input.cost_basis_total_cents)
          : null,
    };
    this.wealthHoldingSnapshots.set(key, row);
    return clone(row);
  }

  async listWealthHoldingSnapshots(
    opts?: ListWealthHoldingSnapshotsOptions,
  ): Promise<WealthHoldingSnapshotRecord[]> {
    if (opts?.accountIds !== undefined && opts.accountIds.length === 0) {
      return [];
    }
    if (opts?.holdingKeys !== undefined && opts.holdingKeys.length === 0) {
      return [];
    }
    const idSet = opts?.accountIds ? new Set(opts.accountIds.map((id) => Math.trunc(id))) : null;
    const keySet = opts?.holdingKeys
      ? new Set(opts.holdingKeys.map((k) => stripNul(k.trim())))
      : null;
    const fromDate = toIsoDate(opts?.fromDate);
    const toDate = toIsoDate(opts?.toDate);
    const rows = Array.from(this.wealthHoldingSnapshots.values()).filter((s) => {
      if (idSet && !idSet.has(s.account_id)) return false;
      if (keySet && !keySet.has(s.holding_key)) return false;
      if (fromDate && s.snapshot_date < fromDate) return false;
      if (toDate && s.snapshot_date > toDate) return false;
      return true;
    });
    rows.sort((a, b) => {
      if (a.snapshot_date !== b.snapshot_date) return a.snapshot_date < b.snapshot_date ? -1 : 1;
      if (a.account_id !== b.account_id) return a.account_id - b.account_id;
      return a.holding_key < b.holding_key ? -1 : a.holding_key > b.holding_key ? 1 : 0;
    });
    return clone(rows);
  }

  async upsertWealthTransactions(
    inputs: UpsertWealthTransactionInput[],
  ): Promise<WealthTransactionRecord[]> {
    const out: WealthTransactionRecord[] = [];
    const now = new Date().toISOString();
    for (const input of inputs) {
      const accountId = Math.trunc(input.account_id);
      const extId = stripNul(input.external_tx_id.trim());
      let existing: WealthTransactionRecord | undefined;
      for (const tx of this.wealthTransactions.values()) {
        if (
          tx.account_id === accountId &&
          tx.provider === input.provider &&
          tx.external_tx_id === extId
        ) {
          existing = tx;
          break;
        }
      }

      if (existing) {
        existing.posted_date = toIsoDate(input.posted_date)!;
        existing.transacted_at = toIsoTs(input.transacted_at);
        existing.amount_cents = Math.trunc(input.amount_cents);
        existing.currency = stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD';
        existing.payee = stripNul((input.payee ?? '').trim());
        existing.description = stripNul((input.description ?? '').trim());
        existing.is_pending = Boolean(input.is_pending ?? false);
        if (!existing.user_edited) {
          existing.tx_type = input.tx_type ?? 'other';
          existing.is_transfer = Boolean(input.is_transfer ?? false);
          const cleanTag = stripNul((input.tag ?? '').trim());
          if (cleanTag) {
            existing.tag = cleanTag;
          }
        }
        existing.raw_metadata_json = stripNulJson(input.raw_metadata_json ?? {});
        existing.updated_at = now;
        out.push(clone(existing));
      } else {
        const row: WealthTransactionRecord = {
          id: this.nextWealthTransactionId++,
          account_id: accountId,
          provider: input.provider,
          external_tx_id: extId,
          posted_date: toIsoDate(input.posted_date)!,
          transacted_at: toIsoTs(input.transacted_at),
          amount_cents: Math.trunc(input.amount_cents),
          currency: stripNul((input.currency ?? 'USD').trim().toUpperCase()) || 'USD',
          payee: stripNul((input.payee ?? '').trim()),
          description: stripNul((input.description ?? '').trim()),
          tx_type: input.tx_type ?? 'other',
          is_pending: Boolean(input.is_pending ?? false),
          is_transfer: Boolean(input.is_transfer ?? false),
          user_edited: false,
          tag: stripNul((input.tag ?? '').trim()),
          raw_metadata_json: stripNulJson(input.raw_metadata_json ?? {}),
          spend_category_id: null,
          spend_category_source: 'none',
          spend_category_locked: false,
          normalized_payee: '',
          mcc_code: '',
          created_at: now,
          updated_at: now,
        };
        this.wealthTransactions.set(row.id, row);
        out.push(clone(row));
      }
    }
    return out;
  }

  async listWealthTransactions(
    opts?: ListWealthTransactionsOptions,
  ): Promise<ListWealthTransactionsResult> {
    if (opts?.accountIds !== undefined && opts.accountIds.length === 0) {
      return { transactions: [], totalCount: 0 };
    }
    if (opts?.providers !== undefined && opts.providers.length === 0) {
      return { transactions: [], totalCount: 0 };
    }
    const idSet = opts?.accountIds ? new Set(opts.accountIds.map((id) => Math.trunc(id))) : null;
    const providerSet = opts?.providers ? new Set(opts.providers) : null;
    const fromDate = toIsoDate(opts?.fromDate);
    const toDate = toIsoDate(opts?.toDate);
    const q = opts?.q ? stripNul(opts.q.trim()).toLowerCase() : '';
    const includeTransfers = opts?.includeTransfers ?? true;
    const includeTrades = opts?.includeTrades ?? true;
    const limit = Math.max(1, Math.min(Math.trunc(opts?.limit ?? 50), 500));
    const offset = Math.max(0, Math.trunc(opts?.offset ?? 0));

    const filtered = Array.from(this.wealthTransactions.values()).filter((tx) => {
      if (idSet && !idSet.has(tx.account_id)) return false;
      if (providerSet && !providerSet.has(tx.provider)) return false;
      if (fromDate && tx.posted_date < fromDate) return false;
      if (toDate && tx.posted_date > toDate) return false;
      if (!includeTransfers && tx.is_transfer) return false;
      if (!includeTrades && tx.tx_type === 'trade') return false;
      if (q) {
        const hay = `${tx.payee}\0${tx.description}\0${tx.tag}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    filtered.sort((a, b) => {
      if (a.posted_date !== b.posted_date) return a.posted_date < b.posted_date ? 1 : -1;
      return b.id - a.id;
    });
    return {
      transactions: clone(filtered.slice(offset, offset + limit)),
      totalCount: filtered.length,
    };
  }

  async getWealthTransaction(txId: number): Promise<WealthTransactionRecord | null> {
    const row = this.wealthTransactions.get(Math.trunc(txId));
    return row ? clone(row) : null;
  }

  async applyAddonCardDuplicateLinks(
    primaryAccountId: number,
    clearIds: number[],
    pairs: [number, number][],
  ): Promise<void> {
    for (const id of clearIds) {
      const tx = this.wealthTransactions.get(id);
      if (tx?.account_id === primaryAccountId) tx.duplicate_of_tx_id = null;
    }
    for (const [id, addonId] of pairs) {
      const tx = this.wealthTransactions.get(id);
      if (tx?.account_id === primaryAccountId && !tx.addon_dedup_overridden)
        tx.duplicate_of_tx_id = addonId;
    }
  }

  async updateWealthTransaction(
    txId: number,
    input: UpdateWealthTransactionInput,
  ): Promise<WealthTransactionRecord | null> {
    const existing = this.wealthTransactions.get(Math.trunc(txId));
    if (!existing) return null;
    if (input.is_transfer !== undefined && input.is_transfer !== null) {
      existing.is_transfer = Boolean(input.is_transfer);
    }
    if (input.tag !== undefined && input.tag !== null) {
      existing.tag = stripNul(input.tag.trim());
    }
    if (input.tx_type !== undefined && input.tx_type !== null) {
      existing.tx_type = input.tx_type;
    }
    if (input.ignore_addon_duplicate !== undefined) {
      existing.duplicate_of_tx_id = null;
      existing.addon_dedup_overridden = !input.ignore_addon_duplicate;
    }
    existing.user_edited =
      input.user_edited !== undefined && input.user_edited !== null
        ? Boolean(input.user_edited)
        : true;
    existing.updated_at = new Date().toISOString();
    return clone(existing);
  }

  async createWealthSyncRun(input: CreateWealthSyncRunInput): Promise<WealthSyncRunRecord> {
    const row: WealthSyncRunRecord = {
      id: this.nextWealthSyncRunId++,
      connection_id:
        input.connection_id !== undefined && input.connection_id !== null
          ? Math.trunc(input.connection_id)
          : null,
      provider: input.provider,
      trigger: input.trigger,
      status: 'running',
      stats_json: stripNulJson(input.stats_json ?? {}),
      error_message: null,
      started_at: new Date().toISOString(),
      finished_at: null,
    };
    this.wealthSyncRuns.set(row.id, row);
    return clone(row);
  }

  async finishWealthSyncRun(
    runId: number,
    input: FinishWealthSyncRunInput,
  ): Promise<WealthSyncRunRecord | null> {
    const existing = this.wealthSyncRuns.get(Math.trunc(runId));
    if (!existing) return null;
    existing.status = input.status;
    if (input.stats_json !== undefined && input.stats_json !== null) {
      existing.stats_json = stripNulJson(input.stats_json);
    }
    existing.error_message =
      input.error_message !== undefined && input.error_message !== null
        ? stripNul(input.error_message)
        : null;
    existing.finished_at = new Date().toISOString();
    return clone(existing);
  }

  async listWealthSyncRuns(opts?: ListWealthSyncRunsOptions): Promise<WealthSyncRunRecord[]> {
    const limit = Math.max(1, Math.min(Math.trunc(opts?.limit ?? 20), 200));
    const rows = Array.from(this.wealthSyncRuns.values()).filter((run) => {
      if (
        opts?.connectionId !== undefined &&
        opts.connectionId !== null &&
        run.connection_id !== opts.connectionId
      ) {
        return false;
      }
      if (opts?.provider && run.provider !== opts.provider) return false;
      return true;
    });
    rows.sort((a, b) => b.id - a.id);
    return clone(rows.slice(0, limit));
  }

  // --- Spends & Actual Budget Rules ---

  private stripActualCreds(
    row: ActualBudgetConnectionWithCredentialsRecord,
  ): ActualBudgetConnectionRecord {
    const copy = clone(row) as Partial<ActualBudgetConnectionWithCredentialsRecord>;
    delete copy.encrypted_credentials;
    return copy as ActualBudgetConnectionRecord;
  }

  private promoteOrDeleteStaleActualCategories(staleCatIds: number[]): number {
    if (staleCatIds.length === 0) return 0;
    const lockedReferenced = new Set<number>();
    for (const tx of this.wealthTransactions.values()) {
      if (
        tx.spend_category_locked &&
        tx.spend_category_id &&
        staleCatIds.includes(tx.spend_category_id)
      ) {
        lockedReferenced.add(tx.spend_category_id);
      }
    }

    let promoted = 0;
    const now = new Date().toISOString();
    for (const catId of staleCatIds) {
      const cat = this.spendCategories.get(catId);
      if (!cat) continue;
      if (lockedReferenced.has(catId)) {
        let nextName = cat.name;
        const collision = Array.from(this.spendCategories.values()).some(
          (other) =>
            other.id !== catId &&
            other.source === 'custom' &&
            other.external_id === null &&
            other.group_name.toLowerCase() === cat.group_name.toLowerCase() &&
            other.name.toLowerCase() === cat.name.toLowerCase(),
        );
        if (collision) {
          nextName = `${cat.name} (Preserved #${catId})`;
        }
        cat.source = 'custom';
        cat.external_id = null;
        cat.connection_id = null;
        cat.name = nextName;
        cat.updated_at = now;
        promoted += 1;
      } else {
        this.spendCategories.delete(catId);
        for (const tx of this.wealthTransactions.values()) {
          if (tx.spend_category_id === catId) {
            tx.spend_category_id = null;
          }
        }
        for (const rule of this.spendCategorizationRules.values()) {
          if (rule.target_category_id === catId) {
            rule.target_category_id = null;
          }
        }
      }
    }
    return promoted;
  }

  async getActualBudgetConnection(): Promise<ActualBudgetConnectionRecord | null> {
    const all = Array.from(this.actualBudgetConnections.values()).sort((a, b) => b.id - a.id);
    return all[0] ? this.stripActualCreds(all[0]) : null;
  }

  async getActualBudgetConnectionWithCredentials(
    connectionId?: number,
  ): Promise<ActualBudgetConnectionWithCredentialsRecord | null> {
    if (connectionId !== undefined && Number.isSafeInteger(connectionId) && connectionId > 0) {
      const found = this.actualBudgetConnections.get(Math.trunc(connectionId));
      return found ? clone(found) : null;
    }
    const all = Array.from(this.actualBudgetConnections.values()).sort((a, b) => b.id - a.id);
    return all[0] ? clone(all[0]) : null;
  }

  async upsertActualBudgetConnection(
    input: UpsertActualBudgetConnectionInput,
  ): Promise<ActualBudgetConnectionRecord> {
    const now = new Date().toISOString();
    if (input.id !== undefined && input.id !== null) {
      const existing = this.actualBudgetConnections.get(Math.trunc(input.id));
      if (existing) {
        existing.label = stripNul(input.label.trim()) || 'Actual Budget';
        existing.server_url = stripNul(input.server_url.trim());
        existing.budget_sync_id = stripNul(input.budget_sync_id.trim());
        existing.has_encryption_password = Boolean(input.has_encryption_password);
        existing.encrypted_credentials = stripNul(input.encrypted_credentials);
        existing.status = input.status ?? 'active';
        existing.last_error = null;
        existing.updated_at = now;
        return this.stripActualCreds(existing);
      }
    }
    const row: ActualBudgetConnectionWithCredentialsRecord = {
      id: this.nextActualConnId++,
      label: stripNul(input.label.trim()) || 'Actual Budget',
      server_url: stripNul(input.server_url.trim()),
      budget_sync_id: stripNul(input.budget_sync_id.trim()),
      has_encryption_password: Boolean(input.has_encryption_password),
      encrypted_credentials: stripNul(input.encrypted_credentials),
      status: input.status ?? 'active',
      last_synced_at: null,
      last_error: null,
      categories_synced_count: 0,
      rules_synced_count: 0,
      payees_synced_count: 0,
      created_at: now,
      updated_at: now,
    };
    this.actualBudgetConnections.set(row.id, row);
    return this.stripActualCreds(row);
  }

  async updateActualBudgetConnectionSyncState(
    connectionId: number,
    input: UpdateActualBudgetConnectionSyncStateInput,
  ): Promise<ActualBudgetConnectionRecord | null> {
    const existing = this.actualBudgetConnections.get(Math.trunc(connectionId));
    if (!existing) return null;
    if (input.label !== undefined && input.label !== null) {
      existing.label = stripNul(input.label.trim());
    }
    if (input.status !== undefined && input.status !== null) {
      existing.status = input.status;
    }
    if ('last_synced_at' in input && input.last_synced_at !== undefined) {
      existing.last_synced_at = toIsoTs(input.last_synced_at);
    }
    if ('last_error' in input && input.last_error !== undefined) {
      existing.last_error = input.last_error !== null ? stripNul(String(input.last_error)) : null;
    }
    if (input.categories_synced_count !== undefined && input.categories_synced_count !== null) {
      existing.categories_synced_count = Math.max(0, Math.trunc(input.categories_synced_count));
    }
    if (input.rules_synced_count !== undefined && input.rules_synced_count !== null) {
      existing.rules_synced_count = Math.max(0, Math.trunc(input.rules_synced_count));
    }
    if (input.payees_synced_count !== undefined && input.payees_synced_count !== null) {
      existing.payees_synced_count = Math.max(0, Math.trunc(input.payees_synced_count));
    }
    existing.updated_at = new Date().toISOString();
    return this.stripActualCreds(existing);
  }

  async deleteActualBudgetConnection(
    connectionId: number,
  ): Promise<{ deleted: boolean; promotedLockedCategoriesCount: number }> {
    const connId = Math.trunc(connectionId);
    if (!this.actualBudgetConnections.has(connId)) {
      return { deleted: false, promotedLockedCategoriesCount: 0 };
    }
    const staleCatIds = Array.from(this.spendCategories.values())
      .filter((c) => c.connection_id === connId && c.source === 'actual')
      .map((c) => c.id);
    const promotedLockedCategoriesCount = this.promoteOrDeleteStaleActualCategories(staleCatIds);

    for (const [id, p] of this.actualBudgetPayees.entries()) {
      if (p.connection_id === connId) this.actualBudgetPayees.delete(id);
    }
    for (const [id, r] of this.spendCategorizationRules.entries()) {
      if (r.connection_id === connId) this.spendCategorizationRules.delete(id);
    }
    this.actualBudgetConnections.delete(connId);
    return { deleted: true, promotedLockedCategoriesCount };
  }

  async listSpendCategories(opts?: ListSpendCategoriesOptions): Promise<SpendCategoryRecord[]> {
    const includeHidden = opts?.includeHidden ?? false;
    const includeIncome = opts?.includeIncome ?? false;
    const sourceRank = (s: SpendCategoryRecord['source']) =>
      s === 'actual' ? 0 : s === 'custom' ? 1 : 2;
    const rows = Array.from(this.spendCategories.values()).filter(
      (c) => (includeHidden || !c.is_hidden) && (includeIncome || !c.is_income),
    );
    rows.sort((a, b) => {
      const sr = sourceRank(a.source) - sourceRank(b.source);
      if (sr !== 0) return sr;
      if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
      const gn = a.group_name.toLowerCase().localeCompare(b.group_name.toLowerCase());
      if (gn !== 0) return gn;
      const nm = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      if (nm !== 0) return nm;
      return a.id - b.id;
    });
    return clone(rows);
  }

  async getSpendCategory(categoryId: number): Promise<SpendCategoryRecord | null> {
    const row = this.spendCategories.get(Math.trunc(categoryId));
    return row ? clone(row) : null;
  }

  async createSpendCategory(input: CreateSpendCategoryInput): Promise<SpendCategoryRecord> {
    const name = stripNul(input.name.trim());
    const groupName = stripNul((input.group_name ?? 'Custom').trim()) || 'Custom';
    const source = input.source ?? 'custom';
    const existing = Array.from(this.spendCategories.values()).find(
      (c) =>
        c.source === source &&
        c.external_id === null &&
        c.group_name.toLowerCase() === groupName.toLowerCase() &&
        c.name.toLowerCase() === name.toLowerCase(),
    );
    if (existing) {
      return clone(existing);
    }
    const now = new Date().toISOString();
    const row: SpendCategoryRecord = {
      id: this.nextSpendCategoryId++,
      connection_id: null,
      name,
      group_name: groupName,
      color:
        stripNul((input.color ?? '').trim()) || deterministicCategoryColor(`${groupName}:${name}`),
      source,
      external_id: null,
      is_income: Boolean(input.is_income ?? false),
      is_hidden: false,
      sort_order: Math.trunc(input.sort_order ?? 200),
      created_at: now,
      updated_at: now,
    };
    this.spendCategories.set(row.id, row);
    return clone(row);
  }

  async syncActualBudgetSnapshot(
    connectionId: number,
    snapshot: SyncActualBudgetSnapshotInput,
  ): Promise<SyncActualBudgetSnapshotResult> {
    const connId = Math.trunc(connectionId);
    const now = new Date().toISOString();

    const catIdByExtId = new Map<string, number>();
    const incomingCatExtIds = new Set<string>();

    for (const cat of snapshot.categories) {
      const extId = stripNul(cat.external_id.trim());
      const name = stripNul(cat.name.trim());
      const groupName = stripNul(cat.group_name.trim()) || 'General';
      if (!extId || !name) continue;
      incomingCatExtIds.add(extId);

      const existing = Array.from(this.spendCategories.values()).find(
        (c) => c.source === 'actual' && c.external_id === extId,
      );
      if (existing) {
        existing.connection_id = connId;
        existing.name = name;
        existing.group_name = groupName;
        existing.is_income = Boolean(cat.is_income);
        existing.is_hidden = Boolean(cat.is_hidden);
        existing.sort_order = Math.trunc(cat.sort_order);
        existing.updated_at = now;
        catIdByExtId.set(extId, existing.id);
      } else {
        const row: SpendCategoryRecord = {
          id: this.nextSpendCategoryId++,
          connection_id: connId,
          name,
          group_name: groupName,
          color: deterministicCategoryColor(`${groupName}:${name}`),
          source: 'actual',
          external_id: extId,
          is_income: Boolean(cat.is_income),
          is_hidden: Boolean(cat.is_hidden),
          sort_order: Math.trunc(cat.sort_order),
          created_at: now,
          updated_at: now,
        };
        this.spendCategories.set(row.id, row);
        catIdByExtId.set(extId, row.id);
      }
    }

    const staleCatIds = Array.from(this.spendCategories.values())
      .filter(
        (c) =>
          c.connection_id === connId &&
          c.source === 'actual' &&
          (!c.external_id || !incomingCatExtIds.has(c.external_id)),
      )
      .map((c) => c.id);
    const promotedLockedCategoriesCount = this.promoteOrDeleteStaleActualCategories(staleCatIds);

    const incomingPayeeExtIds = new Set<string>();
    for (const p of snapshot.payees) {
      const extId = stripNul(p.external_id.trim());
      const name = stripNul(p.name.trim());
      if (!extId || !name || p.transfer_acct) continue;
      incomingPayeeExtIds.add(extId);
      const existing = Array.from(this.actualBudgetPayees.values()).find(
        (ep) => ep.connection_id === connId && ep.external_id === extId,
      );
      if (existing) {
        existing.name = name;
        existing.transfer_acct = null;
        existing.updated_at = now;
      } else {
        const row: ActualBudgetPayeeRecord = {
          id: this.nextActualPayeeId++,
          connection_id: connId,
          external_id: extId,
          name,
          transfer_acct: null,
          updated_at: now,
        };
        this.actualBudgetPayees.set(row.id, row);
      }
    }
    for (const [id, ep] of this.actualBudgetPayees.entries()) {
      if (ep.connection_id === connId && !incomingPayeeExtIds.has(ep.external_id)) {
        this.actualBudgetPayees.delete(id);
      }
    }

    const incomingRuleExtIds = new Set<string>();
    for (const r of snapshot.rules) {
      const extId = stripNul(r.external_id.trim());
      if (!extId) continue;
      incomingRuleExtIds.add(extId);
      const targetCatId =
        r.target_category_external_id !== null
          ? (catIdByExtId.get(r.target_category_external_id) ?? null)
          : null;
      const existing = Array.from(this.spendCategorizationRules.values()).find(
        (er) => er.connection_id === connId && er.source === 'actual' && er.external_id === extId,
      );
      if (existing) {
        existing.stage = r.stage;
        existing.conditions_op = r.conditions_op;
        existing.conditions_json = clone(r.conditions_json);
        existing.actions_json = clone(r.actions_json);
        existing.target_category_id = targetCatId;
        existing.priority = Math.trunc(r.priority);
        existing.updated_at = now;
      } else {
        const row: SpendCategorizationRuleRecord = {
          id: this.nextSpendRuleId++,
          connection_id: connId,
          source: 'actual',
          external_id: extId,
          stage: r.stage,
          conditions_op: r.conditions_op,
          conditions_json: clone(r.conditions_json),
          actions_json: clone(r.actions_json),
          target_category_id: targetCatId,
          priority: Math.trunc(r.priority),
          enabled: true,
          created_at: now,
          updated_at: now,
        };
        this.spendCategorizationRules.set(row.id, row);
      }
    }
    for (const [id, er] of this.spendCategorizationRules.entries()) {
      if (
        er.connection_id === connId &&
        er.source === 'actual' &&
        (!er.external_id || !incomingRuleExtIds.has(er.external_id))
      ) {
        this.spendCategorizationRules.delete(id);
      }
    }

    return {
      categoriesSynced: incomingCatExtIds.size,
      payeesSynced: incomingPayeeExtIds.size,
      rulesSynced: incomingRuleExtIds.size,
      promotedLockedCategoriesCount,
    };
  }

  async listActualBudgetPayees(connectionId?: number | null): Promise<ActualBudgetPayeeRecord[]> {
    const rows = Array.from(this.actualBudgetPayees.values()).filter(
      (p) =>
        connectionId === undefined || connectionId === null || p.connection_id === connectionId,
    );
    rows.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id - b.id);
    return clone(rows);
  }

  async listSpendCategorizationRules(
    opts?: ListSpendCategorizationRulesOptions,
  ): Promise<SpendCategorizationRuleRecord[]> {
    const stageRank = (s: SpendCategorizationRuleRecord['stage']) =>
      s === 'pre' ? 0 : s === 'main' ? 1 : 2;
    const rows = Array.from(this.spendCategorizationRules.values())
      .filter((r) => {
        if (opts?.source && r.source !== opts.source) return false;
        if (opts?.enabledOnly && !r.enabled) return false;
        return true;
      })
      .map((r) => ({
        ...clone(r),
        target_category_name:
          r.target_category_id !== null
            ? (this.spendCategories.get(r.target_category_id)?.name ?? null)
            : null,
      }));
    rows.sort((a, b) => {
      if (a.source !== b.source) return a.source === 'custom' ? -1 : 1;
      const sr = stageRank(a.stage) - stageRank(b.stage);
      if (sr !== 0) return sr;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.id - b.id;
    });
    return rows;
  }

  async createSpendCategorizationRule(
    input: CreateSpendCategorizationRuleInput,
  ): Promise<SpendCategorizationRuleRecord> {
    const now = new Date().toISOString();
    const targetId = Math.trunc(input.target_category_id);
    const row: SpendCategorizationRuleRecord = {
      id: this.nextSpendRuleId++,
      connection_id: null,
      source: input.source ?? 'custom',
      external_id: null,
      stage: input.stage ?? 'main',
      conditions_op: input.conditions_op ?? 'and',
      conditions_json: stripNulJson(clone(input.conditions_json)),
      actions_json: stripNulJson(
        clone(input.actions_json ?? [{ op: 'set', field: 'category', value: String(targetId) }]),
      ),
      target_category_id: targetId,
      target_category_name: this.spendCategories.get(targetId)?.name ?? null,
      priority: Math.trunc(input.priority ?? 100),
      enabled: input.enabled ?? true,
      created_at: now,
      updated_at: now,
    };
    this.spendCategorizationRules.set(row.id, row);
    return clone(row);
  }

  async updateSpendCategorizationRule(
    ruleId: number,
    input: UpdateSpendCategorizationRuleInput,
  ): Promise<SpendCategorizationRuleRecord | null> {
    const existing = this.spendCategorizationRules.get(Math.trunc(ruleId));
    if (!existing) return null;
    if (input.target_category_id !== undefined && input.target_category_id !== null) {
      existing.target_category_id = Math.trunc(input.target_category_id);
    }
    if (input.conditions_op !== undefined && input.conditions_op !== null) {
      existing.conditions_op = input.conditions_op;
    }
    if (input.conditions_json !== undefined && input.conditions_json !== null) {
      existing.conditions_json = stripNulJson(clone(input.conditions_json));
    }
    if (input.priority !== undefined && input.priority !== null) {
      existing.priority = Math.trunc(input.priority);
    }
    if (input.enabled !== undefined && input.enabled !== null) {
      existing.enabled = Boolean(input.enabled);
    }
    existing.updated_at = new Date().toISOString();
    return {
      ...clone(existing),
      target_category_name:
        existing.target_category_id !== null
          ? (this.spendCategories.get(existing.target_category_id)?.name ?? null)
          : null,
    };
  }

  async deleteSpendCategorizationRule(ruleId: number): Promise<boolean> {
    const existing = this.spendCategorizationRules.get(Math.trunc(ruleId));
    if (!existing || existing.source !== 'custom') return false;
    return this.spendCategorizationRules.delete(Math.trunc(ruleId));
  }

  async updateWealthTransactionCategory(
    txId: number,
    input: UpdateWealthTransactionCategoryInput,
  ): Promise<WealthTransactionRecord | null> {
    const existing = this.wealthTransactions.get(Math.trunc(txId));
    if (!existing) return null;
    existing.spend_category_id =
      input.spend_category_id !== null ? Math.trunc(input.spend_category_id) : null;
    existing.spend_category_source = input.spend_category_source;
    existing.spend_category_locked = Boolean(input.spend_category_locked);
    if (input.normalized_payee !== undefined) {
      existing.normalized_payee = stripNul(input.normalized_payee.trim());
    }
    if (input.mcc_code !== undefined) {
      existing.mcc_code = stripNul(input.mcc_code.trim());
    }
    existing.updated_at = new Date().toISOString();
    return clone(existing);
  }

  async batchUpdateWealthTransactionCategories(
    updates: BatchUpdateWealthTransactionCategoryInput[],
  ): Promise<number> {
    let count = 0;
    const now = new Date().toISOString();
    for (const u of updates) {
      const existing = this.wealthTransactions.get(Math.trunc(u.tx_id));
      if (!existing || existing.spend_category_locked) continue;
      existing.spend_category_id =
        u.spend_category_id !== null ? Math.trunc(u.spend_category_id) : null;
      existing.spend_category_source = u.spend_category_source;
      existing.normalized_payee = stripNul(u.normalized_payee.trim());
      existing.mcc_code = stripNul(u.mcc_code.trim());
      existing.updated_at = now;
      count += 1;
    }
    return count;
  }
}
