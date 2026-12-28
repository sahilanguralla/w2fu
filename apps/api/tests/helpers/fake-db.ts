import { randomUUID } from 'node:crypto';
import type {
  AccountRecord,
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
  RsuGrantRecord,
  RsuVestRecord,
  SyncRunRecord,
  SyncRunStats,
  TaxConfig,
} from '@w2fu/shared';
import type {
  ActiveSessionRecord,
  CreateEstimatedPaymentInput,
  DatabasePort,
  DocumentPageInput,
  LineItemInsertInput,
  ListDocumentsOptions,
  ListLineItemsOptions,
  OverrideLineItemDbInput,
  RecordMoveLogInput,
  SaveDocumentParseInput,
  SchemaReadinessResult,
  SessionRecord,
  TaxConfigRow,
  UpdateAccountInput,
  UpdateDocumentPathInput,
  UpdateRsuGrantInput,
  UpdateRsuVestInput,
  UpsertAccountInput,
  UpsertDocumentInput,
  UpsertLabelMappingInput,
  UpsertPriorYearInput,
  UpsertRsuGrantInput,
  UpsertRsuVestInput,
  UserRecord,
  UserWithPasswordRecord,
} from '../../src/types/db.js';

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

  private nextPaymentId = 1;

  private nextPageId = 1;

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

  async listAccounts(opts?: { activeOnly?: boolean }): Promise<AccountRecord[]> {
    const activeOnly = opts?.activeOnly ?? false;
    const rows = Array.from(this.accounts.values()).filter((a) => !activeOnly || a.is_active);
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
    const owner = input.owner ?? 'joint';
    const taxWrapper = input.tax_wrapper ?? 'taxable';

    for (const existing of this.accounts.values()) {
      if (
        existing.institution.toLowerCase() === cleanInst.toLowerCase() &&
        existing.account_last4 === cleanLast4 &&
        existing.owner === owner &&
        existing.plan_number === cleanPlan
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
      is_active: input.is_active ?? true,
      assumptions_json: stripNulJson(input.assumptions_json ?? {}),
      created_at: now,
      updated_at: now,
    };
    this.accounts.set(row.id, row);
    return clone(row);
  }

  async updateAccount(accountId: number, input: UpdateAccountInput): Promise<AccountRecord | null> {
    const existing = this.accounts.get(accountId);
    if (!existing) return null;
    if (input.account_label !== undefined && input.account_label !== null) {
      existing.account_label = stripNul(input.account_label.trim());
    }
    if (input.owner !== undefined && input.owner !== null) {
      existing.owner = input.owner;
    }
    if (input.tax_wrapper !== undefined && input.tax_wrapper !== null) {
      existing.tax_wrapper = input.tax_wrapper;
    }
    if (input.assumptions_json !== undefined && input.assumptions_json !== null) {
      existing.assumptions_json = stripNulJson(input.assumptions_json);
    }
    if (input.is_active !== undefined && input.is_active !== null) {
      existing.is_active = Boolean(input.is_active);
    }
    existing.updated_at = new Date().toISOString();
    return clone(existing);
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
}
