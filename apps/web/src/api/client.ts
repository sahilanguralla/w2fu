import type {
  AccountKind,
  AccountRecord,
  AccountsListResponse,
  AccountSourceKind,
  AccountSubtype,
  ActualBudgetConfigResponse,
  ActualBudgetConnectionRecord,
  ActualBudgetDeleteResponse,
  ActualBudgetSyncResponse,
  ArchiveAccountResponse,
  AuthSessionResponse,
  AutoFilingApplyResponse,
  AutoFilingPreviewItem,
  AutoFilingUndoResponse,
  CostBasisMode,
  DocumentArchiveResponse,
  DocumentDeleteResponse,
  DocumentDetailResponse,
  DocumentDuplicatesResponse,
  DocumentGroupsResponse,
  DocumentLineItemsResponse,
  DocumentOwnerFilter,
  DocumentRecord,
  DocumentRestoreResponse,
  DocumentUploadResponse,
  EnrichedRsuGrant,
  EstimatedPaymentRecord,
  GrantOwnerRole,
  HouseholdSettings,
  HouseholdSettingsResponse,
  IgnoreMissingPeriodRequest,
  IgnoredMissingPeriodRecord,
  LabelMappingRecord,
  LineItemOverrideRequest,
  LineItemProvenanceResponse,
  LineItemRecord,
  MoveLogRecord,
  NextcloudConfigResponse,
  OwnerRole,
  ParseAllResponse,
  ParseDocumentResponse,
  PriorYearReturnRecord,
  RefreshRsuPricesResponse,
  ResolveDuplicatesRequest,
  ResolveDuplicatesResponse,
  RestoreAccountResponse,
  RsuBalanceMode,
  RsuGrantRecord,
  RsuPricesResponse,
  RsuVestingPdfConfirmRequest,
  RsuVestingPdfConfirmResponse,
  RsuVestingPdfPreviewResponse,
  RsuVestRecord,
  SimpleFinClaimAsyncAcceptedResponse,
  SingleRsuQuoteResponse,
  SourcePriority,
  SpendCategoriesResponse,
  SpendCategorizationRuleRecord,
  SpendCategoryRecord,
  SpendCategoryUpdateResponse,
  SpendOverviewResponse,
  SpendPeriod,
  SpendRecategorizeResponse,
  SpendRuleCondition,
  SpendRuleConditionsOp,
  SpendRulesResponse,
  SpendTransactionsResponse,
  SyncRunResult,
  TaxConfig,
  TaxConfigResponse,
  TaxSummaryResponse,
  TaxWaterfallResponse,
  TaxWrapper,
  UnignoreMissingPeriodRequest,
  VestStatus,
  WealthBalanceSnapshotRecord,
  WealthBucketScope,
  WealthConnectionRecord,
  WealthConnectionsResponse,
  WealthExpenseMode,
  WealthHoldingRecord,
  WealthHoldingsResponse,
  WealthOverviewResponse,
  WealthOwnerScope,
  WealthPeriod,
  WealthProjectionResponse,
  WealthProviderAccountRecord,
  WealthSyncAsyncAcceptedResponse,
  WealthSyncResult,
  WealthSyncStatusResponse,
  WealthTransactionRecord,
  WealthTransactionsResponse,
  WealthTxType,
  WithholdingPlanResponse,
} from '@w2fu/shared';

export class ApiError extends Error {
  status?: number;

  data?: unknown;

  constructor(message: string, status?: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export function isUnauthorizedError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

export function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}

export interface AuthenticatedUser {
  username: string;
}

export interface OwnerLabels {
  user: string;
  spouse: string;
  joint: string;
}

let csrfToken: string | null = null;

export function clearAuthState(): void {
  csrfToken = null;
}

export function setCsrfToken(token: string | null | undefined): void {
  csrfToken = typeof token === 'string' && token.length > 0 ? token : null;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});

  if (method === 'POST' && csrfToken) {
    headers.set('X-CSRF-Token', csrfToken);
  }

  const response = await fetch(url, {
    ...options,
    method,
    headers,
    credentials: 'same-origin',
  });

  const contentType = response.headers.get('content-type') || '';
  let data: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const errorText = isJsonRecord(data) && typeof data.error === 'string' ? data.error : null;
    const message = errorText || `Request failed (${response.status})`;
    throw new ApiError(message, response.status, data);
  }

  return data as T;
}

function postJson<T>(url: string, body: unknown = {}): Promise<T> {
  return request<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function fetchMe(): Promise<AuthenticatedUser | null> {
  try {
    const data = await request<AuthSessionResponse | null>('/api/auth/me');
    if (data && typeof data.csrf_token === 'string') {
      setCsrfToken(data.csrf_token);
    }
    return data ? { username: data.username } : null;
  } catch (err) {
    if (isUnauthorizedError(err)) {
      clearAuthState();
      return null;
    }
    throw err;
  }
}

export async function login(username: string, password: string): Promise<AuthenticatedUser> {
  const data = await request<AuthSessionResponse | null>('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  setCsrfToken(data?.csrf_token || null);
  return { username: data?.username || username };
}

export async function logout(): Promise<void> {
  try {
    await request<{ status: string }>('/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  } catch {
    // Proceed to clear local memory state and reload even if session already expired.
  } finally {
    clearAuthState();
    window.location.href = '/';
  }
}

export async function fetchNextcloudConfig({
  check = false,
}: { check?: boolean } = {}): Promise<NextcloudConfigResponse> {
  const query = check ? '?check=1' : '';
  return request<NextcloudConfigResponse>(`/api/config/nextcloud${query}`);
}

export async function triggerSync(): Promise<SyncRunResult> {
  return request<SyncRunResult>('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

export type DocumentYearFilter = number | 'all' | 'unassigned' | null;
export type { DocumentOwnerFilter };

export async function listDocuments({
  taxYear = null,
  includeArchived = true,
}: {
  taxYear?: DocumentYearFilter;
  includeArchived?: boolean;
} = {}): Promise<{ documents: DocumentRecord[] }> {
  const params = new URLSearchParams();
  if (taxYear !== null && taxYear !== undefined && taxYear !== 'all' && taxYear !== 'unassigned') {
    params.set('tax_year', String(taxYear));
  }
  if (includeArchived) {
    params.set('include_archived', '1');
  }
  const qs = params.toString();
  return request<{ documents: DocumentRecord[] }>(`/api/documents${qs ? `?${qs}` : ''}`);
}

export async function listDocumentGroups({
  taxYear = null,
  owner = 'all',
  includeArchived = false,
}: {
  taxYear?: DocumentYearFilter;
  owner?: DocumentOwnerFilter;
  includeArchived?: boolean;
} = {}): Promise<DocumentGroupsResponse> {
  const params = new URLSearchParams();
  if (taxYear === 'unassigned') {
    params.set('tax_year', 'unassigned');
  } else if (typeof taxYear === 'number' && Number.isInteger(taxYear)) {
    params.set('tax_year', String(taxYear));
  }
  if (owner && owner !== 'all') {
    params.set('owner', owner);
  }
  if (includeArchived) {
    params.set('include_archived', '1');
  }
  const qs = params.toString();
  return request<DocumentGroupsResponse>(`/api/documents/groups${qs ? `?${qs}` : ''}`);
}

export async function archiveDocument(
  docId: string,
  reason?: string,
): Promise<DocumentArchiveResponse> {
  const payload = reason ? { reason } : {};
  return postJson<DocumentArchiveResponse>(
    `/api/documents/${encodeURIComponent(docId)}/archive`,
    payload,
  );
}

export async function restoreDocument(docId: string): Promise<DocumentRestoreResponse> {
  return postJson<DocumentRestoreResponse>(
    `/api/documents/${encodeURIComponent(docId)}/restore`,
    {},
  );
}

export async function deleteDocument(docId: string): Promise<DocumentDeleteResponse> {
  return postJson<DocumentDeleteResponse>(`/api/documents/${encodeURIComponent(docId)}/delete`, {});
}

export async function ignoreMissingPeriod(
  payload: IgnoreMissingPeriodRequest,
): Promise<{ ignored_period: IgnoredMissingPeriodRecord }> {
  return postJson<{ ignored_period: IgnoredMissingPeriodRecord }>(
    '/api/documents/missing-periods/ignore',
    payload,
  );
}

export async function unignoreMissingPeriod(
  payload: UnignoreMissingPeriodRequest,
): Promise<{ removed: boolean }> {
  return postJson<{ removed: boolean }>('/api/documents/missing-periods/unignore', payload);
}

export async function getDocument(
  docId: string,
  { reveal = false }: { reveal?: boolean } = {},
): Promise<DocumentDetailResponse> {
  const qs = reveal ? '?reveal=1' : '';
  return request<DocumentDetailResponse>(`/api/documents/${encodeURIComponent(docId)}${qs}`);
}

export async function reextractDocument(docId: string): Promise<{ document: DocumentRecord }> {
  return request<{ document: DocumentRecord }>(
    `/api/documents/${encodeURIComponent(docId)}/reextract`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
}

export async function updateDocumentTaxYear(
  docId: string,
  taxYear: number | null,
): Promise<{ document: DocumentRecord }> {
  return request<{ document: DocumentRecord }>(
    `/api/documents/${encodeURIComponent(docId)}/tax-year`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tax_year: taxYear }),
    },
  );
}

export async function listDocumentDuplicates(
  taxYear?: number | null,
): Promise<DocumentDuplicatesResponse> {
  const params = new URLSearchParams();
  if (typeof taxYear === 'number' && Number.isInteger(taxYear)) {
    params.set('tax_year', String(taxYear));
  }
  const qs = params.toString();
  return request<DocumentDuplicatesResponse>(`/api/documents/duplicates${qs ? `?${qs}` : ''}`);
}

export async function resolveDocumentDuplicates(
  payload: ResolveDuplicatesRequest,
): Promise<ResolveDuplicatesResponse> {
  return postJson<ResolveDuplicatesResponse>('/api/documents/duplicates/resolve', payload);
}

export async function uploadDocument(file: File, taxYear: number): Promise<DocumentUploadResponse> {
  const formData = new FormData();
  formData.append('tax_year', String(taxYear));
  formData.append('file', file);
  return request<DocumentUploadResponse>('/api/documents/upload', {
    method: 'POST',
    body: formData,
  });
}

export function getDocumentDownloadUrl(docId: string): string {
  return `/api/documents/${encodeURIComponent(docId)}/download`;
}

export async function parseDocument(
  docId: string,
  { use_llm = false }: { use_llm?: boolean } = {},
): Promise<ParseDocumentResponse> {
  return postJson<ParseDocumentResponse>(`/api/documents/${encodeURIComponent(docId)}/parse`, {
    use_llm,
  });
}

export async function parseAllDocuments({
  tax_year,
  force = false,
  use_llm = false,
}: {
  tax_year?: number | string | null;
  force?: boolean;
  use_llm?: boolean;
} = {}): Promise<ParseAllResponse> {
  const payload: { tax_year?: number; force: boolean; use_llm: boolean } = { force, use_llm };
  if (tax_year !== undefined && tax_year !== null && tax_year !== '') {
    payload.tax_year = Number(tax_year);
  }
  return postJson<ParseAllResponse>('/api/documents/parse-all', payload);
}

export async function getDocumentLineItems(
  docId: string,
  { reveal = false }: { reveal?: boolean } = {},
): Promise<DocumentLineItemsResponse> {
  const suffix = reveal ? '?reveal=1' : '';
  return request<DocumentLineItemsResponse>(
    `/api/documents/${encodeURIComponent(docId)}/line-items${suffix}`,
  );
}

export async function overrideLineItem(
  itemId: number | string,
  payload: LineItemOverrideRequest,
): Promise<{ line_item: LineItemRecord }> {
  return postJson<{ line_item: LineItemRecord }>(
    `/api/line-items/${encodeURIComponent(itemId)}/override`,
    payload,
  );
}

export async function confirmLineItem(
  itemId: number | string,
): Promise<{ line_item: LineItemRecord }> {
  return postJson<{ line_item: LineItemRecord }>(
    `/api/line-items/${encodeURIComponent(itemId)}/confirm`,
    {},
  );
}

export async function getLineItemProvenance(
  itemId: number | string,
  { reveal = false }: { reveal?: boolean } = {},
): Promise<LineItemProvenanceResponse> {
  const suffix = reveal ? '?reveal=1' : '';
  return request<LineItemProvenanceResponse>(
    `/api/line-items/${encodeURIComponent(itemId)}/provenance${suffix}`,
  );
}

export interface ListAccountsOptions {
  includeArchived?: boolean;
  withSummaries?: boolean;
}

export async function listAccounts(opts?: ListAccountsOptions): Promise<AccountsListResponse> {
  const params = new URLSearchParams();
  if (opts?.includeArchived) params.set('include_archived', '1');
  if (opts?.withSummaries) params.set('with_summaries', '1');
  const qs = params.toString();
  return request<AccountsListResponse>(qs ? `/api/accounts?${qs}` : '/api/accounts');
}

export interface CreateAccountPayload {
  institution: string;
  account_label: string;
  account_last4?: string;
  owner: OwnerRole;
  tax_wrapper: TaxWrapper;
  plan_number?: string;
  assumptions_json?: Record<string, unknown>;
  source_kind?: AccountSourceKind;
  account_kind?: AccountKind;
  account_subtype?: AccountSubtype;
  rsu_balance_mode?: RsuBalanceMode;
  currency?: string;
  include_in_net_worth?: boolean;
  initial_balance_cents?: number | null;
  balance_date?: string | null;
}

export async function createAccount(
  payload: CreateAccountPayload,
): Promise<{ account: AccountRecord; snapshot?: WealthBalanceSnapshotRecord | null }> {
  return postJson<{ account: AccountRecord; snapshot?: WealthBalanceSnapshotRecord | null }>(
    '/api/accounts',
    payload,
  );
}

export interface UpdateAccountPayload {
  parent_account_id?: number | null;
  account_label?: string;
  owner?: OwnerRole;
  tax_wrapper?: TaxWrapper;
  plan_number?: string;
  assumptions_json?: Record<string, unknown>;
  account_kind?: AccountKind;
  account_subtype?: AccountSubtype;
  rsu_balance_mode?: RsuBalanceMode;
  include_in_net_worth?: boolean;
  primary_source_priority?: SourcePriority;
}

export async function updateAccount(
  accountId: number,
  payload: UpdateAccountPayload,
): Promise<{ account: AccountRecord }> {
  return postJson<{ account: AccountRecord }>(
    `/api/accounts/${encodeURIComponent(accountId)}/update`,
    payload,
  );
}

export async function archiveAccount(accountId: number): Promise<ArchiveAccountResponse> {
  return postJson<ArchiveAccountResponse>(
    `/api/accounts/${encodeURIComponent(accountId)}/archive`,
    {},
  );
}

export async function restoreAccount(accountId: number): Promise<RestoreAccountResponse> {
  return postJson<RestoreAccountResponse>(
    `/api/accounts/${encodeURIComponent(accountId)}/restore`,
    {},
  );
}

export async function listLabelMappings(): Promise<{ label_mappings: LabelMappingRecord[] }> {
  return request<{ label_mappings: LabelMappingRecord[] }>('/api/label-mappings');
}

export interface SaveLabelMappingPayload {
  institution: string;
  raw_label: string;
  mapped_category: string;
  taxable_fed: boolean;
  taxable_ca: boolean;
  taxable_ny: boolean;
  taxable_fica: boolean;
  explanation?: string | null;
}

export async function saveLabelMapping(
  payload: SaveLabelMappingPayload,
): Promise<{ label_mapping: LabelMappingRecord }> {
  return postJson<{ label_mapping: LabelMappingRecord }>('/api/label-mappings', payload);
}

export async function previewAutoFiling(
  docIds: string[] | null = null,
): Promise<{ previews: AutoFilingPreviewItem[] }> {
  const payload = Array.isArray(docIds) ? { doc_ids: docIds } : {};
  return postJson<{ previews: AutoFilingPreviewItem[] }>('/api/auto-filing/preview', payload);
}

export async function applyAutoFiling(
  docIds: string[] | null = null,
): Promise<AutoFilingApplyResponse> {
  const payload = Array.isArray(docIds) ? { doc_ids: docIds } : {};
  return postJson<AutoFilingApplyResponse>('/api/auto-filing/apply', payload);
}

export async function getAutoFilingHistory(): Promise<{ moves: MoveLogRecord[] }> {
  return request<{ moves: MoveLogRecord[] }>('/api/auto-filing/history');
}

export async function undoAutoFiling(moveId: number): Promise<AutoFilingUndoResponse> {
  return postJson<AutoFilingUndoResponse>(
    `/api/auto-filing/${encodeURIComponent(moveId)}/undo`,
    {},
  );
}

export interface TaxSummaryQueryOptions {
  scenario_price_cents?: number | string | null;
  schedule_ai?: boolean;
  rsu_fed_rate?: number | string | null;
  include_projected_rsus?: boolean;
}

export async function getTaxSummary(
  taxYear: number,
  {
    scenario_price_cents,
    schedule_ai,
    rsu_fed_rate,
    include_projected_rsus,
  }: TaxSummaryQueryOptions = {},
): Promise<TaxSummaryResponse> {
  const qs = new URLSearchParams();
  if (
    scenario_price_cents !== undefined &&
    scenario_price_cents !== null &&
    scenario_price_cents !== ''
  ) {
    qs.set('scenario_price_cents', String(scenario_price_cents));
  }
  if (schedule_ai !== undefined) {
    qs.set('schedule_ai', schedule_ai ? '1' : '0');
  }
  if (rsu_fed_rate !== undefined && rsu_fed_rate !== null && rsu_fed_rate !== '') {
    qs.set('rsu_fed_rate', String(rsu_fed_rate));
  }
  if (include_projected_rsus !== undefined) {
    qs.set('include_projected_rsus', include_projected_rsus ? '1' : '0');
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<TaxSummaryResponse>(`/api/tax/${encodeURIComponent(taxYear)}/summary${suffix}`);
}

export async function getTaxWaterfall(taxYear: number): Promise<TaxWaterfallResponse> {
  return request<TaxWaterfallResponse>(`/api/tax/${encodeURIComponent(taxYear)}/waterfall`);
}

export async function getTaxConfig(taxYear: number): Promise<TaxConfigResponse> {
  return request<TaxConfigResponse>(`/api/tax-configs/${encodeURIComponent(taxYear)}`);
}

export async function saveTaxConfig(
  taxYear: number,
  payload: { config: TaxConfig },
): Promise<{ tax_year: number; config: TaxConfig }> {
  return postJson<{ tax_year: number; config: TaxConfig }>(
    `/api/tax-configs/${encodeURIComponent(taxYear)}`,
    payload,
  );
}

export async function getPriorYearReturn(
  taxYear: number,
): Promise<{ tax_year: number; prior_year_return: PriorYearReturnRecord | null }> {
  return request<{ tax_year: number; prior_year_return: PriorYearReturnRecord | null }>(
    `/api/prior-year/${encodeURIComponent(taxYear)}`,
  );
}

export interface SavePriorYearPayload {
  filing_status: string;
  fed_agi_cents: number;
  fed_total_tax_cents: number;
  ca_agi_cents: number;
  ca_total_tax_cents: number;
  ny_agi_cents: number;
  ny_total_tax_cents: number;
  fed_cap_loss_carryforward_cents: number;
  ca_cap_loss_carryforward_cents: number;
  confirmed: boolean;
  notes: string | null;
}

export async function savePriorYearReturn(
  taxYear: number,
  payload: SavePriorYearPayload,
): Promise<{ prior_year_return: PriorYearReturnRecord }> {
  return postJson<{ prior_year_return: PriorYearReturnRecord }>(
    `/api/prior-year/${encodeURIComponent(taxYear)}`,
    payload,
  );
}

export async function listEstimatedPayments(
  taxYear: number,
): Promise<{ estimated_payments: EstimatedPaymentRecord[] }> {
  return request<{ estimated_payments: EstimatedPaymentRecord[] }>(
    `/api/estimated-payments/${encodeURIComponent(taxYear)}`,
  );
}

export interface AddEstimatedPaymentPayload {
  tax_year: number;
  jurisdiction: string;
  payment_date: string;
  amount_cents: number;
  quarter: number | null;
  notes: string | null;
}

export async function addEstimatedPayment(
  payload: AddEstimatedPaymentPayload,
): Promise<{ estimated_payment: EstimatedPaymentRecord }> {
  return postJson<{ estimated_payment: EstimatedPaymentRecord }>(
    '/api/estimated-payments',
    payload,
  );
}

export async function deleteEstimatedPayment(paymentId: number): Promise<{ status: string }> {
  return postJson<{ status: string }>(
    `/api/estimated-payments/${encodeURIComponent(paymentId)}/delete`,
    {},
  );
}

export async function listRsuGrants(): Promise<{ grants: EnrichedRsuGrant[] }> {
  return request<{ grants: EnrichedRsuGrant[] }>('/api/rsu/grants');
}

export interface CreateRsuGrantPayload {
  owner: GrantOwnerRole;
  grant_label: string;
  employer: string;
  ticker: string;
  assumed_share_price_cents: number | null;
  notes: string | null;
  ny_workdays: number | null;
  total_workdays: number | null;
  ca_allocation_pct: number;
  ny_allocation_pct: number;
}

export async function createRsuGrant(
  payload: CreateRsuGrantPayload,
): Promise<{ grant: RsuGrantRecord }> {
  return postJson<{ grant: RsuGrantRecord }>('/api/rsu/grants', payload);
}

export interface UpdateRsuGrantPayload {
  ticker?: string;
  assumed_share_price_cents?: number | null;
  notes?: string | null;
  ny_workdays?: number | null;
  total_workdays?: number | null;
  ca_allocation_pct?: number;
  ny_allocation_pct?: number;
}

export async function updateRsuGrant(
  grantId: number,
  payload: UpdateRsuGrantPayload,
): Promise<{ grant: RsuGrantRecord }> {
  return postJson<{ grant: RsuGrantRecord }>(
    `/api/rsu/grants/${encodeURIComponent(grantId)}/update`,
    payload,
  );
}

export interface AddRsuVestPayload {
  vest_date: string;
  shares: string;
  status: VestStatus;
  actual_fmv_cents?: number;
  actual_gross_cents?: number;
}

export async function addRsuVest(
  grantId: number,
  payload: AddRsuVestPayload,
): Promise<{ vest: RsuVestRecord }> {
  return postJson<{ vest: RsuVestRecord }>(
    `/api/rsu/grants/${encodeURIComponent(grantId)}/vests`,
    payload,
  );
}

export interface UpdateRsuVestPayload {
  actual_fmv_cents: number | null;
  actual_gross_cents: number | null;
  total_taxes_cents: number | null;
  status: VestStatus;
}

export async function updateRsuVest(
  vestId: number,
  payload: UpdateRsuVestPayload,
): Promise<{ vest: RsuVestRecord }> {
  return postJson<{ vest: RsuVestRecord }>(
    `/api/rsu/vests/${encodeURIComponent(vestId)}/update`,
    payload,
  );
}

export async function deleteRsuVest(vestId: number): Promise<{ status: string }> {
  return postJson<{ status: string }>(`/api/rsu/vests/${encodeURIComponent(vestId)}/delete`, {});
}

export async function getRsuPrices(): Promise<RsuPricesResponse> {
  return request<RsuPricesResponse>('/api/rsu/prices');
}

export interface RefreshRsuPricesPayload {
  grant_id?: number;
  tickers?: string[];
  apply_to_grants?: boolean;
  force_refresh?: boolean;
}

export async function refreshRsuPrices(
  payload: RefreshRsuPricesPayload = {},
): Promise<RefreshRsuPricesResponse> {
  return postJson<RefreshRsuPricesResponse>('/api/rsu/prices/refresh', payload);
}

export async function fetchSingleRsuQuote(payload: {
  ticker: string;
  date?: string | null;
  force_refresh?: boolean;
}): Promise<SingleRsuQuoteResponse> {
  return postJson<SingleRsuQuoteResponse>('/api/rsu/prices/quote', payload);
}

export async function previewRsuVestingPdf(file: File): Promise<RsuVestingPdfPreviewResponse> {
  const formData = new FormData();
  formData.append('file', file);
  return request<RsuVestingPdfPreviewResponse>('/api/rsu/import-vesting-pdf/preview', {
    method: 'POST',
    body: formData,
  });
}

export async function previewRsuVestingDocument(
  documentId: string,
): Promise<RsuVestingPdfPreviewResponse> {
  return postJson<RsuVestingPdfPreviewResponse>('/api/rsu/import-vesting-pdf/preview-document', {
    document_id: documentId,
  });
}

export async function confirmRsuVestingImport(
  payload: RsuVestingPdfConfirmRequest,
): Promise<RsuVestingPdfConfirmResponse> {
  return postJson<RsuVestingPdfConfirmResponse>('/api/rsu/import-vesting-pdf/confirm', payload);
}

export interface RunWithholdingPlanPayload {
  target_year: number;
  user_annual_salary_cents?: number;
  spouse_annual_salary_cents?: number;
  user_annual_401k_cents?: number;
  user_annual_hsa_cents?: number;
  spouse_annual_retirement_cents?: number;
  rsu_fed_supp_rate?: string;
  rsu_ca_supp_rate?: string;
  user_extra_fed_per_check_cents?: number;
  spouse_extra_fed_per_check_cents?: number;
  user_extra_ca_per_check_cents?: number;
  spouse_extra_ca_per_check_cents?: number;
  split_user_share_pct?: string;
  scenario_price_cents?: number;
}

export async function runWithholdingPlan(
  payload: RunWithholdingPlanPayload,
): Promise<WithholdingPlanResponse> {
  return postJson<WithholdingPlanResponse>('/api/withholding/plan', payload);
}

export async function getHouseholdSettings(): Promise<HouseholdSettingsResponse> {
  return request<HouseholdSettingsResponse>('/api/settings/household');
}

export async function updateHouseholdSettings(
  payload: HouseholdSettings,
): Promise<HouseholdSettingsResponse> {
  return postJson<HouseholdSettingsResponse>('/api/settings/household', payload);
}

// --- Total Wealth Monitoring ---

export interface WealthOverviewQuery {
  owner?: WealthOwnerScope;
  include_half_joint?: boolean;
  period?: WealthPeriod;
  wealth_scope?: WealthBucketScope;
  deduct_cards_from_accessible?: boolean;
  include_rsu?: boolean;
  include_tax?: boolean;
  tax_year?: number | null;
  account_id?: number | null;
}

export async function getWealthOverview(
  query: WealthOverviewQuery = {},
): Promise<WealthOverviewResponse> {
  const qs = new URLSearchParams();
  if (query.owner) qs.set('owner', query.owner);
  if (query.include_half_joint !== undefined) {
    qs.set('include_half_joint', query.include_half_joint ? '1' : '0');
  }
  if (query.period) qs.set('period', query.period);
  if (query.wealth_scope) qs.set('wealth_scope', query.wealth_scope);
  if (query.deduct_cards_from_accessible !== undefined) {
    qs.set('deduct_cards_from_accessible', query.deduct_cards_from_accessible ? '1' : '0');
  }
  if (query.include_rsu !== undefined) {
    qs.set('include_rsu', query.include_rsu ? '1' : '0');
  }
  if (query.include_tax !== undefined) {
    qs.set('include_tax', query.include_tax ? '1' : '0');
  }
  if (typeof query.tax_year === 'number' && Number.isInteger(query.tax_year)) {
    qs.set('tax_year', String(query.tax_year));
  }
  if (typeof query.account_id === 'number' && Number.isInteger(query.account_id)) {
    qs.set('account_id', String(query.account_id));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<WealthOverviewResponse>(`/api/wealth/overview${suffix}`);
}

export type WealthHoldingsSort = 'value' | 'period' | 'gain';

export interface WealthHoldingsQuery {
  owner?: WealthOwnerScope;
  include_half_joint?: boolean;
  period?: WealthPeriod;
  wealth_scope?: WealthBucketScope;
  deduct_cards_from_accessible?: boolean;
  account_id?: number | null;
  sort?: WealthHoldingsSort;
}

export async function getWealthHoldings(
  query: WealthHoldingsQuery = {},
): Promise<WealthHoldingsResponse> {
  const qs = new URLSearchParams();
  if (query.owner) qs.set('owner', query.owner);
  if (query.include_half_joint !== undefined) {
    qs.set('include_half_joint', query.include_half_joint ? '1' : '0');
  }
  if (query.period) qs.set('period', query.period);
  if (query.wealth_scope) qs.set('wealth_scope', query.wealth_scope);
  if (query.deduct_cards_from_accessible !== undefined) {
    qs.set('deduct_cards_from_accessible', query.deduct_cards_from_accessible ? '1' : '0');
  }
  if (typeof query.account_id === 'number' && Number.isInteger(query.account_id)) {
    qs.set('account_id', String(query.account_id));
  }
  if (query.sort) qs.set('sort', query.sort);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<WealthHoldingsResponse>(`/api/wealth/holdings${suffix}`);
}

export interface WealthTransactionsQuery {
  owner?: WealthOwnerScope;
  include_half_joint?: boolean;
  period?: WealthPeriod;
  account_id?: number | null;
  q?: string;
  include_transfers?: boolean;
  include_trades?: boolean;
  limit?: number;
  offset?: number;
}

export async function getWealthTransactions(
  query: WealthTransactionsQuery = {},
): Promise<WealthTransactionsResponse> {
  const qs = new URLSearchParams();
  if (query.owner) qs.set('owner', query.owner);
  if (query.include_half_joint !== undefined) {
    qs.set('include_half_joint', query.include_half_joint ? '1' : '0');
  }
  if (query.period) qs.set('period', query.period);
  if (typeof query.account_id === 'number' && Number.isInteger(query.account_id)) {
    qs.set('account_id', String(query.account_id));
  }
  if (query.q !== undefined && query.q !== '') qs.set('q', query.q);
  if (query.include_transfers !== undefined) {
    qs.set('include_transfers', query.include_transfers ? '1' : '0');
  }
  if (query.include_trades !== undefined) {
    qs.set('include_trades', query.include_trades ? '1' : '0');
  }
  if (typeof query.limit === 'number' && Number.isInteger(query.limit)) {
    qs.set('limit', String(query.limit));
  }
  if (typeof query.offset === 'number' && Number.isInteger(query.offset)) {
    qs.set('offset', String(query.offset));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<WealthTransactionsResponse>(`/api/wealth/transactions${suffix}`);
}

export interface CreateManualWealthAccountPayload {
  institution: string;
  account_label: string;
  account_last4?: string;
  owner?: OwnerRole;
  tax_wrapper?: TaxWrapper;
  account_kind?: AccountKind;
  account_subtype?: AccountSubtype;
  rsu_balance_mode?: RsuBalanceMode;
  currency?: string;
  include_in_net_worth?: boolean;
  balance_source_priority?: SourcePriority;
  holdings_source_priority?: SourcePriority;
  transactions_source_priority?: SourcePriority;
  initial_balance_cents?: number | null;
  balance_cents?: number | null;
  balance_date?: string | null;
}

export async function createManualWealthAccount(
  payload: CreateManualWealthAccountPayload,
): Promise<{ account: AccountRecord; snapshot: WealthBalanceSnapshotRecord | null }> {
  return postJson<{ account: AccountRecord; snapshot: WealthBalanceSnapshotRecord | null }>(
    '/api/wealth/accounts/manual',
    payload,
  );
}

export interface RecordWealthAccountBalancePayload {
  balance_cents: number;
  available_balance_cents?: number | null;
  snapshot_date?: string | null;
}

export async function recordWealthAccountBalance(
  accountId: number,
  payload: RecordWealthAccountBalancePayload,
): Promise<{ snapshot: WealthBalanceSnapshotRecord }> {
  return postJson<{ snapshot: WealthBalanceSnapshotRecord }>(
    `/api/wealth/accounts/${encodeURIComponent(accountId)}/balance`,
    payload,
  );
}

export interface WealthHistoryPointInput {
  date: string;
  balance_cents: number;
  available_balance_cents?: number | null;
}

export interface ImportWealthAccountHistoryPayload {
  points: WealthHistoryPointInput[];
}

export async function importWealthAccountHistory(
  accountId: number,
  payload: ImportWealthAccountHistoryPayload,
): Promise<{ imported_count: number; snapshots: WealthBalanceSnapshotRecord[] }> {
  return postJson<{ imported_count: number; snapshots: WealthBalanceSnapshotRecord[] }>(
    `/api/wealth/accounts/${encodeURIComponent(accountId)}/history`,
    payload,
  );
}

export interface UpdateWealthAccountSettingsPayload {
  owner?: OwnerRole;
  account_kind?: AccountKind;
  account_subtype?: AccountSubtype;
  rsu_balance_mode?: RsuBalanceMode;
  include_in_net_worth?: boolean;
  primary_source_priority?: SourcePriority;
  balance_source_priority?: SourcePriority;
  holdings_source_priority?: SourcePriority;
  transactions_source_priority?: SourcePriority;
}

export async function updateWealthAccountSettings(
  accountId: number,
  payload: UpdateWealthAccountSettingsPayload,
): Promise<{ account: AccountRecord }> {
  return postJson<{ account: AccountRecord }>(
    `/api/wealth/accounts/${encodeURIComponent(accountId)}/wealth-settings`,
    payload,
  );
}

export interface CreateManualWealthHoldingPayload {
  account_id: number;
  symbol?: string;
  security_name?: string;
  asset_type?: string;
  currency?: string;
  shares: string | number;
  market_price_cents?: number | null;
  market_value_cents?: number | null;
  cost_basis_total_cents?: number | null;
  cost_basis_per_share_cents?: number | null;
  as_of?: string | null;
}

export async function createManualWealthHolding(
  payload: CreateManualWealthHoldingPayload,
): Promise<{ holding: WealthHoldingRecord }> {
  return postJson<{ holding: WealthHoldingRecord }>('/api/wealth/holdings/manual', payload);
}

export interface UpdateWealthHoldingPayload {
  symbol?: string;
  security_name?: string;
  asset_type?: string;
  currency?: string;
  shares?: string | number;
  market_price_cents?: number | null;
  market_value_cents?: number | null;
  cost_basis_mode?: CostBasisMode;
  cost_basis_total_cents?: number | null;
  cost_basis_per_share_cents?: number | null;
  as_of?: string | null;
}

export async function updateWealthHolding(
  holdingId: number,
  payload: UpdateWealthHoldingPayload,
): Promise<{ holding: WealthHoldingRecord }> {
  return postJson<{ holding: WealthHoldingRecord }>(
    `/api/wealth/holdings/${encodeURIComponent(holdingId)}/update`,
    payload,
  );
}

export async function deleteManualWealthHolding(
  holdingId: number,
): Promise<{ status: string; deleted: boolean }> {
  return postJson<{ status: string; deleted: boolean }>(
    `/api/wealth/holdings/${encodeURIComponent(holdingId)}/delete`,
    {},
  );
}

export interface UpdateWealthTransactionPayload {
  ignore_addon_duplicate?: boolean;
  is_transfer?: boolean;
  tag?: string;
  tx_type?: WealthTxType;
}

export async function updateWealthTransaction(
  txId: number,
  payload: UpdateWealthTransactionPayload,
): Promise<{ transaction: WealthTransactionRecord }> {
  return postJson<{ transaction: WealthTransactionRecord }>(
    `/api/wealth/transactions/${encodeURIComponent(txId)}/update`,
    payload,
  );
}

export async function getWealthConnections(): Promise<WealthConnectionsResponse> {
  return request<WealthConnectionsResponse>('/api/wealth/connections');
}

export interface ClaimSimpleFinConnectionPayload {
  label: string;
  default_owner: OwnerRole;
  setup_token: string;
  async?: boolean;
}

export async function claimSimpleFinConnection(
  payload: ClaimSimpleFinConnectionPayload,
): Promise<
  | { connection: WealthConnectionRecord; sync_result: WealthSyncResult }
  | SimpleFinClaimAsyncAcceptedResponse
> {
  return postJson<
    | { connection: WealthConnectionRecord; sync_result: WealthSyncResult }
    | SimpleFinClaimAsyncAcceptedResponse
  >('/api/wealth/connections/simplefin/claim', payload);
}

export interface RegisterSnapTradeConnectionPayload {
  label: string;
  default_owner: OwnerRole;
}

export async function registerSnapTradeConnection(
  payload: RegisterSnapTradeConnectionPayload,
): Promise<{ connection: WealthConnectionRecord }> {
  return postJson<{ connection: WealthConnectionRecord }>(
    '/api/wealth/connections/snaptrade/register',
    payload,
  );
}

export interface CreateSnapTradePortalUrlPayload {
  custom_redirect?: string;
}

export async function createSnapTradePortalUrl(
  connectionId: number,
  payload: CreateSnapTradePortalUrlPayload = {},
): Promise<{ redirect_url: string }> {
  return postJson<{ redirect_url: string }>(
    `/api/wealth/connections/snaptrade/${encodeURIComponent(connectionId)}/portal`,
    payload,
  );
}

export interface DeleteWealthConnectionPayload {
  force_local_delete?: boolean;
}

export async function deleteWealthConnection(
  connectionId: number,
  payload: DeleteWealthConnectionPayload = {},
): Promise<{ deleted: boolean; upstream_deleted: boolean }> {
  return postJson<{ deleted: boolean; upstream_deleted: boolean }>(
    `/api/wealth/connections/${encodeURIComponent(connectionId)}/delete`,
    payload,
  );
}

export type LinkProviderAccountAction = 'link_existing' | 'create_new' | 'ignore';

export interface LinkWealthProviderAccountPayload {
  action: LinkProviderAccountAction;
  canonical_account_id?: number | null;
  confirm_merge?: boolean;
}

export async function linkWealthProviderAccount(
  providerAccountId: number,
  payload: LinkWealthProviderAccountPayload,
): Promise<{
  provider_account: WealthProviderAccountRecord;
  canonical_account: AccountRecord | null;
}> {
  return postJson<{
    provider_account: WealthProviderAccountRecord;
    canonical_account: AccountRecord | null;
  }>(`/api/wealth/provider-accounts/${encodeURIComponent(providerAccountId)}/link`, payload);
}

export interface TriggerWealthSyncPayload {
  connection_id?: number;
  async?: boolean;
}

export async function triggerWealthSync(
  payload: TriggerWealthSyncPayload = {},
): Promise<WealthSyncResult | WealthSyncAsyncAcceptedResponse> {
  return postJson<WealthSyncResult | WealthSyncAsyncAcceptedResponse>('/api/wealth/sync', payload);
}

export async function getWealthSyncStatus(
  jobId?: string | null,
): Promise<WealthSyncStatusResponse> {
  const qs = new URLSearchParams();
  if (jobId) qs.set('job_id', jobId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<WealthSyncStatusResponse>(`/api/wealth/sync/status${suffix}`);
}

export interface WealthProjectionQueryParams {
  owner?: WealthOwnerScope;
  include_half_joint?: boolean;
  deduct_cards_from_accessible?: boolean;
  horizon_years?: number;
  annual_net_paycheck_cents?: number | null;
  annual_retirement_contrib_cents?: number | null;
  rsu_price_multiplier_pct?: number | null;
  expected_annual_return_pct?: number | null;
  salary_growth_pct?: number | null;
  expense_mode?: WealthExpenseMode | null;
  monthly_expense_cents?: number | null;
}

export async function getWealthProjection(
  query: WealthProjectionQueryParams = {},
): Promise<WealthProjectionResponse> {
  const qs = new URLSearchParams();
  if (query.owner) qs.set('owner', query.owner);
  if (query.include_half_joint !== undefined) {
    qs.set('include_half_joint', query.include_half_joint ? '1' : '0');
  }
  if (query.deduct_cards_from_accessible !== undefined) {
    qs.set('deduct_cards_from_accessible', query.deduct_cards_from_accessible ? '1' : '0');
  }
  if (typeof query.horizon_years === 'number') {
    qs.set('horizon_years', String(query.horizon_years));
  }
  if (typeof query.annual_net_paycheck_cents === 'number') {
    qs.set('annual_net_paycheck_cents', String(query.annual_net_paycheck_cents));
  }
  if (typeof query.annual_retirement_contrib_cents === 'number') {
    qs.set('annual_retirement_contrib_cents', String(query.annual_retirement_contrib_cents));
  }
  if (typeof query.rsu_price_multiplier_pct === 'number') {
    qs.set('rsu_price_multiplier_pct', String(query.rsu_price_multiplier_pct));
  }
  if (typeof query.expected_annual_return_pct === 'number') {
    qs.set('expected_annual_return_pct', String(query.expected_annual_return_pct));
  }
  if (typeof query.salary_growth_pct === 'number') {
    qs.set('salary_growth_pct', String(query.salary_growth_pct));
  }
  if (query.expense_mode) {
    qs.set('expense_mode', query.expense_mode);
  }
  if (typeof query.monthly_expense_cents === 'number') {
    qs.set('monthly_expense_cents', String(query.monthly_expense_cents));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<WealthProjectionResponse>(`/api/wealth/projection${suffix}`);
}

// --- Spends & Actual Budget Rules ---

export interface SpendsOverviewQueryParams {
  owner?: WealthOwnerScope;
  include_half_joint?: boolean;
  period?: SpendPeriod;
}

export async function getSpendsOverview(
  query: SpendsOverviewQueryParams = {},
): Promise<SpendOverviewResponse> {
  const qs = new URLSearchParams();
  if (query.owner) qs.set('owner', query.owner);
  if (query.include_half_joint !== undefined) {
    qs.set('include_half_joint', query.include_half_joint ? '1' : '0');
  }
  if (query.period) qs.set('period', query.period);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<SpendOverviewResponse>(`/api/spends/overview${suffix}`);
}

export interface SpendsTransactionsQueryParams {
  owner?: WealthOwnerScope;
  include_half_joint?: boolean;
  period?: SpendPeriod;
  category_id?: number | 'uncategorized' | null;
  q?: string;
  limit?: number;
  offset?: number;
}

export async function getSpendsTransactions(
  query: SpendsTransactionsQueryParams = {},
): Promise<SpendTransactionsResponse> {
  const qs = new URLSearchParams();
  if (query.owner) qs.set('owner', query.owner);
  if (query.include_half_joint !== undefined) {
    qs.set('include_half_joint', query.include_half_joint ? '1' : '0');
  }
  if (query.period) qs.set('period', query.period);
  if (query.category_id === 'uncategorized') {
    qs.set('category_id', 'uncategorized');
  } else if (typeof query.category_id === 'number' && Number.isInteger(query.category_id)) {
    qs.set('category_id', String(query.category_id));
  }
  if (query.q !== undefined && query.q !== '') qs.set('q', query.q);
  if (typeof query.limit === 'number' && Number.isInteger(query.limit)) {
    qs.set('limit', String(query.limit));
  }
  if (typeof query.offset === 'number' && Number.isInteger(query.offset)) {
    qs.set('offset', String(query.offset));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<SpendTransactionsResponse>(`/api/spends/transactions${suffix}`);
}

export interface UpdateSpendTransactionCategoryPayload {
  category_id?: number | null;
  reset_to_auto?: boolean;
  create_rule?: { match_text: string } | null;
}

export async function updateSpendTransactionCategory(
  txId: number,
  payload: UpdateSpendTransactionCategoryPayload,
): Promise<SpendCategoryUpdateResponse> {
  return postJson<SpendCategoryUpdateResponse>(
    `/api/spends/transactions/${encodeURIComponent(txId)}/category`,
    payload,
  );
}

export async function getSpendCategories(): Promise<SpendCategoriesResponse> {
  return request<SpendCategoriesResponse>('/api/spends/categories');
}

export async function createSpendCategory(payload: {
  name: string;
  group_name?: string;
  color?: string;
}): Promise<{ category: SpendCategoryRecord }> {
  return postJson<{ category: SpendCategoryRecord }>('/api/spends/categories', payload);
}

export async function getSpendRules(): Promise<SpendRulesResponse> {
  return request<SpendRulesResponse>('/api/spends/rules');
}

export interface CreateSpendRulePayload {
  target_category_id: number;
  match_text?: string;
  conditions_op?: SpendRuleConditionsOp;
  conditions?: SpendRuleCondition[];
  priority?: number;
  enabled?: boolean;
  apply_now?: boolean;
}

export async function createSpendRule(payload: CreateSpendRulePayload): Promise<{
  rule: SpendCategorizationRuleRecord;
  recategorized: SpendRecategorizeResponse | null;
}> {
  return postJson<{
    rule: SpendCategorizationRuleRecord;
    recategorized: SpendRecategorizeResponse | null;
  }>('/api/spends/rules', payload);
}

export async function deleteSpendRule(ruleId: number): Promise<{ deleted: boolean }> {
  return postJson<{ deleted: boolean }>(
    `/api/spends/rules/${encodeURIComponent(ruleId)}/delete`,
    {},
  );
}

export async function recategorizeSpends(): Promise<SpendRecategorizeResponse> {
  return postJson<SpendRecategorizeResponse>('/api/spends/recategorize', {});
}

export async function getActualBudgetConfig(): Promise<ActualBudgetConfigResponse> {
  return request<ActualBudgetConfigResponse>('/api/spends/actual/config');
}

export interface SaveActualBudgetConfigPayload {
  label?: string;
  server_url: string;
  server_password?: string;
  budget_sync_id: string;
  encryption_password?: string | null;
  sync_now?: boolean;
}

export async function saveActualBudgetConfig(payload: SaveActualBudgetConfigPayload): Promise<{
  connection: ActualBudgetConnectionRecord;
  sync_result?: ActualBudgetSyncResponse;
}> {
  return postJson<{
    connection: ActualBudgetConnectionRecord;
    sync_result?: ActualBudgetSyncResponse;
  }>('/api/spends/actual/config', payload);
}

export async function syncActualBudgetRules(): Promise<ActualBudgetSyncResponse> {
  return postJson<ActualBudgetSyncResponse>('/api/spends/actual/sync', {});
}

export async function deleteActualBudgetConnection(): Promise<ActualBudgetDeleteResponse> {
  return postJson<ActualBudgetDeleteResponse>('/api/spends/actual/delete', {});
}
