import type {
  ConfidenceStatus,
  ExtractionStatus,
  ParseStatus,
  ReconciliationStatus,
} from '../../shared/types';

export interface BadgeInfo {
  label: string;
  className: string;
}

const EXTRACTION_BADGES: Record<string, BadgeInfo> = {
  extracted: { label: 'Extracted', className: 'badge badge-extracted' },
  scanned_no_text: { label: 'Scanned (No Text)', className: 'badge badge-scanned' },
  encrypted_pdf: { label: 'Encrypted PDF', className: 'badge badge-encrypted' },
  error: { label: 'Error', className: 'badge badge-error' },
  pending: { label: 'Pending', className: 'badge' },
};

export function getExtractionBadge(
  status: ExtractionStatus | string | null | undefined,
): BadgeInfo {
  if (status && EXTRACTION_BADGES[status]) {
    return EXTRACTION_BADGES[status];
  }
  return { label: status || 'unknown', className: 'badge' };
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || Number.isNaN(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatTimestamp(value: string | number | Date | null | undefined): string {
  if (!value) {
    return 'Never';
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return String(value);
  }
  return parsed.toLocaleString([], {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function buildTaxYearOptions(currentValue?: number | null): number[] {
  const currentYear = new Date().getFullYear();
  const maxYear = Math.min(2099, Math.max(currentYear + 1, 2027));
  const years: number[] = [];
  for (let y = maxYear; y >= 2018; y -= 1) {
    years.push(y);
  }
  if (
    typeof currentValue === 'number' &&
    currentValue >= 2000 &&
    currentValue <= 2099 &&
    !years.includes(currentValue)
  ) {
    years.push(currentValue);
    years.sort((a, b) => b - a);
  }
  return years;
}

export function buildTaxEngineYearOptions(currentValue?: number | null): number[] {
  return buildTaxYearOptions(currentValue).filter((year) => year >= 2025);
}

export interface FormatCurrencyOptions {
  showSign?: boolean;
}

export function formatCurrency(
  cents: number | string | null | undefined,
  { showSign = false }: FormatCurrencyOptions = {},
): string {
  if (cents === null || cents === undefined || Number.isNaN(Number(cents))) {
    return '$0.00';
  }
  const num = Number(cents) / 100;
  const absFormatted = Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (num < 0) {
    return `-$${absFormatted}`;
  }
  if (showSign && num > 0) {
    return `+$${absFormatted}`;
  }
  return `$${absFormatted}`;
}

export function formatDollarsInput(cents: number | string | null | undefined): string {
  if (cents === null || cents === undefined || Number.isNaN(Number(cents))) {
    return '0.00';
  }
  return (Number(cents) / 100).toFixed(2);
}

export function parseDollarsToCents(value: string | number | null | undefined): number {
  const cleaned = String(value ?? '')
    .replaceAll('$', '')
    .replaceAll(',', '')
    .trim();
  if (!cleaned) {
    return 0;
  }
  const num = Number(cleaned);
  if (Number.isNaN(num) || !Number.isFinite(num)) {
    return 0;
  }
  return Math.round(num * 100);
}

export interface FormatPercentOptions {
  digits?: number;
  isFraction?: boolean;
}

export function formatPercent(
  value: number | string | null | undefined,
  { digits = 2, isFraction = false }: FormatPercentOptions = {},
): string {
  const num = Number(value);
  if (Number.isNaN(num)) {
    return '0%';
  }
  const pct = isFraction ? num * 100 : num;
  return `${pct.toFixed(digits)}%`;
}

const CONFIDENCE_BADGES: Record<string, BadgeInfo> = {
  confirmed: { label: 'Confirmed', className: 'badge badge-extracted' },
  verified: { label: 'Verified', className: 'badge badge-extracted' },
  parsed: { label: 'Parsed', className: 'badge badge-extracted' },
  needs_confirmation: { label: 'Needs Confirmation', className: 'badge badge-scanned' },
  overridden: { label: 'Overridden', className: 'badge badge-info' },
  manual_override: { label: 'Override', className: 'badge badge-info' },
  excluded: { label: 'Excluded', className: 'badge badge-muted' },
  pending: { label: 'Pending', className: 'badge' },
  unparsed: { label: 'Unparsed', className: 'badge' },
  unmatched: { label: 'Unmatched', className: 'badge badge-scanned' },
  unreadable_scan: { label: 'Unreadable Scan', className: 'badge badge-error' },
  error: { label: 'Parse Error', className: 'badge badge-error' },
};

export function getConfidenceBadge(
  status: ConfidenceStatus | ParseStatus | string | null | undefined,
): BadgeInfo {
  if (status && CONFIDENCE_BADGES[status]) {
    return CONFIDENCE_BADGES[status];
  }
  return { label: status || 'pending', className: 'badge' };
}

const RECONCILIATION_BADGES: Record<string, BadgeInfo> = {
  active: { label: 'Active', className: 'badge badge-extracted' },
  superseded_by_w2: { label: 'Superseded (W-2)', className: 'badge badge-muted' },
  superseded_by_1099: { label: 'Superseded (1099)', className: 'badge badge-muted' },
  superseded_by_newer_ytd: { label: 'Superseded (YTD)', className: 'badge badge-muted' },
  matched_rsu_dedup: { label: 'RSU Deduped', className: 'badge badge-muted' },
  excluded_wrapper: { label: 'Excluded Wrapper', className: 'badge badge-encrypted' },
  excluded_user: { label: 'Excluded (User)', className: 'badge badge-muted' },
  superseded: { label: 'Superseded', className: 'badge badge-muted' },
  duplicate: { label: 'Duplicate', className: 'badge badge-muted' },
  wash_sale_adjusted: { label: 'Wash-Sale / Basis Adjusted', className: 'badge badge-info' },
};

export function getReconciliationBadge(
  status: ReconciliationStatus | string | null | undefined,
): BadgeInfo {
  if (status && RECONCILIATION_BADGES[status]) {
    return RECONCILIATION_BADGES[status];
  }
  return { label: status || 'active', className: 'badge' };
}
