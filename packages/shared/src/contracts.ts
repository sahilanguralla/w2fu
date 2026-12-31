// shared/contracts.ts — Type-only cross-module contract specifications for Phase 2 wave
// Subagents import types from shared/types.ts and src/types/db.ts, and implement the exact
// exported symbol names and signatures specified below so all modules integrate cleanly.

import type {
  AccountRecord,
  AmountScope,
  ArithmeticCheck,
  AutoFilingApplyResponse,
  AutoFilingPreviewItem,
  AutoFilingUndoResponse,
  ConfidenceStatus,
  DocumentDuplicatesResponse,
  DocumentPageRecord,
  DocumentRecord,
  DocumentUploadResponse,
  DomainWarning,
  ExtractionStatus,
  LabelMappingRecord,
  LineItemRecord,
  NextcloudConnectionStatus,
  OwnerRole,
  ParseAllResponse,
  ParseDocumentResponse,
  ParseStatus,
  PdfTable,
  ReconciliationStatus,
  StockHistoricalSeriesRecord,
  StockPeriodReturnRecord,
  StockQuoteRecord,
  SyncRunResult,
  TaxWrapper,
  WealthBucketScope,
  WealthConnectionRecord,
  WealthExpenseMode,
  WealthHoldingsResponse,
  WealthOwnerScope,
  WealthOverviewResponse,
  WealthPeriod,
  WealthProjectionResponse,
  WealthProviderAccountRecord,
  WealthSyncAsyncAcceptedResponse,
  WealthSyncJobRecord,
  WealthSyncResult,
  WealthTransactionsResponse,
} from './types.js';

export interface AppConfig {
  readonly databaseHost: string;
  readonly databasePort: number;
  readonly databaseName: string;
  readonly databaseUser: string;
  readonly databasePassword: string;
  readonly databaseDsn: string;
  readonly nextcloudUrl: string;
  readonly nextcloudUsername: string;
  readonly nextcloudAppPassword: string;
  readonly nextcloudTaxPath: string;
  readonly nextcloudSyncIntervalSeconds: number;
  readonly cacheDir: string;
  readonly listenHost: string;
  readonly listenPort: number;
  readonly sessionTtlHours: number;
  readonly secureCookies: boolean;
  readonly llmFallbackEnabled: boolean;
  readonly ollamaBaseUrl: string;
  readonly llmFallbackModel: string;
  readonly ollamaKeepAlive: string;
  readonly autoFileOnSync: boolean;
  readonly adminUsername: string | null;
  readonly adminPassword: string | null;
  readonly appOrigin: string;
  readonly stockPriceEnabled?: boolean;
  readonly autoMigrateOnStartup?: boolean;
  readonly wealthSyncEnabled?: boolean;
  readonly wealthEncryptionKey?: string | null;
  readonly simplefinAllowedHosts?: string[];
  readonly simplefinSyncIntervalSeconds?: number;
  readonly simplefinTimeoutMs?: number;
  readonly simplefinInitialLookbackDays?: number;
  readonly simplefinIncrementalLookbackDays?: number;
  readonly snaptradeClientId?: string | null;
  readonly snaptradeConsumerKey?: string | null;
  readonly snaptradeSyncIntervalSeconds?: number;
  readonly snaptradeBaseUrl?: string;
  readonly actualAllowHttp?: boolean;
  readonly actualAllowedHosts?: string[];
}

export interface StockPriceServicePort {
  readonly enabled: boolean;
  getCachedQuotes(tickers?: string[]): Promise<Record<string, StockQuoteRecord>>;
  fetchQuote(
    ticker: string,
    opts?: { date?: string | null; forceRefresh?: boolean },
  ): Promise<StockQuoteRecord>;
  refreshQuotes(
    tickers: string[],
    opts?: { forceRefresh?: boolean },
  ): Promise<{
    quotes: Record<string, StockQuoteRecord>;
    errors: { ticker: string; error: string }[];
  }>;
  getPeriodReturns?(
    tickers: string[],
    opts?: { forceRefresh?: boolean },
  ): Promise<Record<string, StockPeriodReturnRecord>>;
  getHistoricalSeries?(
    tickers: string[],
    opts?: { forceRefresh?: boolean },
  ): Promise<Record<string, StockHistoricalSeriesRecord>>;
}

export interface RemotePdfEntry {
  relativePath: string;
  fullPath: string;
  filename: string;
  etag: string;
  sizeBytes: number;
  taxYear: number | null;
  folderPath: string;
}

export interface NextcloudClientPort {
  readonly baseUrl?: string;
  readonly username: string;
  readonly taxPath: string;
  testConnection(): Promise<NextcloudConnectionStatus>;
  listPdfs(): Promise<RemotePdfEntry[]>;
  downloadPdf(fullPath: string): Promise<Buffer>;
  uploadPdf(
    relativeSubpath: string,
    data: Buffer | Uint8Array,
    opts?: { ifNoneMatch?: boolean },
  ): Promise<RemotePdfEntry>;
  movePdf(sourceFullPath: string, destRelativeSubpath: string): Promise<RemotePdfEntry>;
  deletePdf?(fullPath: string): Promise<{ deleted: boolean; alreadyMissing: boolean }>;
}

export interface PdfInspectionResult {
  sha256: string;
  sizeBytes: number;
  extractionStatus: ExtractionStatus;
  pageCount: number;
  textCharCount: number;
  pages: {
    page_number: number;
    raw_text: string;
    tables_json: PdfTable[];
  }[];
  errorMessage: string | null;
}

export interface SafePdfCachePort {
  resolvePath(cacheFilename: string): string;
  store(data: Buffer | Uint8Array): Promise<string>;
  read(cacheFilename: string): Promise<Buffer>;
  remove?(cacheFilename: string): Promise<void>;
}

export interface ParsedLineItem {
  pageNumber: number | null;
  category: string;
  label: string;
  rawLine: string;
  amountCents: number;
  owner: OwnerRole;
  jurisdiction: string;
  stateCode: string | null;
  taxableFed: boolean;
  taxableCa: boolean;
  taxableNy: boolean;
  taxableFica: boolean;
  amountScope: AmountScope;
  statementDate: string | null;
  payPeriodStart: string | null;
  payPeriodEnd: string | null;
  parserTier: string;
  confidenceStatus: ConfidenceStatus;
  explanation: string;
  sourceMetadata: Record<string, unknown>;
}

export interface ParsedRsuRelease {
  grantLabel: string;
  vestDate: string;
  settlementDate: string | null;
  grossShares: string;
  taxSharesSold: string;
  netShares: string;
  vestFmvCents: number | null;
  salePriceCents: number | null;
  grossProceedsCents: number;
  totalTaxesCents: number;
  pageNumber: number;
}

export interface ParsedDocumentResult {
  parserName: string;
  parserVersion: string;
  docCategory: string;
  docOwner: OwnerRole | null;
  taxYear: number | null;
  institution: string;
  accountLast4: string;
  planNumber: string;
  taxWrapper: TaxWrapper;
  confidence: number;
  parseStatus: ParseStatus;
  lineItems: ParsedLineItem[];
  rsuReleases: ParsedRsuRelease[];
  detectedStates: string[];
  metadata: Record<string, unknown>;
  warnings: DomainWarning[];
  arithmeticChecks: ArithmeticCheck[];
  suggestedFolderCategory: string;
  suggestedFilename: string | null;
}

export interface BaseParser {
  readonly name: string;
  readonly version: string;
  canParse(pages: DocumentPageRecord[], filename: string): number;
  parse(
    pages: DocumentPageRecord[],
    filename: string,
    opts?: { labelMappings?: LabelMappingRecord[] | null },
  ): ParsedDocumentResult;
}

export interface ReconciliationReport {
  statusUpdates: Map<number, [ReconciliationStatus, string]>;
  warnings: DomainWarning[];
  metrics: Record<string, unknown>;
}

export interface ParseServicePort {
  parseDocument(
    docId: string,
    opts?: { useLlm?: boolean; reconcileYear?: boolean },
  ): Promise<ParseDocumentResponse>;
  parseAllDocuments(opts?: {
    taxYear?: number | null;
    force?: boolean;
    useLlm?: boolean;
  }): Promise<ParseAllResponse>;
  reconcileYear(taxYear: number): Promise<ReconciliationReport>;
  detectDuplicateDocuments(opts?: { taxYear?: number | null }): Promise<DocumentDuplicatesResponse>;
}

export interface AutoFilerPort {
  previewMoves(docIds?: string[] | null): Promise<AutoFilingPreviewItem[]>;
  applyMoves(
    docIds?: string[] | null,
    opts?: { initiatedBy?: string },
  ): Promise<AutoFilingApplyResponse>;
  undoMove(moveId: number, opts?: { initiatedBy?: string }): Promise<AutoFilingUndoResponse>;
}

export interface SyncServicePort {
  syncFromNextcloud(trigger?: string): Promise<SyncRunResult>;
  uploadFromUi(
    filename: string,
    data: Buffer | Uint8Array,
    taxYear: number,
  ): Promise<DocumentUploadResponse>;
  reextractDocument(docId: string): Promise<DocumentRecord>;
  runBackgroundLoop(intervalSeconds: number, signal: AbortSignal): Promise<void>;
}

export interface AccountRegistryPort {
  resolveOrCreate(opts: {
    institution: string;
    accountLast4?: string;
    planNumber?: string;
    owner?: OwnerRole;
    taxWrapper?: TaxWrapper;
    label?: string;
  }): Promise<AccountRecord>;
}

export type ReconcileFn = (
  documents: DocumentRecord[],
  lineItems: LineItemRecord[],
  accountsById: Map<number, AccountRecord> | Record<number, AccountRecord>,
) => ReconciliationReport;

export interface WealthSyncServicePort {
  claimSimplefinToken(opts: {
    label: string;
    defaultOwner: OwnerRole;
    setupToken: string;
  }): Promise<{ connection: WealthConnectionRecord; syncResult: WealthSyncResult }>;
  claimSimplefinTokenAsync?(opts: {
    label: string;
    defaultOwner: OwnerRole;
    setupToken: string;
  }): Promise<{
    connection: WealthConnectionRecord;
    syncJob: WealthSyncAsyncAcceptedResponse;
  }>;
  registerSnaptradeUser(opts: {
    label: string;
    defaultOwner: OwnerRole;
  }): Promise<WealthConnectionRecord>;
  createSnaptradePortalUrl(
    connectionId: number,
    opts?: { customRedirect?: string },
  ): Promise<{ redirectUrl: string }>;
  deleteConnection(
    connectionId: number,
    opts?: { forceLocalDelete?: boolean },
  ): Promise<{ deleted: boolean; upstreamDeleted: boolean }>;
  linkProviderAccount(
    providerAccountId: number,
    opts: {
      action: 'link_existing' | 'create_new' | 'ignore';
      canonicalAccountId?: number | null;
      confirmMerge?: boolean;
    },
  ): Promise<{
    providerAccount: WealthProviderAccountRecord;
    canonicalAccount: AccountRecord | null;
  }>;
  syncAll(opts?: {
    connectionId?: number;
    trigger?: 'scheduled' | 'manual';
  }): Promise<WealthSyncResult>;
  startAsyncSync?(opts?: { connectionId?: number }): Promise<WealthSyncAsyncAcceptedResponse>;
  getSyncJobStatus?(jobId?: string | null): WealthSyncJobRecord | null;
  getActiveSyncJobCount?(): number;
  runBackgroundLoop(signal: AbortSignal): Promise<void>;
}

export interface WealthOverviewQuery {
  owner?: WealthOwnerScope;
  includeHalfJoint?: boolean;
  period?: WealthPeriod;
  wealthScope?: WealthBucketScope;
  deductCardsFromAccessible?: boolean;
  includeRsu?: boolean;
  includeTax?: boolean;
  taxYear?: number;
  accountId?: number | null;
}

export interface WealthHoldingsQuery {
  owner?: WealthOwnerScope;
  includeHalfJoint?: boolean;
  period?: WealthPeriod;
  wealthScope?: WealthBucketScope;
  deductCardsFromAccessible?: boolean;
  accountId?: number | null;
  sort?: string;
}

export interface WealthTransactionsQuery {
  owner?: WealthOwnerScope;
  includeHalfJoint?: boolean;
  period?: WealthPeriod;
  accountId?: number | null;
  q?: string;
  includeTransfers?: boolean;
  includeTrades?: boolean;
  limit?: number;
  offset?: number;
}

export interface WealthAnalyticsServicePort {
  getOverview(query?: WealthOverviewQuery): Promise<WealthOverviewResponse>;
  getHoldings(query?: WealthHoldingsQuery): Promise<WealthHoldingsResponse>;
  getTransactions(query?: WealthTransactionsQuery): Promise<WealthTransactionsResponse>;
}

export interface WealthProjectionQuery {
  owner?: WealthOwnerScope;
  includeHalfJoint?: boolean;
  deductCardsFromAccessible?: boolean;
  horizonYears?: number;
  annualNetPaycheckCents?: number | null;
  annualRetirementContribCents?: number | null;
  rsuPriceMultiplierPct?: number | null;
  expectedAnnualReturnPct?: number | null;
  salaryGrowthPct?: number | null;
  expenseMode?: WealthExpenseMode | null;
  monthlyExpenseCents?: number | null;
  asOfDate?: string;
}

export interface WealthProjectionServicePort {
  getProjection(query?: WealthProjectionQuery): Promise<WealthProjectionResponse>;
}
