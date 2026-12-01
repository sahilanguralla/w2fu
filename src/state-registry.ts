import type {
  CustomStateBracket,
  CustomStateConfig,
  FilingStatus,
  HouseholdSettings,
  HouseholdStateSettings,
  OwnerProfile,
  OwnerRole,
  StateCatalogEntry,
  StateResolution,
  StateRole,
} from '../shared/types.js';
import { Decimal } from './decimal.js';

export interface GenericStateTaxDollarsResult {
  state_code: string;
  state_name: string;
  has_income_tax: boolean;
  engine_type: string;
  needs_configuration: boolean;
  agi: number;
  standard_deduction: number;
  taxable_income: number;
  income_tax: number;
  sdi_tax: number;
  total_tax: number;
  effective_rate: number;
  marginal_rate: number;
  notes: string;
}

function roundHalfEven(value: number, digits: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const dec = new Decimal(value).toDecimalPlaces(digits, Decimal.ROUND_HALF_EVEN);
  const num = Number(dec.toFixed(digits));
  return Object.is(num, -0) ? 0 : num;
}

export const STATE_CATALOG: Record<string, StateCatalogEntry> = {
  AL: {
    code: 'AL',
    name: 'Alabama',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.05,
    default_std_deduction_single: 3000.0,
    default_std_deduction_mfj: 8500.0,
  },
  AK: {
    code: 'AK',
    name: 'Alaska',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  AZ: {
    code: 'AZ',
    name: 'Arizona',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.025,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  AR: {
    code: 'AR',
    name: 'Arkansas',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.039,
    default_std_deduction_single: 2470.0,
    default_std_deduction_mfj: 4940.0,
  },
  CA: {
    code: 'CA',
    name: 'California',
    has_income_tax: true,
    engine: 'built_in',
    default_flat_rate: 0.093,
    default_std_deduction_single: 5706.0,
    default_std_deduction_mfj: 11412.0,
    supports_sdi: true,
  },
  CO: {
    code: 'CO',
    name: 'Colorado',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.044,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  CT: {
    code: 'CT',
    name: 'Connecticut',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.05,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  DE: {
    code: 'DE',
    name: 'Delaware',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.055,
    default_std_deduction_single: 3250.0,
    default_std_deduction_mfj: 6500.0,
  },
  DC: {
    code: 'DC',
    name: 'District of Columbia',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.065,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  FL: {
    code: 'FL',
    name: 'Florida',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  GA: {
    code: 'GA',
    name: 'Georgia',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.0519,
    default_std_deduction_single: 12000.0,
    default_std_deduction_mfj: 24000.0,
  },
  HI: {
    code: 'HI',
    name: 'Hawaii',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.072,
    default_std_deduction_single: 4400.0,
    default_std_deduction_mfj: 8800.0,
  },
  ID: {
    code: 'ID',
    name: 'Idaho',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.05695,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  IL: {
    code: 'IL',
    name: 'Illinois',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.0495,
    default_std_deduction_single: 2850.0,
    default_std_deduction_mfj: 5700.0,
  },
  IN: {
    code: 'IN',
    name: 'Indiana',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.03,
    default_std_deduction_single: 1000.0,
    default_std_deduction_mfj: 2000.0,
  },
  IA: {
    code: 'IA',
    name: 'Iowa',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.038,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  KS: {
    code: 'KS',
    name: 'Kansas',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.052,
    default_std_deduction_single: 3605.0,
    default_std_deduction_mfj: 8240.0,
  },
  KY: {
    code: 'KY',
    name: 'Kentucky',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.04,
    default_std_deduction_single: 3270.0,
    default_std_deduction_mfj: 6540.0,
  },
  LA: {
    code: 'LA',
    name: 'Louisiana',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.03,
    default_std_deduction_single: 12500.0,
    default_std_deduction_mfj: 25000.0,
  },
  ME: {
    code: 'ME',
    name: 'Maine',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.058,
    default_std_deduction_single: 15000.0,
    default_std_deduction_mfj: 30000.0,
  },
  MD: {
    code: 'MD',
    name: 'Maryland',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.05,
    default_std_deduction_single: 2700.0,
    default_std_deduction_mfj: 5450.0,
  },
  MA: {
    code: 'MA',
    name: 'Massachusetts',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.05,
    default_std_deduction_single: 4400.0,
    default_std_deduction_mfj: 8800.0,
  },
  MI: {
    code: 'MI',
    name: 'Michigan',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.0425,
    default_std_deduction_single: 5800.0,
    default_std_deduction_mfj: 11600.0,
  },
  MN: {
    code: 'MN',
    name: 'Minnesota',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.068,
    default_std_deduction_single: 14950.0,
    default_std_deduction_mfj: 29900.0,
  },
  MS: {
    code: 'MS',
    name: 'Mississippi',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.044,
    default_std_deduction_single: 2300.0,
    default_std_deduction_mfj: 4600.0,
  },
  MO: {
    code: 'MO',
    name: 'Missouri',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.047,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  MT: {
    code: 'MT',
    name: 'Montana',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.052,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  NE: {
    code: 'NE',
    name: 'Nebraska',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.052,
    default_std_deduction_single: 8600.0,
    default_std_deduction_mfj: 17200.0,
  },
  NV: {
    code: 'NV',
    name: 'Nevada',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  NH: {
    code: 'NH',
    name: 'New Hampshire',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  NJ: {
    code: 'NJ',
    name: 'New Jersey',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.055,
    default_std_deduction_single: 1000.0,
    default_std_deduction_mfj: 2000.0,
  },
  NM: {
    code: 'NM',
    name: 'New Mexico',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.049,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  NY: {
    code: 'NY',
    name: 'New York',
    has_income_tax: true,
    engine: 'built_in',
    default_flat_rate: 0.06,
    default_std_deduction_single: 8000.0,
    default_std_deduction_mfj: 16050.0,
  },
  NC: {
    code: 'NC',
    name: 'North Carolina',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.0425,
    default_std_deduction_single: 12750.0,
    default_std_deduction_mfj: 25500.0,
  },
  ND: {
    code: 'ND',
    name: 'North Dakota',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.02,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  OH: {
    code: 'OH',
    name: 'Ohio',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.035,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  OK: {
    code: 'OK',
    name: 'Oklahoma',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.0475,
    default_std_deduction_single: 6350.0,
    default_std_deduction_mfj: 12700.0,
  },
  OR: {
    code: 'OR',
    name: 'Oregon',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.0875,
    default_std_deduction_single: 2835.0,
    default_std_deduction_mfj: 5670.0,
  },
  PA: {
    code: 'PA',
    name: 'Pennsylvania',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.0307,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  RI: {
    code: 'RI',
    name: 'Rhode Island',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.0475,
    default_std_deduction_single: 10900.0,
    default_std_deduction_mfj: 21800.0,
  },
  SC: {
    code: 'SC',
    name: 'South Carolina',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.06,
    default_std_deduction_single: 15750.0,
    default_std_deduction_mfj: 31500.0,
  },
  SD: {
    code: 'SD',
    name: 'South Dakota',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  TN: {
    code: 'TN',
    name: 'Tennessee',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  TX: {
    code: 'TX',
    name: 'Texas',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  UT: {
    code: 'UT',
    name: 'Utah',
    has_income_tax: true,
    engine: 'flat',
    default_flat_rate: 0.0455,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  VT: {
    code: 'VT',
    name: 'Vermont',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.066,
    default_std_deduction_single: 7500.0,
    default_std_deduction_mfj: 15000.0,
  },
  VA: {
    code: 'VA',
    name: 'Virginia',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.0575,
    default_std_deduction_single: 8500.0,
    default_std_deduction_mfj: 17000.0,
  },
  WA: {
    code: 'WA',
    name: 'Washington',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
  WV: {
    code: 'WV',
    name: 'West Virginia',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.0482,
    default_std_deduction_single: 2000.0,
    default_std_deduction_mfj: 4000.0,
  },
  WI: {
    code: 'WI',
    name: 'Wisconsin',
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.053,
    default_std_deduction_single: 13560.0,
    default_std_deduction_mfj: 25110.0,
  },
  WY: {
    code: 'WY',
    name: 'Wyoming',
    has_income_tax: false,
    engine: 'no_income_tax',
    default_flat_rate: 0.0,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  },
};

export const ALL_STATE_CODES: readonly string[] = Object.freeze(Object.keys(STATE_CATALOG).sort());

export const NO_INCOME_TAX_STATES: ReadonlySet<string> = new Set(
  Object.entries(STATE_CATALOG)
    .filter(([, info]) => !info.has_income_tax)
    .map(([code]) => code),
);

export const BUILT_IN_STATE_ENGINES: ReadonlySet<string> = new Set(['CA', 'NY']);

export const VALID_FILING_STATUSES: ReadonlySet<FilingStatus> = new Set([
  'mfj',
  'single',
  'mfs',
  'hoh',
]);

const NAME_TO_CODE: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(STATE_CATALOG).map(([code, info]) => [info.name.toLowerCase(), code]),
  ),
  new_york: 'NY',
  california: 'CA',
  district_of_columbia: 'DC',
  'd.c.': 'DC',
  'washington dc': 'DC',
};

export const HOUSEHOLD_SETTINGS_KEY = 'household_settings';

export const DEFAULT_HOUSEHOLD_SETTINGS: HouseholdSettings = {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseFiniteFloat(value: unknown): number | null {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Normalize a state code or state name to its 2-letter uppercase code, or null.
 */
export function normalizeStateCode(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const cleaned = value.trim();
  if (!cleaned) {
    return null;
  }
  const upper = cleaned.toUpperCase();
  if (
    upper === 'FED' ||
    upper === 'FEDERAL' ||
    upper === 'US' ||
    upper === 'USA' ||
    upper === 'ALL'
  ) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(STATE_CATALOG, upper)) {
    return upper;
  }
  return NAME_TO_CODE[cleaned.toLowerCase()] ?? null;
}

/**
 * Map legacy ('california', 'new_york') or 2-letter jurisdiction to state code.
 */
export function jurisdictionToStateCode(jurisdiction: string | null | undefined): string | null {
  return normalizeStateCode(jurisdiction);
}

/**
 * Return legacy jurisdiction slug for CA/NY or uppercase 2-letter code.
 */
export function legacyKeyForState(stateCode: string): string {
  const code = normalizeStateCode(stateCode) ?? stateCode.toUpperCase();
  if (code === 'CA') return 'california';
  if (code === 'NY') return 'new_york';
  return code;
}

export function stateName(stateCode: string): string {
  const code = normalizeStateCode(stateCode) ?? stateCode.toUpperCase();
  const info = STATE_CATALOG[code];
  return info ? info.name : code;
}

export function isNoTaxState(stateCode: string): boolean {
  const code = normalizeStateCode(stateCode) ?? stateCode.toUpperCase();
  return NO_INCOME_TAX_STATES.has(code);
}

/**
 * Return {'user': ..., 'spouse': ..., 'joint': ...} display names.
 */
export function getOwnerDisplayMap(
  settings?: HouseholdSettings | Record<string, unknown> | null,
): Record<OwnerRole, string> {
  const norm = normalizeHouseholdSettings(settings);
  return {
    user: String(norm.owners.user.display_name),
    spouse: String(norm.owners.spouse.display_name),
    joint: String(norm.owners.joint.display_name),
  };
}

function cleanText(value: unknown, maxLen = 64): string {
  if (typeof value !== 'string') {
    return '';
  }
  let cleaned = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 0x7f) {
      cleaned += ch;
    }
  }
  return cleaned.trim().slice(0, maxLen);
}

/**
 * Validate and normalize a custom flat-rate or progressive bracket configuration.
 */
export function validateCustomStateConfig(raw: unknown, stateCode: string): CustomStateConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`Custom config for ${stateCode} must be an object`);
  }

  const rateMode = String(raw['rate_mode'] ?? 'default')
    .trim()
    .toLowerCase();
  if (rateMode !== 'default' && rateMode !== 'flat' && rateMode !== 'brackets') {
    throw new Error(`Invalid rate_mode for ${stateCode}`);
  }

  const out: CustomStateConfig = { rate_mode: rateMode };

  const rawStdDed = raw['standard_deduction'];
  if (
    'standard_deduction' in raw &&
    rawStdDed !== null &&
    rawStdDed !== undefined &&
    rawStdDed !== ''
  ) {
    const ded = parseFiniteFloat(rawStdDed);
    if (ded === null) {
      throw new Error(`Invalid standard_deduction for ${stateCode}`);
    }
    if (ded < 0 || ded > 500_000) {
      throw new Error(`standard_deduction out of range for ${stateCode}`);
    }
    out.standard_deduction = roundHalfEven(ded, 2);
  }

  if (rateMode === 'flat') {
    const rawFlat = raw['flat_rate'] ?? 0.0;
    const flatRate = parseFiniteFloat(rawFlat);
    if (flatRate === null) {
      throw new Error(`Invalid flat_rate for ${stateCode}`);
    }
    if (flatRate < 0.0 || flatRate > 0.25) {
      throw new Error(`flat_rate for ${stateCode} must be between 0 and 0.25`);
    }
    out.flat_rate = roundHalfEven(flatRate, 6);
  }

  if (rateMode === 'brackets') {
    const rawBrackets = raw['brackets'];
    if (!Array.isArray(rawBrackets) || rawBrackets.length === 0) {
      throw new Error(`brackets must be a non-empty array for ${stateCode}`);
    }
    if (rawBrackets.length > 20) {
      throw new Error(`Too many brackets for ${stateCode}`);
    }
    const normalizedBrackets: CustomStateBracket[] = [];
    let prevUpTo = -1.0;
    for (let idx = 0; idx < rawBrackets.length; idx += 1) {
      const item = rawBrackets[idx];
      if (!isPlainObject(item)) {
        throw new Error(`Bracket entry for ${stateCode} must be an object`);
      }
      const rate = parseFiniteFloat(item['rate'] ?? 0.0);
      if (rate === null) {
        throw new Error(`Invalid bracket rate for ${stateCode}`);
      }
      if (rate < 0.0 || rate > 0.25) {
        throw new Error(`Bracket rate for ${stateCode} must be between 0 and 0.25`);
      }
      const rawUpTo = item['up_to'];
      let upTo: number | null;
      if (rawUpTo === null || rawUpTo === undefined || rawUpTo === '') {
        upTo = null;
        if (idx !== rawBrackets.length - 1) {
          throw new Error(`Only the final bracket for ${stateCode} may have up_to = null`);
        }
      } else {
        const parsedUpTo = parseFiniteFloat(rawUpTo);
        if (parsedUpTo === null) {
          throw new Error(`Invalid bracket upper bound for ${stateCode}`);
        }
        if (parsedUpTo <= 0 || parsedUpTo <= prevUpTo) {
          throw new Error(`Bracket thresholds for ${stateCode} must be strictly increasing`);
        }
        upTo = parsedUpTo;
        prevUpTo = upTo;
      }
      normalizedBrackets.push({ up_to: upTo, rate: roundHalfEven(rate, 6) });
    }
    out.brackets = normalizedBrackets;
  }

  const rawSdiRate = raw['sdi_rate'];
  if ('sdi_rate' in raw && rawSdiRate !== null && rawSdiRate !== undefined && rawSdiRate !== '') {
    const sdiRate = parseFiniteFloat(rawSdiRate);
    if (sdiRate === null) {
      throw new Error(`Invalid sdi_rate for ${stateCode}`);
    }
    if (sdiRate < 0.0 || sdiRate > 0.05) {
      throw new Error(`sdi_rate for ${stateCode} must be between 0 and 0.05`);
    }
    out.sdi_rate = roundHalfEven(sdiRate, 6);
  }

  const rawSdiCap = raw['sdi_wage_cap'];
  if ('sdi_wage_cap' in raw && rawSdiCap !== null && rawSdiCap !== undefined && rawSdiCap !== '') {
    const cap = parseFiniteFloat(rawSdiCap);
    if (cap === null) {
      throw new Error(`Invalid sdi_wage_cap for ${stateCode}`);
    }
    if (cap < 0 || cap > 10_000_000) {
      throw new Error(`sdi_wage_cap out of range for ${stateCode}`);
    }
    out.sdi_wage_cap = roundHalfEven(cap, 2);
  }

  return out;
}

/**
 * Strictly validate household and state configuration submitted via API.
 */
export function validateHouseholdSettingsPayload(payload: unknown): HouseholdSettings {
  if (!isPlainObject(payload)) {
    throw new Error('Settings payload must be a JSON object');
  }

  const defaults = DEFAULT_HOUSEHOLD_SETTINGS;

  const rawOwners = payload['owners'] ?? defaults.owners;
  if (!isPlainObject(rawOwners)) {
    throw new Error('owners must be an object');
  }

  const defaultNames: Record<OwnerRole, string> = {
    user: 'Primary',
    spouse: 'Spouse',
    joint: 'Joint',
  };
  const ownersOut = {} as Record<OwnerRole, OwnerProfile>;
  for (const key of ['user', 'spouse', 'joint'] as const) {
    const entry = rawOwners[key] ?? defaults.owners[key];
    if (!isPlainObject(entry)) {
      throw new Error(`owners.${key} must be an object`);
    }
    let displayName = cleanText(entry['display_name'] || defaultNames[key], 48);
    if (!displayName) {
      displayName = defaultNames[key];
    }
    const rawKw = entry['keywords'];
    const keywords: string[] = [];
    if (rawKw !== undefined && rawKw !== null) {
      if (!Array.isArray(rawKw)) {
        throw new Error(`owners.${key}.keywords must be an array`);
      }
      const seenKw = new Set<string>();
      for (const kw of rawKw.slice(0, 20)) {
        const cleanKw = cleanText(kw, 64).toLowerCase();
        if (cleanKw && !seenKw.has(cleanKw)) {
          seenKw.add(cleanKw);
          keywords.push(cleanKw);
        }
      }
    }
    ownersOut[key] = { display_name: displayName, keywords };
  }

  const filingStatusRaw = String(payload['filing_status'] || defaults.filing_status)
    .trim()
    .toLowerCase();
  if (!VALID_FILING_STATUSES.has(filingStatusRaw as FilingStatus)) {
    throw new Error(`Invalid filing_status: ${JSON.stringify(filingStatusRaw)}`);
  }
  const filingStatus = filingStatusRaw as FilingStatus;

  const rawState = payload['state_settings'] ?? defaults.state_settings;
  if (!isPlainObject(rawState)) {
    throw new Error('state_settings must be an object');
  }

  const modeRaw = String(rawState['mode'] || 'auto')
    .trim()
    .toLowerCase();
  if (modeRaw !== 'auto' && modeRaw !== 'custom') {
    throw new Error("state_settings.mode must be 'auto' or 'custom'");
  }
  const mode = modeRaw as 'auto' | 'custom';

  const rawRes = rawState['resident_state'];
  let residentState: string | null;
  if (rawRes === null || rawRes === undefined || rawRes === '') {
    residentState = null;
  } else {
    residentState = normalizeStateCode(rawRes);
    if (residentState === null) {
      throw new Error(`Unknown resident_state: ${JSON.stringify(rawRes)}`);
    }
  }

  const rawNonRes = rawState['non_resident_states'];
  const nonResidentStates: string[] = [];
  if (rawNonRes !== undefined && rawNonRes !== null) {
    if (!Array.isArray(rawNonRes)) {
      throw new Error('state_settings.non_resident_states must be an array');
    }
    const seenNr = new Set<string>();
    for (const entry of rawNonRes) {
      const code = normalizeStateCode(entry);
      if (code === null) {
        throw new Error(`Unknown state code in non_resident_states: ${JSON.stringify(entry)}`);
      }
      if (code !== residentState && !seenNr.has(code)) {
        seenNr.add(code);
        nonResidentStates.push(code);
      }
    }
  }

  const rawCustom = rawState['custom_state_configs'];
  const customStateConfigs: Record<string, CustomStateConfig> = {};
  if (rawCustom !== undefined && rawCustom !== null) {
    if (!isPlainObject(rawCustom)) {
      throw new Error('state_settings.custom_state_configs must be an object');
    }
    for (const [rawCode, cfg] of Object.entries(rawCustom)) {
      const code = normalizeStateCode(rawCode);
      if (code === null) {
        throw new Error(`Unknown state code in custom_state_configs: ${JSON.stringify(rawCode)}`);
      }
      customStateConfigs[code] = validateCustomStateConfig(cfg, code);
    }
  }

  let nextcloudTaxRoot = cleanText(payload['nextcloud_tax_root'] || '/Taxes', 120) || '/Taxes';
  if (!nextcloudTaxRoot.startsWith('/')) {
    nextcloudTaxRoot = `/${nextcloudTaxRoot}`;
  }

  return {
    owners: ownersOut,
    filing_status: filingStatus,
    state_settings: {
      mode,
      resident_state: residentState,
      non_resident_states: nonResidentStates,
      custom_state_configs: customStateConfigs,
    },
    nextcloud_tax_root: nextcloudTaxRoot,
  };
}

/**
 * Normalize persisted or partial household settings with safe fallbacks.
 */
export function normalizeHouseholdSettings(raw: unknown): HouseholdSettings {
  if (!isPlainObject(raw)) {
    return validateHouseholdSettingsPayload(DEFAULT_HOUSEHOLD_SETTINGS);
  }
  try {
    return validateHouseholdSettingsPayload(raw);
  } catch {
    return validateHouseholdSettingsPayload(DEFAULT_HOUSEHOLD_SETTINGS);
  }
}

/**
 * Determine which US states should be evaluated and shown in UI/tables.
 */
export function resolveActiveStates(opts: {
  detectedStates: Iterable<string>;
  stateSettings?: HouseholdStateSettings | Record<string, unknown> | null;
}): StateResolution {
  const normSettings = normalizeHouseholdSettings(
    isPlainObject(opts.stateSettings) ? { state_settings: opts.stateSettings } : null,
  ).state_settings;

  const mode = normSettings.mode;
  const residentState = normSettings.resident_state;
  const configuredNonRes = normSettings.non_resident_states.filter((c) => c !== residentState);

  const detectedSet = new Set<string>();
  for (const entry of opts.detectedStates) {
    const code = normalizeStateCode(entry);
    if (code !== null) {
      detectedSet.add(code);
    }
  }
  const detectedSorted = Array.from(detectedSet).sort();

  const active: string[] = [];
  if (residentState) {
    active.push(residentState);
  }

  if (mode === 'auto') {
    for (const code of detectedSorted) {
      if (!active.includes(code)) {
        active.push(code);
      }
    }
    for (const code of configuredNonRes) {
      if (!active.includes(code)) {
        active.push(code);
      }
    }
  } else {
    for (const code of configuredNonRes) {
      if (!active.includes(code)) {
        active.push(code);
      }
    }
  }

  const roles: Record<string, StateRole> = {};
  for (const code of active) {
    roles[code] = code === residentState ? 'resident' : 'non_resident';
  }

  let effectiveResident = residentState;
  if (effectiveResident === null && active.length === 1) {
    effectiveResident = active[0]!;
    roles[effectiveResident] = 'resident';
  }

  return {
    mode,
    resident_state: residentState,
    effective_resident_state: effectiveResident,
    non_resident_states: configuredNonRes,
    detected_states: detectedSorted,
    active_states: active,
    roles,
  };
}

/**
 * Compute tax for no-income-tax states, flat-tax states, or custom bracket states.
 */
export function computeGenericStateTax(
  stateAgi: number,
  filingStatus: string,
  stateCode: string,
  customConfig?: CustomStateConfig | Record<string, unknown> | null,
  opts?: { sdiWages?: number },
): GenericStateTaxDollarsResult {
  const code = normalizeStateCode(stateCode) ?? stateCode.toUpperCase();
  const info: StateCatalogEntry = STATE_CATALOG[code] ?? {
    code,
    name: code,
    has_income_tax: true,
    engine: 'custom',
    default_flat_rate: 0.05,
    default_std_deduction_single: 0.0,
    default_std_deduction_mfj: 0.0,
  };
  const agi = Math.max(0.0, Number(stateAgi));

  if (!info.has_income_tax) {
    return {
      state_code: code,
      state_name: info.name,
      has_income_tax: false,
      engine_type: 'no_income_tax',
      needs_configuration: false,
      agi: roundHalfEven(agi, 2),
      standard_deduction: 0.0,
      taxable_income: 0.0,
      income_tax: 0.0,
      sdi_tax: 0.0,
      total_tax: 0.0,
      effective_rate: 0.0,
      marginal_rate: 0.0,
      notes: `${info.name} levies no state individual income tax.`,
    };
  }

  const cfg = isPlainObject(customConfig) ? customConfig : {};
  const isMfj = filingStatus === 'mfj';
  const defaultDed = Number(
    isMfj ? info.default_std_deduction_mfj : info.default_std_deduction_single,
  );
  const stdDed =
    'standard_deduction' in cfg &&
    cfg['standard_deduction'] !== undefined &&
    cfg['standard_deduction'] !== null
      ? Number(cfg['standard_deduction'])
      : defaultDed;
  const taxable = Math.max(0.0, agi - stdDed);
  const rateMode = String(cfg['rate_mode'] ?? 'default').toLowerCase();

  let marginalRate = 0.0;
  let incomeTax = 0.0;
  let needsConfiguration = false;
  let engineType: string;
  let notes: string;

  const rawBrackets = cfg['brackets'];
  if (rateMode === 'brackets' && Array.isArray(rawBrackets) && rawBrackets.length > 0) {
    let prev = 0.0;
    for (const b of rawBrackets) {
      if (!isPlainObject(b)) continue;
      const rate = Number(b['rate'] ?? 0.0);
      const upper = b['up_to'];
      if (taxable <= prev) {
        break;
      }
      if (upper === null || upper === undefined) {
        incomeTax += (taxable - prev) * rate;
        marginalRate = rate;
        break;
      }
      const upperVal = Number(upper);
      const span = Math.min(taxable, upperVal) - prev;
      if (span > 0) {
        incomeTax += span * rate;
        marginalRate = rate;
      }
      prev = upperVal;
    }
    engineType = 'custom_brackets';
    notes = `${info.name} custom progressive brackets`;
  } else {
    let flatRate: number;
    if (rateMode === 'flat') {
      flatRate = Number(cfg['flat_rate'] ?? 0.0);
      engineType = 'custom_flat';
      notes = `${info.name} custom flat rate (${(flatRate * 100).toFixed(2)}%)`;
    } else {
      flatRate = Number(info.default_flat_rate ?? 0.05);
      if (info.engine === 'flat') {
        engineType = 'flat_rate';
        notes = `${info.name} default flat rate (${(flatRate * 100).toFixed(2)}%)`;
      } else {
        engineType = 'generic_estimate';
        needsConfiguration = true;
        notes =
          `${info.name} uses a ${(flatRate * 100).toFixed(2)}% placeholder rate — ` +
          'configure flat rate or custom brackets in Settings';
      }
    }
    incomeTax = taxable * flatRate;
    marginalRate = taxable > 0 ? flatRate : 0.0;
  }

  const sdiRate = Number(cfg['sdi_rate'] || 0.0);
  const sdiCap = cfg['sdi_wage_cap'];
  let sdiBase = Math.max(0.0, Number(opts?.sdiWages || agi));
  if (sdiCap !== undefined && sdiCap !== null) {
    sdiBase = Math.min(sdiBase, Number(sdiCap));
  }
  const sdiTax = sdiRate > 0 ? roundHalfEven(sdiBase * sdiRate, 2) : 0.0;

  const incomeTaxR = roundHalfEven(incomeTax, 2);
  const totalTaxR = roundHalfEven(incomeTaxR + sdiTax, 2);
  const effRate = agi > 0 ? roundHalfEven(totalTaxR / agi, 4) : 0.0;

  return {
    state_code: code,
    state_name: info.name,
    has_income_tax: true,
    engine_type: engineType,
    needs_configuration: needsConfiguration,
    agi: roundHalfEven(agi, 2),
    standard_deduction: roundHalfEven(stdDed, 2),
    taxable_income: roundHalfEven(taxable, 2),
    income_tax: incomeTaxR,
    sdi_tax: sdiTax,
    total_tax: totalTaxR,
    effective_rate: effRate,
    marginal_rate: roundHalfEven(marginalRate, 6),
    notes,
  };
}
