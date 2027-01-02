import type {
  AccountKind,
  AccountRecord,
  AccountSourceKind,
  AccountSubtype,
  ActualBudgetConnectionRecord,
  ActualBudgetConnectionStatus,
  ActualBudgetPayeeRecord,
  AmountScope,
  ArchiveAccountResponse,
  ConfidenceStatus,
  CostBasisMode,
  DocumentPageRecord,
  DocumentRecord,
  DocumentSource,
  DocumentStatus,
  DuplicateResolveAction,
  ExtractionStatus,
  GrantOwnerRole,
  HouseholdSettings,
  IgnoredMissingPeriodRecord,
  LabelMappingRecord,
  LineItemAuditRecord,
  LineItemRecord,
  MoveLogRecord,
  OwnerRole,
  ParseStatus,
  PdfTable,
  PriorYearReturnRecord,
  ProviderAccountSyncStatus,
  ReconciliationStatus,
  RestoreAccountResponse,
  RsuBalanceMode,
  RsuGrantRecord,
  RsuVestRecord,
  SourcePriority,
  SpendCategorizationRuleRecord,
  SpendCategoryOrigin,
  SpendCategoryRecord,
  SpendCategorySource,
  SpendRuleAction,
  SpendRuleCondition,
  SpendRuleConditionsOp,
  SpendRuleSource,
  SpendRuleStage,
  SyncRunRecord,
  SyncRunStats,
  TaxConfig,
  TaxWrapper,
  VestStatus,
  WealthBalanceSnapshotRecord,
  WealthConnectionRecord,
  WealthConnectionStatus,
  WealthDataSource,
  WealthHoldingRecord,
  WealthHoldingSnapshotRecord,
  WealthProvider,
  WealthProviderAccountRecord,
  WealthSyncRunRecord,
  WealthSyncStatus,
  WealthSyncTrigger,
  WealthTransactionRecord,
  WealthTxType,
  EstimatedPaymentRecord,
} from '@w2fu/shared';

export interface UserRecord {
  id: number;
  username: string;
  role: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface UserWithPasswordRecord extends UserRecord {
  password_hash: string;
}

export interface SessionRecord {
  id: number;
  user_id: number;
  token_hash: string;
  csrf_token: string;
  expires_at: string;
  created_at: string;
}

export interface ActiveSessionRecord extends SessionRecord {
  username: string;
  role: string;
  is_active?: boolean;
}

export interface UpsertDocumentInput {
  id?: string | null;
  sha256: string;
  nextcloud_path?: string | null;
  nextcloud_etag?: string | null;
  original_filename: string;
  cache_filename: string;
  size_bytes: number;
  tax_year?: number | null;
  folder_path?: string;
  source: DocumentSource;
  status?: DocumentStatus;
  extraction_status?: ExtractionStatus;
  page_count?: number;
  text_char_count?: number;
  extraction_error?: string | null;
  account_id?: number | null;
  last_synced_at?: Date | string | null;
}

export interface ListDocumentsOptions {
  taxYear?: number | null;
  status?: DocumentStatus | null;
  includeArchived?: boolean;
}

export interface DocumentPageInput {
  page_number: number;
  raw_text?: string;
  tables_json?: PdfTable[];
  tables?: PdfTable[];
}

export interface SaveDocumentParseInput {
  docOwner: OwnerRole | null;
  docCategory: string | null;
  institution: string | null;
  parserName: string;
  parserVersion: string;
  parseStatus: ParseStatus;
  parseMetadataJson: Record<string, unknown>;
  accountId?: number | null;
  taxYear?: number | null;
}

export interface UpdateDocumentPathInput {
  nextcloudPath: string;
  folderPath: string;
  originalFilename: string;
  taxYear: number | null;
  nextcloudEtag?: string | null;
}

export interface UpsertAccountInput {
  institution: string;
  account_label: string;
  account_last4?: string;
  owner?: OwnerRole;
  tax_wrapper?: TaxWrapper;
  plan_number?: string;
  assumptions_json?: Record<string, unknown> | null;
  is_active?: boolean;
  account_kind?: AccountKind;
  account_subtype?: AccountSubtype;
  rsu_balance_mode?: RsuBalanceMode;
  disambiguator?: string;
  source_kind?: AccountSourceKind;
  include_in_net_worth?: boolean;
  currency?: string;
  balance_source_priority?: SourcePriority;
  holdings_source_priority?: SourcePriority;
  transactions_source_priority?: SourcePriority;
}

export class AccountRestoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountRestoreConflictError';
  }
}

export interface UpdateAccountInput {
  parent_account_id?: number | null;
  account_label?: string | null;
  owner?: OwnerRole | null;
  tax_wrapper?: TaxWrapper | null;
  plan_number?: string | null;
  assumptions_json?: Record<string, unknown> | null;
  is_active?: boolean | null;
  account_kind?: AccountKind | null;
  account_subtype?: AccountSubtype | null;
  rsu_balance_mode?: RsuBalanceMode | null;
  disambiguator?: string | null;
  source_kind?: AccountSourceKind | null;
  include_in_net_worth?: boolean | null;
  currency?: string | null;
  balance_source_priority?: SourcePriority | null;
  holdings_source_priority?: SourcePriority | null;
  transactions_source_priority?: SourcePriority | null;
}

// --- Wealth Monitoring ---

export interface WealthConnectionWithCredentialsRecord extends WealthConnectionRecord {
  encrypted_credentials: string;
}

export interface CreateWealthConnectionInput {
  provider: WealthProvider;
  label: string;
  default_owner?: OwnerRole;
  status?: WealthConnectionStatus;
  external_user_id?: string | null;
  encrypted_credentials: string;
}

export interface UpdateWealthConnectionSyncStateInput {
  label?: string | null;
  default_owner?: OwnerRole | null;
  status?: WealthConnectionStatus | null;
  external_user_id?: string | null;
  encrypted_credentials?: string | null;
  last_synced_at?: string | Date | null;
  last_error?: string | null;
  requests_today_count?: number | null;
  requests_today_date?: string | Date | null;
}

export interface ListWealthConnectionsOptions {
  provider?: WealthProvider;
  status?: WealthConnectionStatus;
}

export interface UpsertWealthProviderAccountInput {
  connection_id: number;
  provider: WealthProvider;
  external_account_id: string;
  institution_name?: string;
  account_name?: string;
  account_number_last4?: string;
  account_type_raw?: string;
  currency?: string;
  canonical_account_id?: number | null;
  sync_status?: ProviderAccountSyncStatus;
  raw_balance_cents?: number | null;
  available_balance_cents?: number | null;
  balance_as_of?: string | Date | null;
  last_synced_at?: string | Date | null;
  metadata_json?: Record<string, unknown> | null;
}

export interface ListWealthProviderAccountsOptions {
  connectionId?: number | null;
  canonicalAccountId?: number | null;
  provider?: WealthProvider | null;
  syncStatus?: ProviderAccountSyncStatus | null;
}

export interface UpdateWealthProviderAccountLinkInput {
  canonical_account_id?: number | null;
  sync_status?: ProviderAccountSyncStatus | null;
}

export interface UpsertWealthBalanceSnapshotInput {
  account_id: number;
  snapshot_date: string | Date;
  balance_cents: number;
  available_balance_cents?: number | null;
  source: WealthDataSource;
  captured_at?: string | Date | null;
}

export interface ListWealthBalanceSnapshotsOptions {
  accountIds?: number[];
  fromDate?: string;
  toDate?: string;
}

export interface UpsertWealthHoldingInput {
  account_id: number;
  source: WealthDataSource;
  external_holding_key: string;
  symbol?: string;
  security_name?: string;
  asset_type?: string;
  currency?: string;
  shares: string | number;
  market_price_cents?: number | null;
  market_value_cents: number;
  raw_cost_basis_cents?: number | null;
  cost_basis_total_cents?: number | null;
  cost_basis_per_share_cents?: number | null;
  cost_basis_mode?: CostBasisMode;
  cost_basis_needs_review?: boolean;
  as_of?: string | Date | null;
}

export interface ListWealthHoldingsOptions {
  accountIds?: number[];
  sources?: WealthDataSource[];
  needsReviewOnly?: boolean;
}

export interface UpdateWealthHoldingInput {
  symbol?: string | null;
  security_name?: string | null;
  asset_type?: string | null;
  currency?: string | null;
  shares?: string | number | null;
  market_price_cents?: number | null;
  market_value_cents?: number | null;
  raw_cost_basis_cents?: number | null;
  cost_basis_total_cents?: number | null;
  cost_basis_per_share_cents?: number | null;
  cost_basis_mode?: CostBasisMode | null;
  cost_basis_needs_review?: boolean | null;
  as_of?: string | Date | null;
}

export interface UpsertWealthHoldingSnapshotInput {
  account_id: number;
  snapshot_date: string | Date;
  holding_key: string;
  symbol?: string;
  shares: string | number;
  market_value_cents: number;
  cost_basis_total_cents?: number | null;
}

export interface ListWealthHoldingSnapshotsOptions {
  accountIds?: number[];
  fromDate?: string;
  toDate?: string;
  holdingKeys?: string[];
}

export interface UpsertWealthTransactionInput {
  account_id: number;
  provider: WealthDataSource;
  external_tx_id: string;
  posted_date: string | Date;
  transacted_at?: string | Date | null;
  amount_cents: number;
  currency?: string;
  payee?: string;
  description?: string;
  tx_type?: WealthTxType;
  is_pending?: boolean;
  is_transfer?: boolean;
  tag?: string;
  raw_metadata_json?: Record<string, unknown> | null;
}

export interface ListWealthTransactionsOptions {
  accountIds?: number[];
  providers?: WealthDataSource[];
  fromDate?: string;
  toDate?: string;
  q?: string;
  includeTransfers?: boolean;
  includeTrades?: boolean;
  limit?: number;
  offset?: number;
}

export interface ListWealthTransactionsResult {
  transactions: WealthTransactionRecord[];
  totalCount: number;
}

export interface UpdateWealthTransactionInput {
  ignore_addon_duplicate?: boolean;
  is_transfer?: boolean | null;
  tag?: string | null;
  tx_type?: WealthTxType | null;
  user_edited?: boolean | null;
}

export interface CreateWealthSyncRunInput {
  connection_id?: number | null;
  provider: WealthProvider | 'all';
  trigger: WealthSyncTrigger;
  stats_json?: Record<string, unknown> | null;
}

export interface FinishWealthSyncRunInput {
  status: Exclude<WealthSyncStatus, 'running'>;
  stats_json?: Record<string, unknown> | null;
  error_message?: string | null;
}

export interface ListWealthSyncRunsOptions {
  connectionId?: number | null;
  provider?: (WealthProvider | 'all') | null;
  limit?: number;
}

// --- Spends & Actual Budget Rules ---

export interface ActualBudgetConnectionWithCredentialsRecord extends ActualBudgetConnectionRecord {
  encrypted_credentials: string;
}

export interface UpsertActualBudgetConnectionInput {
  id?: number | null;
  label: string;
  server_url: string;
  budget_sync_id: string;
  has_encryption_password: boolean;
  encrypted_credentials: string;
  status?: ActualBudgetConnectionStatus;
}

export interface UpdateActualBudgetConnectionSyncStateInput {
  label?: string | null;
  status?: ActualBudgetConnectionStatus | null;
  last_synced_at?: string | Date | null;
  last_error?: string | null;
  categories_synced_count?: number | null;
  rules_synced_count?: number | null;
  payees_synced_count?: number | null;
}

export interface CreateSpendCategoryInput {
  name: string;
  group_name?: string;
  color?: string;
  source?: SpendCategoryOrigin;
  is_income?: boolean;
  sort_order?: number;
}

export interface ListSpendCategoriesOptions {
  includeHidden?: boolean;
  includeIncome?: boolean;
}

export interface SyncActualBudgetSnapshotInput {
  categories: {
    external_id: string;
    name: string;
    group_name: string;
    is_income: boolean;
    is_hidden: boolean;
    sort_order: number;
  }[];
  payees: {
    external_id: string;
    name: string;
    transfer_acct: string | null;
  }[];
  rules: {
    external_id: string;
    stage: SpendRuleStage;
    conditions_op: SpendRuleConditionsOp;
    conditions_json: SpendRuleCondition[];
    actions_json: SpendRuleAction[];
    target_category_external_id: string | null;
    priority: number;
  }[];
}

export interface SyncActualBudgetSnapshotResult {
  categoriesSynced: number;
  payeesSynced: number;
  rulesSynced: number;
  promotedLockedCategoriesCount: number;
}

export interface CreateSpendCategorizationRuleInput {
  source?: SpendRuleSource;
  stage?: SpendRuleStage;
  conditions_op?: SpendRuleConditionsOp;
  conditions_json: SpendRuleCondition[];
  actions_json?: SpendRuleAction[];
  target_category_id: number;
  priority?: number;
  enabled?: boolean;
}

export interface UpdateSpendCategorizationRuleInput {
  target_category_id?: number | null;
  conditions_op?: SpendRuleConditionsOp | null;
  conditions_json?: SpendRuleCondition[] | null;
  priority?: number | null;
  enabled?: boolean | null;
}

export interface ListSpendCategorizationRulesOptions {
  source?: SpendRuleSource | null;
  enabledOnly?: boolean;
}

export interface UpdateWealthTransactionCategoryInput {
  spend_category_id: number | null;
  spend_category_source: SpendCategorySource;
  spend_category_locked: boolean;
  normalized_payee?: string;
  mcc_code?: string;
}

export interface BatchUpdateWealthTransactionCategoryInput {
  tx_id: number;
  spend_category_id: number | null;
  spend_category_source: SpendCategorySource;
  normalized_payee: string;
  mcc_code: string;
}

export interface LineItemInsertInput {
  account_id?: number | null;
  tax_year: number;
  page_number?: number | null;
  category: string;
  label: string;
  raw_line?: string | null;
  amount_cents: number;
  owner?: OwnerRole;
  jurisdiction?: string;
  state_code?: string | null;
  taxable_fed?: boolean;
  taxable_ca?: boolean;
  taxable_ny?: boolean;
  taxable_fica?: boolean;
  amount_scope?: AmountScope;
  pay_period_start?: string | Date | null;
  pay_period_end?: string | Date | null;
  parser_tier?: string;
  confidence_status?: ConfidenceStatus;
  reconciliation_status?: ReconciliationStatus;
  reconciliation_note?: string | null;
  explanation?: string | null;
  statement_date?: string | Date | null;
  source_metadata_json?: Record<string, unknown>;
}

export interface ListLineItemsOptions {
  taxYear?: number | null;
  documentId?: string | null;
  activeDocsOnly?: boolean;
}

export interface OverrideLineItemDbInput {
  userId: number | null;
  amountCents?: number | null;
  category?: string | null;
  taxableFed?: boolean | null;
  taxableCa?: boolean | null;
  taxableNy?: boolean | null;
  taxableFica?: boolean | null;
  exclude?: boolean | null;
  reason?: string;
}

export interface UpsertLabelMappingInput {
  institution: string;
  raw_label: string;
  mapped_category: string;
  taxable_fed: boolean;
  taxable_ca: boolean;
  taxable_ny: boolean;
  taxable_fica?: boolean;
  explanation?: string;
}

export interface RecordMoveLogInput {
  documentId: string;
  fromPath: string;
  toPath: string;
  reason: string;
  initiatedBy: string;
}

export interface TaxConfigRow {
  id?: number;
  tax_year: number;
  config_json: TaxConfig;
  created_at?: string;
  updated_at?: string;
}

export interface UpsertPriorYearInput {
  filing_status?: string;
  fed_agi_cents?: number;
  fed_total_tax_cents?: number;
  ca_agi_cents?: number;
  ca_total_tax_cents?: number;
  ny_agi_cents?: number;
  ny_total_tax_cents?: number;
  fed_cap_loss_carryforward_cents?: number;
  ca_cap_loss_carryforward_cents?: number;
  state_returns_json?: Record<string, { agi_cents?: number; total_tax_cents?: number }>;
  source_document_id?: string | null;
  confirmed?: boolean;
  notes?: string | null;
}

export interface UpsertRsuGrantInput {
  grant_label: string;
  ticker?: string;
  assumed_share_price_cents?: number | null;
  ny_allocation_pct?: string | number;
  ca_allocation_pct?: string | number;
  state_allocations_json?: Record<string, number | string>;
  owner?: GrantOwnerRole;
  employer?: string;
  ny_workdays?: number | null;
  total_workdays?: number | null;
  grant_date?: string | Date | null;
  notes?: string | null;
}

export interface UpdateRsuGrantInput {
  grant_label?: string | null;
  owner?: GrantOwnerRole | null;
  employer?: string | null;
  ticker?: string | null;
  assumed_share_price_cents?: number | null;
  ny_allocation_pct?: string | number | null;
  ca_allocation_pct?: string | number | null;
  state_allocations_json?: Record<string, number | string> | null;
  ny_workdays?: number | null;
  total_workdays?: number | null;
  grant_date?: string | Date | null;
  notes?: string | null;
}

export interface UpsertRsuVestInput {
  grant_id: number;
  vest_date: string | Date;
  shares: string | number;
  status?: VestStatus;
  actual_fmv_cents?: number | null;
  actual_gross_cents?: number | null;
  tax_shares_sold?: string | number | null;
  net_shares?: string | number | null;
  sale_price_cents?: number | null;
  total_taxes_cents?: number | null;
  reconciled_document_id?: string | null;
}

export interface UpdateRsuVestInput {
  vest_date?: string | Date | null;
  shares?: string | number | null;
  status?: VestStatus | null;
  actual_fmv_cents?: number | null;
  actual_gross_cents?: number | null;
  tax_shares_sold?: string | number | null;
  net_shares?: string | number | null;
  sale_price_cents?: number | null;
  total_taxes_cents?: number | null;
  reconciled_document_id?: string | null;
}

export interface CreateEstimatedPaymentInput {
  taxYear: number;
  jurisdiction: string;
  paymentDate: string | Date;
  amountCents: number;
  quarter?: number | null;
  notes?: string | null;
}

export interface AppSettingRow {
  key: string;
  value_json: Record<string, unknown>;
  updated_at?: string;
}

export interface SchemaReadinessResult {
  readonly ready: boolean;
  readonly missingTables: readonly string[];
}

export interface DatabasePort {
  open(opts?: { wait?: boolean }): Promise<void>;
  close(): Promise<void>;
  initSchema(): Promise<void>;
  checkSchemaReadiness(requiredTables?: readonly string[]): Promise<SchemaReadinessResult>;

  ensureAdminUser(username: string, passwordHash: string): Promise<UserRecord>;
  getUserByUsername(username: string): Promise<UserWithPasswordRecord | null>;
  createSession(
    userId: number,
    tokenHash: string,
    csrfToken: string,
    expiresAt: Date,
  ): Promise<SessionRecord>;
  getSessionByTokenHash(tokenHash: string): Promise<ActiveSessionRecord | null>;
  deleteUserSessions(userId: number): Promise<void>;

  upsertDocument(doc: UpsertDocumentInput): Promise<DocumentRecord>;
  getDocument(docId: string): Promise<DocumentRecord | null>;
  getDocumentBySha256(sha256: string): Promise<DocumentRecord | null>;
  getDocumentByNextcloudPath(nextcloudPath: string): Promise<DocumentRecord | null>;
  listDocuments(opts?: ListDocumentsOptions): Promise<DocumentRecord[]>;
  markMissingDocuments(presentPaths: Set<string>): Promise<number>;
  saveExtraction(
    docId: string,
    pages: DocumentPageInput[],
    extractionStatus: ExtractionStatus,
    pageCount: number,
    textCharCount: number,
    errorMessage?: string | null,
  ): Promise<void>;
  getDocumentPages(docId: string): Promise<DocumentPageRecord[]>;
  updateDocumentTaxYear(docId: string, taxYear: number | null): Promise<boolean>;
  saveDocumentParse(docId: string, opts: SaveDocumentParseInput): Promise<DocumentRecord | null>;
  updateDocumentPathAfterMove(
    docId: string,
    opts: UpdateDocumentPathInput,
  ): Promise<DocumentRecord | null>;
  resolveDuplicateDocuments(opts: {
    canonicalDocumentId: string;
    duplicateDocumentIds: string[];
    action: DuplicateResolveAction;
    userId: number | null;
    reason?: string;
  }): Promise<{
    processedDocumentIds: string[];
    preservedOverridesCount: number;
    affectedTaxYears: number[];
  }>;
  archiveDocument(docId: string, opts?: { reason?: string }): Promise<DocumentRecord | null>;
  restoreDocument(docId: string): Promise<DocumentRecord | null>;
  deleteDocument(
    docId: string,
  ): Promise<{ deleted: boolean; taxYear: number | null; cacheFilename: string | null }>;
  listIgnoredMissingPeriods(opts?: {
    taxYear?: number | null;
  }): Promise<IgnoredMissingPeriodRecord[]>;
  upsertIgnoredMissingPeriod(input: {
    seriesKey: string;
    taxYear: number;
    periodKey: string;
    reason?: string | null;
    userId?: number | null;
  }): Promise<IgnoredMissingPeriodRecord>;
  deleteIgnoredMissingPeriod(input: {
    seriesKey: string;
    taxYear: number;
    periodKey: string;
  }): Promise<boolean>;

  createSyncRun(trigger: string): Promise<number>;
  finishSyncRun(
    runId: number,
    status: 'success' | 'error',
    statsJson: SyncRunStats,
    errorMessage?: string | null,
  ): Promise<void>;
  getLatestSyncRun(): Promise<SyncRunRecord | null>;

  listAccounts(opts?: {
    activeOnly?: boolean;
    includeArchived?: boolean;
  }): Promise<AccountRecord[]>;
  getAccount(accountId: number): Promise<AccountRecord | null>;
  upsertAccount(input: UpsertAccountInput): Promise<AccountRecord>;
  updateAccount(accountId: number, input: UpdateAccountInput): Promise<AccountRecord | null>;
  archiveAccount(accountId: number): Promise<ArchiveAccountResponse | null>;
  restoreAccount(accountId: number): Promise<RestoreAccountResponse | null>;

  replaceDocumentLineItems(
    docId: string,
    items: LineItemInsertInput[],
    opts?: { preserveOverridden?: boolean },
  ): Promise<LineItemRecord[]>;
  listLineItems(opts?: ListLineItemsOptions): Promise<LineItemRecord[]>;
  getLineItem(itemId: number): Promise<LineItemRecord | null>;
  updateLineItemReconciliation(
    updates:
      Map<number, [ReconciliationStatus, string]> | Record<number, [ReconciliationStatus, string]>,
  ): Promise<number>;
  overrideLineItem(itemId: number, input: OverrideLineItemDbInput): Promise<LineItemRecord | null>;
  confirmLineItem(itemId: number, opts: { userId: number | null }): Promise<LineItemRecord | null>;
  listLineItemAudit(itemId: number): Promise<LineItemAuditRecord[]>;

  listLabelMappings(institution?: string | null): Promise<LabelMappingRecord[]>;
  upsertLabelMapping(input: UpsertLabelMappingInput): Promise<LabelMappingRecord>;

  recordMoveLog(input: RecordMoveLogInput): Promise<MoveLogRecord>;
  listMoveLogs(limit?: number): Promise<MoveLogRecord[]>;
  getMoveLog(moveId: number): Promise<MoveLogRecord | null>;
  markMoveUndone(moveId: number): Promise<MoveLogRecord | null>;

  getTaxConfig(taxYear: number): Promise<TaxConfigRow | null>;
  upsertTaxConfig(taxYear: number, configJson: TaxConfig): Promise<TaxConfigRow>;
  getPriorYearReturn(taxYear: number): Promise<PriorYearReturnRecord | null>;
  upsertPriorYearReturn(
    taxYear: number,
    data: UpsertPriorYearInput,
  ): Promise<PriorYearReturnRecord>;

  listRsuGrants(): Promise<RsuGrantRecord[]>;
  getRsuGrant(grantId: number): Promise<RsuGrantRecord | null>;
  upsertRsuGrant(data: UpsertRsuGrantInput): Promise<RsuGrantRecord>;
  updateRsuGrant(grantId: number, data: UpdateRsuGrantInput): Promise<RsuGrantRecord | null>;
  listRsuVests(grantId?: number | null): Promise<RsuVestRecord[]>;
  upsertRsuVest(data: UpsertRsuVestInput): Promise<RsuVestRecord>;
  upsertProjectedRsuVest(input: {
    grant_id: number;
    vest_date: string;
    shares: string;
  }): Promise<RsuVestRecord | null>;
  updateRsuVest(vestId: number, data: UpdateRsuVestInput): Promise<RsuVestRecord | null>;
  deleteRsuVest(vestId: number): Promise<boolean>;
  deleteProjectedRsuVests(grantId: number, afterDate: string): Promise<number>;

  listEstimatedPayments(taxYear: number): Promise<EstimatedPaymentRecord[]>;
  createEstimatedPayment(input: CreateEstimatedPaymentInput): Promise<EstimatedPaymentRecord>;
  deleteEstimatedPayment(paymentId: number): Promise<boolean>;

  getAppSetting(key: string): Promise<Record<string, unknown> | null>;
  upsertAppSetting(
    key: string,
    valueJson: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  getHouseholdSettings(): Promise<HouseholdSettings>;
  saveHouseholdSettings(payload: HouseholdSettings): Promise<HouseholdSettings>;

  // Wealth Connections
  createWealthConnection(input: CreateWealthConnectionInput): Promise<WealthConnectionRecord>;
  getWealthConnection(connectionId: number): Promise<WealthConnectionRecord | null>;
  getWealthConnectionWithCredentials(
    connectionId: number,
  ): Promise<WealthConnectionWithCredentialsRecord | null>;
  listWealthConnections(opts?: ListWealthConnectionsOptions): Promise<WealthConnectionRecord[]>;
  updateWealthConnectionSyncState(
    connectionId: number,
    input: UpdateWealthConnectionSyncStateInput,
  ): Promise<WealthConnectionRecord | null>;
  incrementWealthConnectionRequestCount(
    connectionId: number,
    utcDate?: string,
  ): Promise<WealthConnectionRecord | null>;
  deleteWealthConnection(connectionId: number): Promise<boolean>;

  // Wealth Provider Accounts
  upsertWealthProviderAccount(
    input: UpsertWealthProviderAccountInput,
  ): Promise<WealthProviderAccountRecord>;
  getWealthProviderAccount(providerAccountId: number): Promise<WealthProviderAccountRecord | null>;
  listWealthProviderAccounts(
    opts?: ListWealthProviderAccountsOptions,
  ): Promise<WealthProviderAccountRecord[]>;
  updateWealthProviderAccountLink(
    providerAccountId: number,
    input: UpdateWealthProviderAccountLinkInput,
  ): Promise<WealthProviderAccountRecord | null>;

  // Transactional Account Merge
  mergeCanonicalAccounts(sourceAccountId: number, targetAccountId: number): Promise<void>;

  // Wealth Balance Snapshots
  upsertWealthBalanceSnapshot(
    input: UpsertWealthBalanceSnapshotInput,
  ): Promise<WealthBalanceSnapshotRecord>;
  batchUpsertWealthBalanceSnapshots(
    inputs: UpsertWealthBalanceSnapshotInput[],
  ): Promise<WealthBalanceSnapshotRecord[]>;
  listWealthBalanceSnapshots(
    opts?: ListWealthBalanceSnapshotsOptions,
  ): Promise<WealthBalanceSnapshotRecord[]>;

  // Wealth Holdings & Holding Snapshots
  upsertWealthHolding(input: UpsertWealthHoldingInput): Promise<WealthHoldingRecord>;
  deleteMissingProviderHoldings(
    accountId: number,
    source: WealthDataSource,
    keepKeys: string[],
  ): Promise<number>;
  listWealthHoldings(opts?: ListWealthHoldingsOptions): Promise<WealthHoldingRecord[]>;
  getWealthHolding(holdingId: number): Promise<WealthHoldingRecord | null>;
  updateWealthHolding(
    holdingId: number,
    input: UpdateWealthHoldingInput,
  ): Promise<WealthHoldingRecord | null>;
  deleteManualWealthHolding(holdingId: number): Promise<boolean>;
  upsertWealthHoldingSnapshot(
    input: UpsertWealthHoldingSnapshotInput,
  ): Promise<WealthHoldingSnapshotRecord>;
  listWealthHoldingSnapshots(
    opts?: ListWealthHoldingSnapshotsOptions,
  ): Promise<WealthHoldingSnapshotRecord[]>;

  // Wealth Transactions
  upsertWealthTransactions(
    inputs: UpsertWealthTransactionInput[],
  ): Promise<WealthTransactionRecord[]>;
  listWealthTransactions(
    opts?: ListWealthTransactionsOptions,
  ): Promise<ListWealthTransactionsResult>;
  getWealthTransaction(txId: number): Promise<WealthTransactionRecord | null>;
  updateWealthTransaction(
    txId: number,
    input: UpdateWealthTransactionInput,
  ): Promise<WealthTransactionRecord | null>;
  applyAddonCardDuplicateLinks(
    primaryAccountId: number,
    clearIds: number[],
    pairs: [number, number][],
  ): Promise<void>;

  // Wealth Sync Runs
  createWealthSyncRun(input: CreateWealthSyncRunInput): Promise<WealthSyncRunRecord>;
  finishWealthSyncRun(
    runId: number,
    input: FinishWealthSyncRunInput,
  ): Promise<WealthSyncRunRecord | null>;
  listWealthSyncRuns(opts?: ListWealthSyncRunsOptions): Promise<WealthSyncRunRecord[]>;

  // Spends & Actual Budget Rules
  getActualBudgetConnection(): Promise<ActualBudgetConnectionRecord | null>;
  getActualBudgetConnectionWithCredentials(
    connectionId?: number,
  ): Promise<ActualBudgetConnectionWithCredentialsRecord | null>;
  upsertActualBudgetConnection(
    input: UpsertActualBudgetConnectionInput,
  ): Promise<ActualBudgetConnectionRecord>;
  updateActualBudgetConnectionSyncState(
    connectionId: number,
    input: UpdateActualBudgetConnectionSyncStateInput,
  ): Promise<ActualBudgetConnectionRecord | null>;
  deleteActualBudgetConnection(
    connectionId: number,
  ): Promise<{ deleted: boolean; promotedLockedCategoriesCount: number }>;

  listSpendCategories(opts?: ListSpendCategoriesOptions): Promise<SpendCategoryRecord[]>;
  getSpendCategory(categoryId: number): Promise<SpendCategoryRecord | null>;
  createSpendCategory(input: CreateSpendCategoryInput): Promise<SpendCategoryRecord>;
  syncActualBudgetSnapshot(
    connectionId: number,
    snapshot: SyncActualBudgetSnapshotInput,
  ): Promise<SyncActualBudgetSnapshotResult>;

  listActualBudgetPayees(connectionId?: number | null): Promise<ActualBudgetPayeeRecord[]>;

  listSpendCategorizationRules(
    opts?: ListSpendCategorizationRulesOptions,
  ): Promise<SpendCategorizationRuleRecord[]>;
  createSpendCategorizationRule(
    input: CreateSpendCategorizationRuleInput,
  ): Promise<SpendCategorizationRuleRecord>;
  updateSpendCategorizationRule(
    ruleId: number,
    input: UpdateSpendCategorizationRuleInput,
  ): Promise<SpendCategorizationRuleRecord | null>;
  deleteSpendCategorizationRule(ruleId: number): Promise<boolean>;

  updateWealthTransactionCategory(
    txId: number,
    input: UpdateWealthTransactionCategoryInput,
  ): Promise<WealthTransactionRecord | null>;
  batchUpdateWealthTransactionCategories(
    updates: BatchUpdateWealthTransactionCategoryInput[],
  ): Promise<number>;
}
