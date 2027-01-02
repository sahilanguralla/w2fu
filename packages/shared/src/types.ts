// shared/types.ts — Locked API & Domain Contract between Express backend and React 19 frontend

export type OwnerRole = 'user' | 'spouse' | 'joint';
export type GrantOwnerRole = 'user' | 'spouse';
export type TaxWrapper =
  | 'taxable'
  | 'hsa'
  | 'tax_deferred_401k_ira'
  | 'roth'
  | '529'
  | 'credit_card'
  | 'real_estate'
  | 'loan_mortgage'
  | 'other_asset'
  | 'other_liability';
export type AccountKind = 'asset' | 'liability';
export type AccountSubtype =
  | 'checking'
  | 'savings'
  | 'money_market'
  | 'brokerage'
  | 'equity_plan'
  | 'rsu_vesting'
  | 'retirement'
  | 'hsa'
  | '529'
  | 'credit_card'
  | 'mortgage'
  | 'loan'
  | 'real_estate'
  | 'general';
export type RsuBalanceMode = 'full_balance' | 'available_only' | 'exclude_unvested';
export type AccountSourceKind = 'document' | 'simplefin' | 'snaptrade' | 'manual';
export type PrimaryDataSource = 'snaptrade' | 'simplefin' | 'manual' | 'document';
export type SourcePriority = 'snaptrade_first' | 'simplefin_first' | 'manual_only';
export type FilingStatus = 'mfj' | 'single' | 'mfs' | 'hoh';
export type DocumentSource = 'nextcloud' | 'ui_upload';
export type DocumentStatus =
  'active' | 'archived_missing_in_nextcloud' | 'archived_duplicate' | 'archived_user';
export type DocumentOwnerFilter = 'all' | 'user' | 'spouse' | 'joint' | 'unassigned';
export type PeriodCadence = 'semi_monthly' | 'biweekly' | 'monthly' | 'quarterly' | 'none';
export type PeriodSlotStatus = 'present' | 'missing' | 'ignored';
export type UiTheme = 'light' | 'dark' | 'classic';
export type ExtractionStatus =
  'pending' | 'extracted' | 'scanned_no_text' | 'encrypted_pdf' | 'error';
export type ParseStatus =
  'pending' | 'parsed' | 'needs_confirmation' | 'unmatched' | 'unreadable_scan' | 'error';
export type AmountScope = 'period' | 'ytd' | 'annual' | 'informational';
export type ConfidenceStatus = 'confirmed' | 'needs_confirmation' | 'overridden' | 'excluded';
export type ReconciliationStatus =
  | 'active'
  | 'superseded_by_w2'
  | 'superseded_by_1099'
  | 'superseded_by_newer_ytd'
  | 'matched_rsu_dedup'
  | 'excluded_wrapper'
  | 'excluded_user';
export type VestStatus = 'vested' | 'projected';
export type WarningSeverity = 'info' | 'warning' | 'error';
export type QuarterStatus = 'covered' | 'backfilled' | 'upcoming' | 'past_due_shortfall';
export type StateEngineKind = 'built_in' | 'flat' | 'custom' | 'no_income_tax';
export type StateRole = 'resident' | 'non_resident';
export type EarnerScope = 'both' | 'user' | 'spouse';

export interface ApiErrorResponse {
  error: string;
}

// --- Auth ---
export interface AuthSessionResponse {
  username: string;
  csrf_token: string;
}

// --- Sync & Nextcloud ---
export interface SyncRunStats {
  discovered?: number;
  added?: number;
  updated?: number;
  unchanged?: number;
  deduplicated?: number;
  archived?: number;
  errors?: number;
}

export interface SyncRunRecord {
  id: number;
  trigger: string;
  status: 'running' | 'success' | 'error';
  stats_json: SyncRunStats;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface NextcloudConnectionStatus {
  reachable: boolean;
  status: string;
  http_status: number | null;
  tax_path: string;
  error?: string;
}

export interface NextcloudConfigResponse {
  nextcloud_url: string;
  nextcloud_tax_path: string;
  sync_interval_seconds: number;
  llm_fallback_enabled: boolean;
  llm_fallback_model: string;
  latest_sync_run: SyncRunRecord | null;
  connection?: NextcloudConnectionStatus;
}

export interface SyncRunResult {
  run_id: number;
  status: 'success' | 'error';
  error?: string;
  discovered: number;
  added: number;
  updated: number;
  unchanged: number;
  deduplicated: number;
  archived: number;
  errors: number;
}

// --- Warnings & Arithmetic Checks ---
export interface DomainWarning {
  code: string;
  severity: WarningSeverity;
  title?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ArithmeticCheck {
  check: string;
  expected_cents?: number;
  actual_cents?: number;
  diff_cents?: number;
  passed: boolean;
  [key: string]: unknown;
}

// --- Documents & Pages ---
export type PdfTableCell = string | null;
export type PdfTable = PdfTableCell[][];

export interface DocumentPageRecord {
  id?: number;
  document_id?: string;
  page_number: number;
  raw_text: string;
  tables_json: PdfTable[];
  created_at?: string;
}

export interface DocumentRecord {
  id: string;
  sha256: string;
  nextcloud_path: string | null;
  nextcloud_etag: string | null;
  original_filename: string;
  cache_filename: string;
  size_bytes: number;
  tax_year: number | null;
  folder_path: string;
  source: DocumentSource;
  status: DocumentStatus;
  extraction_status: ExtractionStatus;
  page_count: number;
  text_char_count: number;
  extraction_error: string | null;
  account_id: number | null;
  last_synced_at: string | null;
  doc_owner: OwnerRole | null;
  doc_category: string | null;
  institution: string | null;
  parser_name: string | null;
  parser_version: string | null;
  parse_status: ParseStatus;
  parse_metadata_json: Record<string, unknown>;
  parsed_at: string | null;
  duplicate_of_document_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface DocumentUploadResponse extends DocumentRecord {
  duplicate: boolean;
  semantic_duplicate_of?: string | null;
}

export type DuplicateMatchType = 'exact_sha256' | 'semantic_record' | 'normalized_text';
export type DuplicateResolveAction = 'archive' | 'remove';

export interface DuplicateDocumentSummary {
  id: string;
  original_filename: string;
  sha256: string;
  size_bytes: number;
  source: DocumentSource;
  status: DocumentStatus;
  nextcloud_path: string | null;
  tax_year: number | null;
  doc_category: string | null;
  doc_owner: OwnerRole | null;
  institution: string | null;
  parse_status: ParseStatus;
  statement_dates: string[];
  pay_period_ends: string[];
  line_items_count: number;
  overridden_items_count: number;
  created_at: string;
}

export interface DuplicateGroup {
  group_id: string;
  match_type: DuplicateMatchType;
  match_reason: string;
  tax_year: number | null;
  doc_category: string | null;
  canonical: DuplicateDocumentSummary;
  duplicates: DuplicateDocumentSummary[];
}

export interface DocumentDuplicatesResponse {
  groups: DuplicateGroup[];
  total_groups: number;
  total_duplicate_documents: number;
}

export interface ResolveDuplicatesRequest {
  canonical_document_id: string;
  duplicate_document_ids: string[];
  action: DuplicateResolveAction;
  reason?: string;
}

export interface ResolveDuplicatesResponse {
  action: DuplicateResolveAction;
  canonical_document_id: string;
  processed_document_ids: string[];
  preserved_overrides_count: number;
  reconciled_years: number[];
}

export interface DocumentDetailResponse {
  document: DocumentRecord;
  pages: DocumentPageRecord[];
  masked: boolean;
}

export interface IgnoredMissingPeriodRecord {
  id: number;
  series_key: string;
  tax_year: number;
  period_key: string;
  reason: string | null;
  created_by: number | null;
  created_at: string;
}

export interface SeriesPeriodSlot {
  period_key: string;
  label: string;
  status: PeriodSlotStatus;
  document_ids: string[];
  ignore_reason: string | null;
}

export interface SeriesTotals {
  gross_income_cents: number;
  federal_withheld_cents: number;
  state_withheld_cents: number;
  payroll_tax_withheld_cents: number;
  investment_income_cents: number;
  latest_balance_cents: number | null;
  period_activity_cents: number | null;
  period_activity_label: string | null;
  superseded_by: 'w2' | '1099' | null;
  is_non_taxable_wrapper: boolean;
  active_line_items_count: number;
  superseded_line_items_count: number;
}

export interface SeriesYearCoverage {
  tax_year: number;
  cadence: PeriodCadence;
  superseded_by_w2: boolean;
  superseded_by_1099: boolean;
  present_count: number;
  missing_count: number;
  ignored_count: number;
  slots: SeriesPeriodSlot[];
  totals: SeriesTotals;
}

export interface DocumentGroupMember {
  document: DocumentRecord;
  period_label: string | null;
  period_sort_key: string | null;
  period_keys: string[];
  line_items_count: number;
  needs_confirmation_count: number;
}

export interface DocumentSeriesGroup {
  series_key: string;
  doc_category: string;
  category_label: string;
  doc_owner: OwnerRole | null;
  institution: string | null;
  tax_years: number[];
  has_unassigned_year: boolean;
  cadence: PeriodCadence;
  active_count: number;
  archived_count: number;
  needs_confirmation_count: number;
  error_count: number;
  missing_count: number;
  ignored_missing_count: number;
  earliest_period: string | null;
  latest_period: string | null;
  totals: SeriesTotals;
  year_coverages: SeriesYearCoverage[];
  documents: DocumentGroupMember[];
}

export interface DocumentGroupsResponse {
  groups: DocumentSeriesGroup[];
  available_years: number[];
  has_unassigned_year: boolean;
  available_owners: ('user' | 'spouse' | 'joint' | 'unassigned')[];
  total_documents: number;
  total_missing_periods: number;
}

export interface DocumentArchiveResponse {
  document: DocumentRecord;
  reconciled_years: number[];
}

export interface DocumentRestoreResponse {
  document: DocumentRecord;
  reconciled_years: number[];
}

export interface DocumentDeleteResponse {
  deleted_document_id: string;
  nextcloud_deleted: boolean;
  nextcloud_already_missing: boolean;
  reconciled_years: number[];
}

export interface IgnoreMissingPeriodRequest {
  series_key: string;
  tax_year: number;
  period_key: string;
  reason?: string;
}

export interface UnignoreMissingPeriodRequest {
  series_key: string;
  tax_year: number;
  period_key: string;
}

// --- Parsing & Line Items ---
export interface ParseResultSummary {
  parser_name: string;
  parser_version: string;
  doc_category: string;
  doc_owner: OwnerRole | null;
  tax_year: number | null;
  institution: string;
  account_id: number | null;
  confidence: number;
  parse_status: ParseStatus;
  suggested_folder_category: string;
  suggested_filename: string | null;
}

export interface ParseDocumentResponse {
  document: DocumentRecord;
  parse_result_summary: ParseResultSummary;
  line_items_count: number;
  warnings: DomainWarning[];
}

export interface ParseAllResponse {
  total: number;
  parsed: number;
  skipped: number;
  errors: { document_id: string; error: string }[];
  reconciled_years: number[];
  results: ParseDocumentResponse[];
}

export interface LineItemRecord {
  id: number;
  document_id: string;
  account_id: number | null;
  tax_year: number;
  page_number: number | null;
  category: string;
  label: string;
  raw_line: string | null;
  amount_cents: number;
  owner: OwnerRole;
  jurisdiction: string;
  state_code: string | null;
  taxable_fed: boolean;
  taxable_ca: boolean;
  taxable_ny: boolean;
  taxable_fica: boolean;
  amount_scope: AmountScope;
  pay_period_start: string | null;
  pay_period_end: string | null;
  parser_tier: string;
  confidence_status: ConfidenceStatus;
  reconciliation_status: ReconciliationStatus;
  reconciliation_note: string | null;
  explanation: string | null;
  statement_date: string | null;
  source_metadata_json: Record<string, unknown>;
  original_amount_cents: number | null;
  original_category: string | null;
  created_at: string;
  updated_at: string;
}

export interface DocumentLineItemsResponse {
  document: DocumentRecord;
  line_items: LineItemRecord[];
  masked: boolean;
}

export interface LineItemOverrideRequest {
  amount_cents?: number | null;
  category?: string | null;
  taxable_fed?: boolean | null;
  taxable_ca?: boolean | null;
  taxable_ny?: boolean | null;
  taxable_fica?: boolean | null;
  exclude?: boolean | null;
  reason?: string;
}

export interface LineItemAuditRecord {
  id: number;
  line_item_id: number;
  user_id: number | null;
  username?: string | null;
  action: string;
  before_json: Record<string, unknown>;
  after_json: Record<string, unknown>;
  reason: string | null;
  created_at: string;
}

export interface LineItemProvenanceResponse {
  line_item: LineItemRecord;
  document: DocumentRecord | null;
  account: AccountRecord | null;
  audit_trail: LineItemAuditRecord[];
  masked: boolean;
}

// --- Accounts & Label Mappings ---
export interface AccountRecord {
  id: number;
  parent_account_id?: number | null;
  institution: string;
  account_label: string;
  account_last4: string;
  owner: OwnerRole;
  tax_wrapper: TaxWrapper;
  plan_number: string;
  is_active: boolean;
  assumptions_json: Record<string, unknown>;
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
  created_at: string;
  updated_at: string;
}

export interface AccountManagementSummary {
  primary_source: PrimaryDataSource;
  latest_balance_cents: number | null;
  latest_snapshot_date: string | null;
  linked_provider_count: number;
  linked_providers: ('simplefin' | 'snaptrade')[];
  linked_document_count: number;
  has_wealth_data: boolean;
}

export interface AccountsListResponse {
  accounts: AccountRecord[];
  summaries_by_id?: Record<number, AccountManagementSummary>;
  addon_card_suggestions?: AddonCardSuggestion[];
}

export interface AddonCardSuggestion {
  addon_account_id: number;
  primary_account_id: number;
  matched_tx_count: number;
  addon_tx_count: number;
  reason: 'transaction_overlap' | 'name_and_overlap';
}

export interface ArchiveAccountResponse {
  account: AccountRecord;
  ignored_provider_account_ids: number[];
  linked_document_count: number;
}

export interface RestoreAccountResponse {
  account: AccountRecord;
  relinked_provider_account_ids: number[];
}

export interface LabelMappingRecord {
  id: number;
  institution: string;
  raw_label: string;
  mapped_category: string;
  taxable_fed: boolean;
  taxable_ca: boolean;
  taxable_ny: boolean;
  taxable_fica: boolean;
  explanation: string | null;
  created_at: string;
  updated_at: string;
}

// --- Auto-Filing ---
export interface AutoFilingPreviewItem {
  document_id: string;
  original_filename: string | null;
  current_path: string;
  target_path: string;
  target_relative_path: string;
  tax_year: number | null;
  doc_owner: OwnerRole | null;
  doc_category: string | null;
  action: 'move' | 'needs_review' | 'noop';
  reason: string;
}

export interface AutoFilingApplyResponse {
  moved_count: number;
  needs_review_count: number;
  skipped_count: number;
  error_count: number;
  moved: {
    document_id: string;
    action: 'move' | 'needs_review';
    from_path: string;
    to_path: string;
    move_log_id: number;
    document: DocumentRecord | null;
  }[];
  errors: {
    document_id: string;
    from_path: string;
    target_relative_path: string;
    error: string;
  }[];
}

export interface MoveLogRecord {
  id: number;
  document_id: string;
  original_filename?: string | null;
  from_path: string;
  to_path: string;
  reason: string;
  status: 'moved' | 'undone';
  undone_at: string | null;
  initiated_by: string;
  created_at: string;
}

export interface AutoFilingUndoResponse {
  move_log: MoveLogRecord | null;
  document: DocumentRecord | null;
  restored_path: string;
  initiated_by: string;
}

// --- Household Settings & Multi-State ---
export interface StateCatalogEntry {
  code: string;
  name: string;
  has_income_tax: boolean;
  engine: StateEngineKind;
  default_flat_rate: number;
  default_std_deduction_single: number;
  default_std_deduction_mfj: number;
  supports_sdi?: boolean;
}

export interface CustomStateBracket {
  up_to: number | null;
  rate: number;
}

export interface CustomStateConfig {
  rate_mode: 'default' | 'flat' | 'brackets';
  standard_deduction?: number;
  flat_rate?: number;
  brackets?: CustomStateBracket[];
  sdi_rate?: number;
  sdi_wage_cap?: number;
}

export interface OwnerProfile {
  display_name: string;
  keywords: string[];
}

export interface HouseholdStateSettings {
  mode: 'auto' | 'custom';
  resident_state: string | null;
  non_resident_states: string[];
  custom_state_configs: Record<string, CustomStateConfig>;
}

export interface HouseholdSettings {
  owners: Record<OwnerRole, OwnerProfile>;
  filing_status: FilingStatus;
  state_settings: HouseholdStateSettings;
  nextcloud_tax_root: string;
}

export interface StateResolution {
  mode: 'auto' | 'custom';
  resident_state: string | null;
  effective_resident_state: string | null;
  non_resident_states: string[];
  detected_states: string[];
  active_states: string[];
  roles: Record<string, StateRole>;
}

export interface HouseholdSettingsResponse extends StateResolution {
  settings: HouseholdSettings;
  state_catalog: StateCatalogEntry[];
}

// --- Tax Config, Prior Year, Estimated Payments ---
export type TaxBracketPair = [number | null, string];

export interface TaxConfig {
  tax_year: number;
  filing_status: string;
  fed_std_deduction_cents: number;
  fed_ordinary_brackets: TaxBracketPair[];
  fed_ltcg_brackets: TaxBracketPair[];
  fed_niit_threshold_cents: number;
  fed_niit_rate: string;
  fed_addl_medicare_threshold_cents: number;
  fed_addl_medicare_rate: string;
  oasdi_wage_base_cents: number;
  oasdi_rate: string;
  medicare_rate: string;
  fed_quarterly_weights: [string, string, string, string];
  ca_std_deduction_cents: number;
  ca_brackets: TaxBracketPair[];
  ca_mental_health_threshold_cents: number;
  ca_mental_health_rate: string;
  ca_personal_exemption_credit_cents: number;
  ca_exemption_phaseout_agi_cents: number;
  ca_exemption_reduction_per_step_cents: number;
  ca_exemption_step_cents: number;
  ca_high_income_safe_harbor_agi_cents: number;
  ca_sdi_rate: string;
  ca_quarterly_weights: [string, string, string, string];
  ny_std_deduction_cents: number;
  ny_brackets: TaxBracketPair[];
  ny_recapture_agi_threshold_cents: number;
  ny_quarterly_weights: [string, string, string, string];
  derived_from_year: number | null;
  derived_note?: string;
  uncertain_fields: string[];
  fed_cap_loss_limit_cents?: number;
  ca_cap_loss_limit_cents?: number;
  prior_year_high_income_agi_cents?: number;
  safe_harbor_high_income_pct?: string;
  fed_underpayment_penalty_rate?: string;
  ca_underpayment_penalty_rate?: string;
  ny_underpayment_penalty_rate?: string;
  default_state_underpayment_penalty_rate?: string;
}

export interface TaxConfigResponse {
  tax_year: number;
  config: TaxConfig;
  is_default: boolean;
}

export interface PriorYearReturnRecord {
  tax_year: number;
  filing_status: string;
  fed_agi_cents: number;
  fed_total_tax_cents: number;
  ca_agi_cents: number;
  ca_total_tax_cents: number;
  ny_agi_cents: number;
  ny_total_tax_cents: number;
  fed_cap_loss_carryforward_cents: number;
  ca_cap_loss_carryforward_cents: number;
  state_returns_json: Record<string, { agi_cents?: number; total_tax_cents?: number }>;
  source_document_id: string | null;
  confirmed: boolean;
  notes: string | null;
  updated_at?: string;
}

export interface EstimatedPaymentRecord {
  id: number;
  tax_year: number;
  jurisdiction: string;
  payment_date: string;
  amount_cents: number;
  quarter: number | null;
  notes: string | null;
  created_at: string;
}

// --- RSU Grants & Vests ---
export interface RsuVestRecord {
  id: number;
  grant_id: number;
  vest_date: string;
  shares: string;
  status: VestStatus;
  actual_fmv_cents: number | null;
  actual_gross_cents: number | null;
  tax_shares_sold: string | null;
  net_shares: string | null;
  sale_price_cents: number | null;
  total_taxes_cents: number | null;
  reconciled_document_id: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface RsuGrantRecord {
  id: number;
  grant_label: string;
  ticker: string;
  owner: GrantOwnerRole;
  employer: string;
  assumed_share_price_cents: number | null;
  ny_allocation_pct: string;
  ca_allocation_pct: string;
  ny_workdays: number | null;
  total_workdays: number | null;
  grant_date: string | null;
  state_allocations_json: Record<string, number | string>;
  notes: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface EnrichedRsuGrant extends RsuGrantRecord {
  effective_ca_pct: string;
  effective_ny_pct: string;
  vests: RsuVestRecord[];
}

export interface RsuVestProjectionEvent {
  id: number | null | undefined;
  grant_id: number | null | undefined;
  grant_label: string;
  ticker: string;
  owner: string;
  vest_date: string;
  shares: string;
  status: VestStatus;
  price_cents: number;
  gross_cents: number;
  ca_allocation_pct: string;
  ny_allocation_pct: string;
  ca_sourced_cents: number;
  ny_sourced_cents: number;
  actual_total_taxes_cents: number | null;
  projected_fed_wh_cents: number;
  projected_ca_wh_cents: number;
  projected_ny_wh_cents: number;
  total_taxes_cents: number;
}

export interface RsuYearProjection {
  tax_year: number;
  total_gross_cents: number;
  vested_gross_cents: number;
  projected_gross_cents: number;
  user_gross_cents: number;
  spouse_gross_cents: number;
  ny_sourced_cents: number;
  ca_sourced_cents: number;
  actual_total_taxes_cents: number;
  projected_fed_wh_cents: number;
  projected_ca_wh_cents: number;
  projected_ny_wh_cents: number;
  total_projected_wh_cents: number;
  vest_events: RsuVestProjectionEvent[];
}

// --- Live RSU Stock Pricing ---
export interface StockQuoteRecord {
  ticker: string;
  price_cents: number;
  previous_close_cents: number | null;
  currency: string;
  market_time: string | null;
  fetched_at: string;
  source: string;
  as_of_date?: string | null;
}

export interface RsuPricesResponse {
  stock_price_enabled: boolean;
  quotes: Record<string, StockQuoteRecord>;
}

export interface RefreshRsuPricesResponse {
  stock_price_enabled: boolean;
  quotes: Record<string, StockQuoteRecord>;
  updated_grant_ids: number[];
  errors: { ticker: string; error: string }[];
}

export interface SingleRsuQuoteResponse {
  stock_price_enabled: boolean;
  quote: StockQuoteRecord;
}

// --- Annual Tax Engine, Quarterly Plan, Waterfall & Withholding ---
export interface FederalTaxResult {
  wages_cents: number;
  taxable_interest_cents: number;
  us_treasury_interest_cents: number;
  tax_exempt_interest_cents: number;
  ordinary_dividends_cents: number;
  qualified_dividends_cents: number;
  non_qualified_dividends_cents: number;
  short_term_cap_gain_cents: number;
  long_term_cap_gain_cents: number;
  cap_loss_carryforward_used_cents: number;
  net_cap_gain_in_agi_cents: number;
  remaining_cap_loss_carryforward_cents: number;
  agi_cents: number;
  std_deduction_cents: number;
  taxable_income_cents: number;
  ordinary_taxable_income_cents: number;
  preferential_income_cents: number;
  ordinary_tax_cents: number;
  ltcg_tax_cents: number;
  regular_tax_before_credits_cents: number;
  foreign_tax_credit_applied_cents: number;
  income_tax_after_credits_cents: number;
  addl_medicare_wages_cents: number;
  addl_medicare_tax_cents: number;
  nii_cents: number;
  niit_base_cents: number;
  niit_tax_cents: number;
  total_tax_cents: number;
  withheld_cents: number;
  excess_oasdi_credit_cents: number;
  balance_due_cents: number;
}

export interface CaliforniaTaxResult {
  state_code: 'CA';
  state_name: 'California';
  role: StateRole;
  engine_type: 'built_in';
  has_income_tax: true;
  needs_configuration: false;
  agi_cents: number;
  cap_gain_in_agi_cents: number;
  cap_loss_diff_cents: number;
  remaining_cap_loss_carryforward_cents: number;
  hsa_addback_cents: number;
  ca_commuter_addback_cents: number;
  std_deduction_cents: number;
  taxable_income_cents: number;
  schedule_y_tax_cents: number;
  personal_exemption_base_cents: number;
  personal_exemption_credit_cents: number;
  regular_tax_after_exemption_cents: number;
  mental_health_tax_cents: number;
  tax_before_ostc_cents: number;
  double_taxed_income_cents: number;
  ostc_ny_tax_on_double_taxed_cents: number;
  ostc_ca_proportional_tax_cents: number;
  ostc_cents: number;
  total_tax_cents: number;
  casdi_tax_cents: number;
  casdi_withheld_cents: number;
  withheld_cents: number;
  balance_due_cents: number;
  notes: string;
}

export interface NewYorkTaxResult {
  state_code: 'NY';
  state_name: 'New York';
  role: StateRole;
  engine_type: 'built_in';
  has_income_tax: true;
  needs_configuration: false;
  agi_cents: number;
  ny_sourced_wages_cents: number;
  std_deduction_cents: number;
  taxable_income_cents: number;
  base_taxable_income_cents: number;
  progressive_tax_cents: number;
  recapture_tax_cents: number;
  base_total_tax_cents: number;
  ny_income_pct: string;
  total_tax_cents: number;
  withheld_cents: number;
  balance_due_cents: number;
  notes: string;
}

export interface GenericStateTaxResult {
  state_code: string;
  state_name: string;
  role: StateRole;
  engine_type: string;
  has_income_tax: boolean;
  needs_configuration: boolean;
  agi_cents: number;
  std_deduction_cents: number;
  taxable_income_cents: number;
  income_tax_cents: number;
  sdi_tax_cents: number;
  total_tax_cents: number;
  withheld_cents: number;
  balance_due_cents: number;
  effective_rate: number;
  marginal_rate: number;
  notes: string;
}

export type AnyStateTaxResult = CaliforniaTaxResult | NewYorkTaxResult | GenericStateTaxResult;

export interface PayrollTaxResult {
  oasdi_wage_base_cents: number;
  user_oasdi_wages_cents: number;
  spouse_oasdi_wages_cents: number;
  user_oasdi_tax_cents: number;
  spouse_oasdi_tax_cents: number;
  total_oasdi_tax_cents: number;
  oasdi_withheld_cents: number;
  excess_oasdi_withheld_cents: number;
  user_medicare_wages_cents: number;
  spouse_medicare_wages_cents: number;
  combined_medicare_wages_cents: number;
  base_medicare_tax_cents: number;
  addl_medicare_tax_cents: number;
  total_medicare_tax_cents: number;
  medicare_withheld_cents: number;
  medicare_withholding_diff_cents: number;
  user_casdi_wages_cents: number;
  spouse_casdi_wages_cents: number;
  user_casdi_tax_cents: number;
  spouse_casdi_tax_cents: number;
  total_casdi_tax_cents: number;
  casdi_withheld_cents: number;
  casdi_withholding_diff_cents: number;
}

export interface AnnualTaxesResult {
  tax_year: number;
  filing_status: string;
  active_states: string[];
  resident_state: string | null;
  federal: FederalTaxResult;
  payroll: PayrollTaxResult;
  states: Record<string, AnyStateTaxResult>;
  combined: {
    total_income_tax_cents: number;
    total_withheld_cents: number;
    total_balance_due_cents: number;
  };
  california?: CaliforniaTaxResult;
  new_york?: NewYorkTaxResult;
}

export interface QuarterBackfillAllocation {
  quarter: number;
  amount_cents: number;
}

export interface QuarterlyInstallmentRow {
  quarter: number;
  due_date: string;
  weight: string;
  is_past_due: boolean;
  is_remaining: boolean;
  period_required_cents: number;
  required_cumulative_cents: number;
  withholding_period_cents: number;
  withholding_cumulative_cents: number;
  direct_payments_period_cents: number;
  direct_payments_cumulative_cents: number;
  credited_cumulative_cents: number;
  cumulative_shortfall_cents: number;
  raw_cumulative_shortfall_cents?: number;
  backfilled_cents?: number;
  backfilled_by?: QuarterBackfillAllocation[];
  backfill_applied_to_prior_cents?: number;
  cumulative_overpayment_cents: number;
  cumulative_catchup_cents: number;
  even_remaining_split_cents: number;
  penalty_saved_cents?: number;
  penalty_accrued_cents?: number;
  penalty_if_unpaid_cents?: number;
  penalty_days_saved?: number;
  status: QuarterStatus;
}

export interface JurisdictionPenaltyEstimate {
  annual_rate: string;
  filing_due_date: string;
  de_minimis_threshold_cents: number;
  is_exempt: boolean;
  exempt_reason: string | null;
  safe_harbor_met?: boolean;
  remaining_shortfall_cents?: number;
  penalty_saved_by_paying_dues_cents: number;
  penalty_accrued_to_date_cents: number;
  penalty_if_unpaid_until_filing_cents: number;
  already_avoided_by_payments_cents: number;
}

export interface QuarterlyPenaltySummary {
  basis: 'safe_harbor' | 'schedule_ai';
  filing_due_date: string;
  total_remaining_shortfall_cents?: number;
  jurisdictions_at_risk?: string[];
  total_penalty_saved_cents: number;
  total_penalty_accrued_cents: number;
  total_penalty_if_unpaid_cents: number;
  total_already_avoided_cents: number;
}

export interface QuarterlyModePlan {
  annual_target_cents: number;
  rule_used: string;
  annual_remaining_shortfall_cents: number;
  next_unpaid_quarter: number | null;
  cumulative_catchup_cents: number;
  remaining_quarters: number[];
  even_remaining_split_cents: number;
  quarters: QuarterlyInstallmentRow[];
}

export interface ScheduleAIQuarterRow {
  quarter: number;
  period_start: string;
  period_end: string;
  annualization_factor: string;
  annualized_agi_cents: number;
  annualized_total_tax_cents: number;
  cumulative_pct: string;
  annualized_cumulative_cents: number;
  effective_cumulative_cents: number;
  credited_cumulative_cents: number;
  cumulative_shortfall_cents: number;
  raw_cumulative_shortfall_cents?: number;
  backfilled_cents?: number;
  backfilled_by?: QuarterBackfillAllocation[];
  backfill_applied_to_prior_cents?: number;
  penalty_saved_cents?: number;
  penalty_accrued_cents?: number;
  penalty_if_unpaid_cents?: number;
  penalty_days_saved?: number;
}

export interface ScheduleAIResult {
  has_dated_events: boolean;
  quarters: ScheduleAIQuarterRow[];
}

export interface JurisdictionQuarterlyPlan {
  jurisdiction: string;
  state_code: string | null;
  state_name: string;
  current_total_tax_cents: number;
  prior_total_tax_cents: number | null;
  withheld_cents: number;
  direct_payments_total_cents: number;
  quarterly_weights: string[];
  safe_harbor: QuarterlyModePlan;
  projected_actual: QuarterlyModePlan;
  schedule_ai: ScheduleAIResult | null;
  penalty_estimate?: JurisdictionPenaltyEstimate;
}

export interface QuarterlyPlanResult {
  tax_year: number;
  as_of_date: string;
  prior_year_missing: boolean;
  ca_high_income_rule_applied: boolean;
  schedule_ai_enabled: boolean;
  active_states: string[];
  jurisdictions: Record<string, JurisdictionQuarterlyPlan>;
  states: Record<string, JurisdictionQuarterlyPlan>;
  penalty_summary?: QuarterlyPenaltySummary;
}

export type EarnerPaymentStatus = 'overpaid' | 'underpaid' | 'settled';

export interface EarnerJurisdictionMetrics {
  jurisdiction: string;
  label: string;
  withheld_ytd_cents: number;
  direct_payments_cents: number;
  taxes_paid_ytd_cents: number;
  projected_remaining_withholding_cents: number;
  projected_tax_payments_cents: number;
  projected_tax_liability_cents: number;
  projected_balance_due_cents: number;
  payment_status?: EarnerPaymentStatus;
  income_share_pct?: string;
}

export interface EarnerJurisdictionStanding {
  jurisdiction: string;
  label: string;
  status: EarnerPaymentStatus;
  projected_balance_due_cents: number;
  overpaid_cents: number;
  underpaid_cents: number;
  income_share_pct?: string;
}

export interface EarnerPaymentStanding {
  scope: 'user' | 'spouse';
  display_name: string;
  is_active: boolean;
  income_share_pct: string;
  status: EarnerPaymentStatus;
  projected_tax_payments_cents: number;
  projected_tax_liability_cents: number;
  projected_balance_due_cents: number;
  overpaid_cents: number;
  underpaid_cents: number;
  federal: EarnerJurisdictionStanding;
  states: Record<string, EarnerJurisdictionStanding>;
}

export interface EarnerOverpaymentSummary {
  earners: EarnerPaymentStanding[];
  overpaid_earners: ('user' | 'spouse')[];
  underpaid_earners: ('user' | 'spouse')[];
  settled_earners: ('user' | 'spouse')[];
  cross_earner_offset_cents: number;
  household_status: EarnerPaymentStatus;
  household_net_balance_due_cents: number;
  joint_direct_payments_cents: number;
}

export interface EarnerViewSummary {
  scope: EarnerScope;
  display_name: string;
  wages_ytd_cents: number;
  rsu_vested_cents: number;
  investment_income_ytd_cents: number;
  earned_ytd_cents: number;
  projected_remaining_wages_cents: number;
  projected_remaining_rsu_cents: number;
  projected_income_cents: number;
  remaining_paychecks: number;
  has_w2: boolean;
  income_share_pct: string;
  total: EarnerJurisdictionMetrics;
  federal: EarnerJurisdictionMetrics;
  states: Record<string, EarnerJurisdictionMetrics>;
}

export interface EarnerBreakdownSummary {
  as_of_date: string;
  active_states: string[];
  joint_investment_income_cents: number;
  joint_direct_payments_cents: number;
  both: EarnerViewSummary;
  user: EarnerViewSummary;
  spouse: EarnerViewSummary;
  overpayment_summary?: EarnerOverpaymentSummary;
}

export interface TaxSummaryResponse {
  tax_year: number;
  annual: AnnualTaxesResult;
  projected_annual?: AnnualTaxesResult;
  quarterly: QuarterlyPlanResult;
  projected_quarterly?: QuarterlyPlanResult;
  rsu_projection: RsuYearProjection;
  earner_breakdown?: EarnerBreakdownSummary;
  current_earner_breakdown?: EarnerBreakdownSummary;
  reconciliation_warnings: DomainWarning[];
  metrics: Record<string, unknown>;
  state_summary: StateResolution;
  household_settings: HouseholdSettings;
  inputs_summary: Record<string, number>;
  prior_year_return: PriorYearReturnRecord | null;
  estimated_payments: EstimatedPaymentRecord[];
  tax_config: TaxConfig;
}

export interface WaterfallLineItem {
  id: number;
  document_id: string;
  document_filename: string;
  page_number: number | null;
  category: string | null;
  label: string | null;
  amount_cents: number;
  owner: OwnerRole | null;
  amount_scope: AmountScope | null;
  taxable_fed: boolean;
  taxable_ca: boolean;
  taxable_ny: boolean;
  taxable_fica: boolean;
  parser_tier: string | null;
  confidence_status: ConfidenceStatus | null;
  reconciliation_status: ReconciliationStatus | null;
  reconciliation_note: string | null;
  explanation: string | null;
}

export interface WaterfallStage {
  stage_key: string;
  title: string;
  active_total_cents: number;
  items: WaterfallLineItem[];
}

export interface TaxWaterfallResponse {
  tax_year: number;
  stages: WaterfallStage[];
  reconciliation_warnings: DomainWarning[];
}

export interface EarnerBaseline {
  found: boolean;
  institution: string;
  pay_periods_per_year: number;
  latest_pay_period_end: string | null;
  latest_statement_date: string | null;
  pay_period_label?: string | null;
  agency_unit?: string | null;
  document_id: string | null;
  regular_salary_cents: number;
  annual_salary_cents: number;
  withholding_fed_cents: number;
  withholding_fed_extra_cents: number;
  withholding_ca_cents: number;
  pretax_401k_cents: number;
  pretax_sec125_cents: number;
  pretax_hsa_cents: number;
  pretax_commuter_cents: number;
  withholding_casdi_cents?: number;
  casdi_covered?: boolean;
  observed_bonus_cents?: number;
  observed_bonus_fed_withholding_cents?: number;
  observed_bonus_ca_withholding_cents?: number;
  withholding_elections: Record<string, unknown> | null;
}

export interface WithholdingRecommendation {
  target_cents: number;
  rule_used: string;
  baseline_withheld_cents: number;
  configured_extra_withheld_cents: number;
  projected_withheld_cents: number;
  gap_cents: number;
  remaining_gap_cents: number;
  overwithheld_cents: number;
  user_annual_extra_cents: number;
  spouse_annual_extra_cents: number;
  user_additional_annual_cents: number;
  spouse_additional_annual_cents: number;
  user_additional_per_check_cents: number;
  spouse_additional_per_check_cents: number;
  user_w4_step4c_per_check_cents?: number;
  spouse_w4_step4c_per_check_cents?: number;
  user_de4_extra_per_check_cents?: number;
  spouse_de4_extra_per_check_cents?: number;
  recommendation?: string;
}

export interface WithholdingPlanResponse {
  target_year: number;
  active_states: string[];
  prior_year_missing: boolean;
  ca_high_income_rule_applied: boolean;
  split_user_share_pct: string;
  paychecks_per_year: { user: number; spouse: number };
  projected_income: Record<string, number>;
  projected_withholding: {
    rsu_rates: { fed: string; ca: string; ny: string };
    federal: Record<string, number>;
    california?: Record<string, number>;
    new_york?: Record<string, number>;
    [stateCode: string]: Record<string, number | string> | undefined;
  };
  annual_taxes: AnnualTaxesResult;
  targets: {
    safe_harbor: Record<string, WithholdingRecommendation>;
    zero_april_balance: Record<string, WithholdingRecommendation>;
  };
  baselines: { user: EarnerBaseline; spouse: EarnerBaseline };
  rsu_projection: RsuYearProjection;
  state_summary: StateResolution;
  household_settings: HouseholdSettings;
}

// --- Total Wealth Monitoring ---
export type WealthProvider = 'simplefin' | 'snaptrade';
export type WealthDataSource = 'simplefin' | 'snaptrade' | 'manual';
export type WealthPeriod = '1D' | '1W' | '1M' | '1Y';
export type WealthOwnerScope = 'overall' | 'user' | 'spouse' | 'joint';
export type WealthBucketScope = 'total' | 'accessible' | 'retirement';
export type WealthExpenseMode = 'off' | 'history' | 'custom';
export type WealthExpenseConfidence = 'high' | 'medium' | 'low' | 'none';
export type HistoryCoverage = 'full' | 'partial' | 'none';
export type CostBasisMode = 'auto' | 'per_share' | 'total' | 'manual' | 'unavailable';
export type WealthTxType =
  'income' | 'expense' | 'dividend' | 'interest' | 'trade' | 'tax' | 'transfer' | 'other';
export type ProviderAccountSyncStatus = 'linked' | 'ignored' | 'pending_review';
export type WealthConnectionStatus = 'active' | 'error' | 'disabled';
export type WealthSyncTrigger = 'scheduled' | 'manual';
export type WealthSyncStatus = 'running' | 'success' | 'partial' | 'error';

export interface WealthConnectionRecord {
  id: number;
  provider: WealthProvider;
  label: string;
  default_owner: OwnerRole;
  status: WealthConnectionStatus;
  external_user_id: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  requests_today_count: number;
  requests_today_date: string | null;
  daily_request_limit?: number;
  created_at: string;
  updated_at: string;
}

export interface WealthProviderAccountRecord {
  id: number;
  connection_id: number;
  provider: WealthProvider;
  external_account_id: string;
  institution_name: string;
  account_name: string;
  account_number_last4: string;
  account_type_raw: string;
  currency: string;
  canonical_account_id: number | null;
  sync_status: ProviderAccountSyncStatus;
  raw_balance_cents: number | null;
  available_balance_cents: number | null;
  balance_as_of: string | null;
  last_synced_at: string | null;
  metadata_json: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface WealthBalanceSnapshotRecord {
  id: number;
  account_id: number;
  snapshot_date: string;
  balance_cents: number;
  available_balance_cents: number | null;
  source: WealthDataSource;
  captured_at: string;
}

export interface WealthHoldingRecord {
  id: number;
  account_id: number;
  source: WealthDataSource;
  external_holding_key: string;
  symbol: string;
  security_name: string;
  asset_type: string;
  currency: string;
  shares: string;
  market_price_cents: number | null;
  market_value_cents: number;
  raw_cost_basis_cents: number | null;
  cost_basis_total_cents: number | null;
  cost_basis_per_share_cents: number | null;
  cost_basis_mode: CostBasisMode;
  cost_basis_needs_review: boolean;
  as_of: string | null;
  updated_at: string;
}

export interface WealthHoldingSnapshotRecord {
  id: number;
  account_id: number;
  snapshot_date: string;
  holding_key: string;
  symbol: string;
  shares: string;
  market_value_cents: number;
  cost_basis_total_cents: number | null;
}

export interface WealthTransactionRecord {
  id: number;
  duplicate_of_tx_id?: number | null;
  addon_dedup_overridden?: boolean;
  duplicate_of_account_label?: string | null;
  account_id: number;
  provider: WealthDataSource;
  external_tx_id: string;
  posted_date: string;
  transacted_at: string | null;
  amount_cents: number;
  currency: string;
  payee: string;
  description: string;
  tx_type: WealthTxType;
  is_pending: boolean;
  is_transfer: boolean;
  user_edited: boolean;
  tag: string;
  raw_metadata_json: Record<string, unknown>;
  spend_category_id?: number | null;
  spend_category_source?: SpendCategorySource;
  spend_category_locked?: boolean;
  normalized_payee?: string;
  mcc_code?: string;
  created_at: string;
  updated_at: string;
}

export interface WealthSyncRunRecord {
  id: number;
  connection_id: number | null;
  provider: WealthProvider | 'all';
  trigger: WealthSyncTrigger;
  status: WealthSyncStatus;
  stats_json: Record<string, unknown>;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface StockPeriodReturnRecord {
  ticker: string;
  current_price_cents: number | null;
  currency: string;
  as_of_date: string | null;
  change_1d_cents: number | null;
  change_1d_pct: number | null;
  change_1w_cents: number | null;
  change_1w_pct: number | null;
  change_1m_cents: number | null;
  change_1m_pct: number | null;
  change_1y_cents: number | null;
  change_1y_pct: number | null;
  reference_prices?: Partial<Record<WealthPeriod, number | null>>;
  source: 'yahoo' | 'cache' | 'unavailable';
  fetched_at: string | null;
}

export interface StockHistoricalPoint {
  date: string;
  close_cents: number;
}

export interface StockHistoricalSeriesRecord {
  ticker: string;
  currency: string;
  points: StockHistoricalPoint[];
  fetched_at: string;
  source: string;
}

export interface WealthTrendPoint {
  date: string;
  net_worth_cents: number;
  assets_cents: number;
  liabilities_cents: number;
  rsu_after_tax_cents?: number;
  unpaid_tax_cents?: number;
}

export interface WealthIndividualBreakdown {
  owner: OwnerRole;
  display_name: string;
  net_worth_cents: number;
  assets_cents: number;
  liabilities_cents: number;
  delta_cents: number | null;
  delta_pct: number | null;
  coverage: HistoryCoverage;
  baseline_date: string | null;
  rsu_after_tax_cents: number;
  unpaid_tax_cents: number;
}

export interface WealthRsuOverlaySummary {
  included: boolean;
  after_tax_rsu_value_cents: number;
  gross_rsu_value_cents: number;
  estimated_rsu_tax_cents: number;
  unvested_shares_count: string;
}

export interface WealthTaxOverlaySummary {
  included: boolean;
  tax_year: number;
  unpaid_tax_cents: number;
  annual_accrued_tax_cents: number;
  ytd_withholding_cents: number;
  estimated_payments_cents: number;
}

export interface WealthLiquidCashSummary {
  liquid_cash_cents: number;
  checking_savings_mm_cents: number;
  brokerage_cash_sweep_cents: number;
  estimated_unpaid_tax_cents: number;
  net_cash_after_tax_cents: number;
  coverage_ratio: number | null;
}

export interface WealthWrapperAllocationItem {
  tax_wrapper: TaxWrapper;
  label: string;
  total_cents: number;
  share_pct: number;
  account_count: number;
}

export interface WealthAccountTreeItem {
  account: AccountRecord;
  balance_cents: number;
  available_balance_cents: number | null;
  raw_balance_cents?: number | null;
  rsu_balance_mode?: RsuBalanceMode;
  unvested_excluded_cents?: number | null;
  delta_cents: number | null;
  delta_pct: number | null;
  coverage: HistoryCoverage;
  baseline_date: string | null;
  last_snapshot_date: string | null;
  sources: WealthDataSource[];
  primary_source?: PrimaryDataSource;
  holdings_count: number;
}

export interface WealthBucketSummary {
  net_worth_cents: number;
  assets_cents: number;
  liabilities_cents: number;
  delta_cents: number | null;
  delta_pct: number | null;
  coverage: HistoryCoverage;
  baseline_date: string | null;
}

export interface WealthAccessibleBucketSummary extends WealthBucketSummary {
  cash_cents: number;
  taxable_investments_cents: number;
  short_term_debt_cents: number;
  deduct_cards: boolean;
}

export interface WealthRetirementBucketSummary extends WealthBucketSummary {
  retirement_hsa_529_cents: number;
  real_estate_other_cents: number;
  long_term_debt_cents: number;
}

export interface WealthBucketsBreakdown {
  total: WealthBucketSummary;
  accessible: WealthAccessibleBucketSummary;
  retirement_long_term: WealthRetirementBucketSummary;
}

export interface WealthNonUsdAccountSummary {
  account_id: number;
  account_label: string;
  currency: string;
  balance_cents: number;
}

export interface WealthSyncFreshness {
  last_synced_at: string | null;
  latest_run: WealthSyncRunRecord | null;
  has_errors: boolean;
  warnings: string[];
}

export interface WealthOverviewResponse {
  owner: WealthOwnerScope;
  include_half_joint: boolean;
  period: WealthPeriod;
  wealth_scope?: WealthBucketScope;
  deduct_cards_from_accessible?: boolean;
  include_rsu: boolean;
  include_tax: boolean;
  tax_year: number;
  account_id: number | null;
  as_of_date: string;
  net_worth_cents: number;
  assets_cents: number;
  liabilities_cents: number;
  delta_cents: number | null;
  delta_pct: number | null;
  coverage: HistoryCoverage;
  baseline_date: string | null;
  trend: WealthTrendPoint[];
  individuals: Record<OwnerRole, WealthIndividualBreakdown>;
  wealth_buckets?: WealthBucketsBreakdown;
  rsu_overlay: WealthRsuOverlaySummary;
  rsu_double_count_warning?: string | null;
  tax_overlay: WealthTaxOverlaySummary;
  liquid_cash_vs_tax: WealthLiquidCashSummary;
  wrapper_allocation: WealthWrapperAllocationItem[];
  accounts: WealthAccountTreeItem[];
  pending_review_count: number;
  non_usd_excluded_summary: WealthNonUsdAccountSummary[];
  sync_freshness: WealthSyncFreshness;
}

export interface WealthHoldingDetail extends WealthHoldingRecord {
  account_label: string;
  account_owner: OwnerRole;
  tax_wrapper: TaxWrapper;
  ownership_multiplier: number;
  effective_shares: string;
  effective_market_value_cents: number;
  effective_cost_basis_total_cents: number | null;
  unrealized_gain_cents: number | null;
  unrealized_gain_pct: number | null;
  period_delta_cents: number | null;
  period_delta_pct: number | null;
  price_source: 'yahoo' | 'snapshot' | 'manual' | 'unavailable';
}

export interface WealthHoldingsResponse {
  owner: WealthOwnerScope;
  include_half_joint: boolean;
  period: WealthPeriod;
  wealth_scope?: WealthBucketScope;
  account_id: number | null;
  total_market_value_cents: number;
  total_cost_basis_cents: number | null;
  total_unrealized_gain_cents: number | null;
  total_unrealized_gain_pct: number | null;
  period_delta_cents: number | null;
  period_delta_pct: number | null;
  needs_review_count: number;
  non_usd_excluded_count: number;
  holdings: WealthHoldingDetail[];
}

export interface WealthTransactionItem extends WealthTransactionRecord {
  account_label: string;
  account_owner: OwnerRole;
  tax_wrapper: TaxWrapper;
}

export interface WealthTransactionsResponse {
  owner: WealthOwnerScope;
  include_half_joint: boolean;
  period: WealthPeriod;
  account_id: number | null;
  inflows_cents: number;
  outflows_cents: number;
  net_cash_flow_cents: number;
  total_count: number;
  limit: number;
  offset: number;
  transactions: WealthTransactionItem[];
}

export interface WealthProviderAccountWithAccount extends WealthProviderAccountRecord {
  canonical_account?: AccountRecord | null;
}

export interface WealthConnectionsResponse {
  wealth_sync_enabled: boolean;
  encryption_key_configured: boolean;
  snaptrade_configured: boolean;
  simplefin_allowed_hosts: string[];
  simplefin_daily_limit: number;
  connections: WealthConnectionRecord[];
  provider_accounts: WealthProviderAccountWithAccount[];
  recent_sync_runs: WealthSyncRunRecord[];
  pending_review_count: number;
}

export interface WealthSyncResult {
  runs: WealthSyncRunRecord[];
  status: 'success' | 'partial' | 'error';
  accounts_synced: number;
  snapshots_written: number;
  holdings_synced: number;
  transactions_synced: number;
  pending_review_count: number;
  warnings: string[];
  errors: { connection_id: number; provider: WealthProvider; error: string }[];
}

export interface WealthSyncJobRecord {
  job_id: string;
  connection_id: number | null;
  status: WealthSyncStatus;
  started_at: string;
  finished_at: string | null;
  result: WealthSyncResult | null;
  error: string | null;
}

export interface WealthSyncStatusResponse {
  job: WealthSyncJobRecord | null;
  active_job_count: number;
  recent_sync_runs: WealthSyncRunRecord[];
}

export interface WealthSyncAsyncAcceptedResponse {
  job_id: string;
  status: WealthSyncStatus;
  connection_id: number | null;
  started_at: string;
}

export interface SimpleFinClaimAsyncAcceptedResponse {
  connection: WealthConnectionRecord;
  sync_job: WealthSyncAsyncAcceptedResponse;
}

// --- 4-Year Wealth Projection ---
export interface WealthProjectionRsuYearInput {
  year_index: number;
  label: string;
  period_start: string;
  period_end: string;
  gross_cents: number;
  estimated_tax_cents: number;
  after_tax_cents: number;
  shares_count: string;
}

export interface WealthProjectionYearPoint {
  year_index: number;
  label: string;
  period_start: string;
  period_end: string;
  net_paycheck_cents: number;
  retirement_contrib_cents: number;
  vested_rsu_gross_cents: number;
  vested_rsu_tax_cents: number;
  vested_rsu_after_tax_cents: number;
  expenses_cents: number;
  accessible_growth_cents: number;
  retirement_growth_cents: number;
  total_growth_cents: number;
  accessible_end_cents: number;
  retirement_investable_end_cents: number;
  real_estate_other_end_cents: number;
  retirement_long_term_end_cents: number;
  total_end_cents: number;
  remaining_unvested_rsu_after_tax_cents: number;
}

export interface WealthProjectionPaycheckProvenance {
  source_tax_year: number | null;
  payslip_count: number;
  earners_included: GrantOwnerRole[];
  has_data: boolean;
  auto_annual_net_paycheck_cents: number;
  auto_annual_retirement_contrib_cents: number;
}

export interface WealthProjectionExpenseMerchantSummary {
  label: string;
  total_cents: number;
  count: number;
}

export interface WealthProjectionExpenseProvenance {
  has_history: boolean;
  observed_days: number;
  transaction_count: number;
  window_start: string | null;
  window_end: string | null;
  estimated_monthly_expense_cents: number;
  confidence: WealthExpenseConfidence;
  excluded_count?: number;
  refund_offset_cents?: number;
  top_merchants?: WealthProjectionExpenseMerchantSummary[];
}

export interface WealthProjectionAssumptions {
  horizon_years: number;
  annual_net_paycheck_cents: number;
  annual_retirement_contrib_cents: number;
  rsu_price_multiplier_pct: number;
  expected_annual_return_pct: number;
  salary_growth_pct: number;
  expense_mode: WealthExpenseMode;
  monthly_expense_cents: number;
}

export interface WealthProjectionResponse {
  owner: WealthOwnerScope;
  include_half_joint: boolean;
  deduct_cards_from_accessible: boolean;
  as_of_date: string;
  horizon_years: number;
  starting: {
    accessible_cents: number;
    retirement_investable_cents: number;
    real_estate_other_net_cents: number;
    retirement_long_term_cents: number;
    total_cents: number;
    unvested_rsu_after_tax_cents: number;
  };
  assumptions: WealthProjectionAssumptions;
  paycheck_provenance: WealthProjectionPaycheckProvenance;
  expense_provenance: WealthProjectionExpenseProvenance;
  rsu_schedule_base: WealthProjectionRsuYearInput[];
  rsu_beyond_horizon_after_tax_cents: number;
  rsu_unscheduled_simplefin_cents: number;
  rsu_unscheduled_accounts: {
    account_id: number;
    account_label: string;
    unvested_cents: number;
  }[];
  points: WealthProjectionYearPoint[];
  has_cash_flow_deficit: boolean;
}

// --- RSU Vesting PDF Import ---
export type RsuVestingImportSource = 'exact_pdf' | 'inferred_cadence' | 'llm_extracted';
export type RsuVestingPdfFormat = 'vesting_schedule' | 'account_summary' | 'llm_extracted' | 'none';
export type RsuVestingCadenceHint = 'monthly' | 'quarterly' | 'annual' | 'unknown';

export interface RsuVestingPdfPreviewVest {
  vest_date: string;
  shares: string;
}

export interface RsuVestingPdfPreviewGrant {
  grant_label: string;
  grant_date: string | null;
  owner: GrantOwnerRole;
  ticker: string;
  existing_grant_id: number | null;
  unvested_shares: string;
  implied_price_cents: number | null;
  live_price_cents: number | null;
  source: RsuVestingImportSource;
  cadence_hint: RsuVestingCadenceHint;
  vests: RsuVestingPdfPreviewVest[];
}

export interface RsuVestingPdfPreviewResponse {
  filename: string;
  format_detected: RsuVestingPdfFormat;
  as_of_date: string;
  grants: RsuVestingPdfPreviewGrant[];
  warnings: string[];
}

export interface RsuVestingPdfConfirmGrantInput {
  grant_label: string;
  grant_date?: string | null;
  owner: GrantOwnerRole;
  ticker?: string;
  assumed_share_price_cents?: number | null;
  replace_projected?: boolean;
  vests: RsuVestingPdfPreviewVest[];
}

export interface RsuVestingPdfConfirmRequest {
  grants: RsuVestingPdfConfirmGrantInput[];
  replace_projected?: boolean;
}

export interface RsuVestingPdfConfirmResponse {
  imported_grants_count: number;
  imported_vests_count: number;
  skipped_vested_count: number;
  total_unvested_shares: string;
}

// --- Spends & Actual Budget Rules ---
export type SpendPeriod = '1M' | '3M' | 'YTD' | '1Y';
export type SpendCategorySource =
  'none' | 'manual' | 'custom_rule' | 'actual_rule' | 'mcc' | 'keyword';
export type SpendCategoryOrigin = 'builtin' | 'actual' | 'custom';
export type SpendRuleSource = 'custom' | 'actual';
export type SpendRuleStage = 'pre' | 'main' | 'post';
export type SpendRuleConditionsOp = 'and' | 'or';
export type ActualBudgetConnectionStatus = 'active' | 'error' | 'disabled';

export interface SpendRuleCondition {
  field: string;
  op: string;
  value: unknown;
  options?: Record<string, unknown>;
}

export interface SpendRuleAction {
  op: string;
  field?: string;
  value?: unknown;
  options?: Record<string, unknown>;
}

export interface ActualBudgetConnectionRecord {
  id: number;
  label: string;
  server_url: string;
  budget_sync_id: string;
  has_encryption_password: boolean;
  status: ActualBudgetConnectionStatus;
  last_synced_at: string | null;
  last_error: string | null;
  categories_synced_count: number;
  rules_synced_count: number;
  payees_synced_count: number;
  created_at: string;
  updated_at: string;
}

export interface SpendCategoryRecord {
  id: number;
  connection_id: number | null;
  name: string;
  group_name: string;
  color: string;
  source: SpendCategoryOrigin;
  external_id: string | null;
  is_income: boolean;
  is_hidden: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface ActualBudgetPayeeRecord {
  id: number;
  connection_id: number;
  external_id: string;
  name: string;
  transfer_acct: string | null;
  updated_at: string;
}

export interface SpendCategorizationRuleRecord {
  id: number;
  connection_id: number | null;
  source: SpendRuleSource;
  external_id: string | null;
  stage: SpendRuleStage;
  conditions_op: SpendRuleConditionsOp;
  conditions_json: SpendRuleCondition[];
  actions_json: SpendRuleAction[];
  target_category_id: number | null;
  target_category_name?: string | null;
  priority: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface SpendCategoryBreakdownItem {
  category_id: number | null;
  name: string;
  group_name: string;
  color: string;
  source: SpendCategoryOrigin | 'uncategorized';
  total_cents: number;
  pct: number;
  tx_count: number;
}

export interface SpendMonthlyTrendSlice {
  category_id: number | null;
  name: string;
  color: string;
  total_cents: number;
}

export interface SpendMonthlyTrendPoint {
  month: string;
  label: string;
  total_cents: number;
  slices: SpendMonthlyTrendSlice[];
}

export interface SpendOverviewResponse {
  owner: WealthOwnerScope;
  include_half_joint: boolean;
  period: SpendPeriod;
  as_of_date: string;
  window_start: string;
  window_end: string;
  gross_spend_cents: number;
  refund_offset_cents: number;
  total_spend_cents: number;
  prior_period_spend_cents: number;
  delta_pct: number | null;
  monthly_avg_cents: number;
  observed_days: number;
  transaction_count: number;
  categorized_count: number;
  uncategorized_count: number;
  coverage_pct: number;
  excluded_count: number;
  top_category: SpendCategoryBreakdownItem | null;
  by_category: SpendCategoryBreakdownItem[];
  monthly_trend: SpendMonthlyTrendPoint[];
  actual_connection: ActualBudgetConnectionRecord | null;
}

export interface SpendTransactionItem extends WealthTransactionItem {
  spend_category_id: number | null;
  spend_category_source: SpendCategorySource;
  spend_category_locked: boolean;
  normalized_payee: string;
  mcc_code: string;
  category_name: string | null;
  category_group_name: string | null;
  category_color: string | null;
  category_source: SpendCategoryOrigin | null;
  effective_amount_cents: number;
}

export interface SpendTransactionsResponse {
  owner: WealthOwnerScope;
  include_half_joint: boolean;
  period: SpendPeriod;
  as_of_date: string;
  category_id: number | 'uncategorized' | null;
  total_count: number;
  limit: number;
  offset: number;
  transactions: SpendTransactionItem[];
}

export interface SpendCategoryUpdateResponse {
  transaction: SpendTransactionItem;
  rule_created: SpendCategorizationRuleRecord | null;
  rule_applied_count: number;
}

export interface SpendCategoriesResponse {
  categories: SpendCategoryRecord[];
}

export interface SpendRulesResponse {
  actual_connection: ActualBudgetConnectionRecord | null;
  categories: SpendCategoryRecord[];
  actual_rules: SpendCategorizationRuleRecord[];
  custom_rules: SpendCategorizationRuleRecord[];
}

export interface SpendRecategorizeResponse {
  evaluated_count: number;
  updated_count: number;
  locked_skipped_count: number;
  counts_by_source: Record<SpendCategorySource, number>;
}

export interface ActualBudgetConfigResponse {
  encryption_key_configured: boolean;
  allow_http: boolean;
  allowed_hosts: string[];
  connection: ActualBudgetConnectionRecord | null;
}

export interface ActualBudgetSyncResponse {
  connection: ActualBudgetConnectionRecord;
  categories_synced: number;
  payees_synced: number;
  rules_synced: number;
  promoted_locked_categories_count: number;
  recategorized: SpendRecategorizeResponse;
}

export interface ActualBudgetDeleteResponse {
  deleted: boolean;
  promoted_locked_categories_count: number;
  recategorized: SpendRecategorizeResponse;
}
