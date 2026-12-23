import type { TaxBracketPair, TaxConfig } from '@w2fu/shared';
import { ONE, ZERO, parseRate } from './decimal.js';

const CENTS_FIELDS = [
  'fed_std_deduction_cents',
  'fed_niit_threshold_cents',
  'fed_addl_medicare_threshold_cents',
  'oasdi_wage_base_cents',
  'ca_std_deduction_cents',
  'ca_mental_health_threshold_cents',
  'ca_personal_exemption_credit_cents',
  'ca_exemption_phaseout_agi_cents',
  'ca_exemption_reduction_per_step_cents',
  'ca_exemption_step_cents',
  'ca_high_income_safe_harbor_agi_cents',
  'ny_std_deduction_cents',
  'ny_recapture_agi_threshold_cents',
] as const;

const POSITIVE_CENTS_FIELDS: ReadonlySet<string> = new Set(['ca_exemption_step_cents']);

const RATE_FIELDS = [
  'fed_niit_rate',
  'fed_addl_medicare_rate',
  'oasdi_rate',
  'medicare_rate',
  'ca_mental_health_rate',
  'ca_sdi_rate',
] as const;

const OPTIONAL_RATE_FIELDS = [
  'fed_underpayment_penalty_rate',
  'ca_underpayment_penalty_rate',
  'ny_underpayment_penalty_rate',
  'default_state_underpayment_penalty_rate',
] as const;

const BRACKET_FIELDS = [
  'fed_ordinary_brackets',
  'fed_ltcg_brackets',
  'ca_brackets',
  'ny_brackets',
] as const;

const WEIGHT_FIELDS = [
  'fed_quarterly_weights',
  'ca_quarterly_weights',
  'ny_quarterly_weights',
] as const;

const SHARED_BASE = {
  filing_status: 'mfj',
  fed_niit_threshold_cents: 25000000,
  fed_niit_rate: '0.038',
  fed_addl_medicare_threshold_cents: 25000000,
  fed_addl_medicare_rate: '0.009',
  oasdi_rate: '0.062',
  medicare_rate: '0.0145',
  fed_quarterly_weights: ['0.25', '0.25', '0.25', '0.25'] as [string, string, string, string],
  ca_mental_health_threshold_cents: 100000000,
  ca_mental_health_rate: '0.01',
  ca_exemption_reduction_per_step_cents: 1200,
  ca_exemption_step_cents: 250000,
  ca_high_income_safe_harbor_agi_cents: 100000000,
  ca_quarterly_weights: ['0.30', '0.40', '0.00', '0.30'] as [string, string, string, string],
  ny_recapture_agi_threshold_cents: 10765000,
  ny_quarterly_weights: ['0.25', '0.25', '0.25', '0.25'] as [string, string, string, string],
  fed_underpayment_penalty_rate: '0.07',
  ca_underpayment_penalty_rate: '0.07',
  ny_underpayment_penalty_rate: '0.075',
  default_state_underpayment_penalty_rate: '0.07',
  derived_from_year: null,
  uncertain_fields: [] as string[],
};

const OFFICIAL_YEAR_CONFIGS: Record<number, TaxConfig> = {
  2025: {
    ...SHARED_BASE,
    tax_year: 2025,
    fed_std_deduction_cents: 3150000,
    fed_ordinary_brackets: [
      [2385000, '0.10'],
      [9695000, '0.12'],
      [20670000, '0.22'],
      [39460000, '0.24'],
      [50105000, '0.32'],
      [75160000, '0.35'],
      [null, '0.37'],
    ],
    fed_ltcg_brackets: [
      [9670000, '0.00'],
      [60005000, '0.15'],
      [null, '0.20'],
    ],
    oasdi_wage_base_cents: 17610000,
    ca_std_deduction_cents: 1141200,
    ca_brackets: [
      [2215800, '0.01'],
      [5252800, '0.02'],
      [8290400, '0.04'],
      [11508400, '0.06'],
      [14544800, '0.08'],
      [74295800, '0.093'],
      [89154200, '0.103'],
      [148590600, '0.113'],
      [null, '0.123'],
    ],
    ca_personal_exemption_credit_cents: 30600,
    ca_exemption_phaseout_agi_cents: 50441100,
    ca_sdi_rate: '0.012',
    ny_std_deduction_cents: 1605000,
    ny_brackets: [
      [1715000, '0.040'],
      [2360000, '0.045'],
      [2790000, '0.0525'],
      [16155000, '0.055'],
      [32320000, '0.060'],
      [215535000, '0.0685'],
      [500000000, '0.0965'],
      [2500000000, '0.103'],
      [null, '0.109'],
    ],
  },
  2026: {
    ...SHARED_BASE,
    tax_year: 2026,
    fed_std_deduction_cents: 3220000,
    fed_ordinary_brackets: [
      [2480000, '0.10'],
      [10080000, '0.12'],
      [21140000, '0.22'],
      [40355000, '0.24'],
      [51245000, '0.32'],
      [76870000, '0.35'],
      [null, '0.37'],
    ],
    fed_ltcg_brackets: [
      [9890000, '0.00'],
      [61370000, '0.15'],
      [null, '0.20'],
    ],
    oasdi_wage_base_cents: 18450000,
    ca_std_deduction_cents: 1180000,
    ca_brackets: [
      [2291200, '0.01'],
      [5431400, '0.02'],
      [8572200, '0.04'],
      [11899600, '0.06'],
      [15039400, '0.08'],
      [76821800, '0.093'],
      [92185400, '0.103'],
      [153642600, '0.113'],
      [null, '0.123'],
    ],
    ca_personal_exemption_credit_cents: 31600,
    ca_exemption_phaseout_agi_cents: 52156100,
    uncertain_fields: ['ca_exemption_phaseout_agi_cents'],
    ca_sdi_rate: '0.013',
    ny_std_deduction_cents: 1605000,
    ny_brackets: [
      [1715000, '0.039'],
      [2360000, '0.044'],
      [2790000, '0.0515'],
      [16155000, '0.054'],
      [32320000, '0.059'],
      [215535000, '0.0685'],
      [500000000, '0.0965'],
      [2500000000, '0.103'],
      [null, '0.109'],
    ],
  },
};

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function validateBrackets(brackets: unknown, fieldName: string): void {
  if (!Array.isArray(brackets) || brackets.length === 0) {
    throw new Error(`${fieldName} must be a non-empty list of (limit, rate) pairs`);
  }
  let prevLimit = 0;
  const lastIdx = brackets.length - 1;
  for (let idx = 0; idx < brackets.length; idx++) {
    const entry = brackets[idx] as unknown;
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new Error(`${fieldName}[${idx}] must be a (limit, rate) pair`);
    }
    const [limit, rate] = entry as [unknown, unknown];
    parseRate(rate, `${fieldName}[${idx}].rate`);
    if (idx === lastIdx) {
      if (limit !== null) {
        throw new Error(`${fieldName} must end with a null upper-limit bracket`);
      }
    } else {
      if (!isInt(limit) || limit <= 0) {
        throw new Error(
          `${fieldName}[${idx}] limit must be a positive integer, got ${String(limit)}`,
        );
      }
      if (limit <= prevLimit) {
        throw new Error(
          `${fieldName}[${idx}] limit ${limit} must be strictly greater than ${prevLimit}`,
        );
      }
      prevLimit = limit;
    }
  }
}

/**
 * Return a deep copy of the official MFJ tax config for 2025, 2026, or derived 2027+.
 */
export function getDefaultTaxConfig(taxYear: number): TaxConfig {
  if (!isInt(taxYear)) {
    throw new Error(`tax_year must be an integer, got ${String(taxYear)}`);
  }
  if (taxYear < 2025) {
    throw new Error(`Unsupported tax year ${taxYear}: only 2025+ is supported`);
  }
  const official = OFFICIAL_YEAR_CONFIGS[taxYear];
  if (official) {
    return structuredClone(official);
  }
  const base2026 = OFFICIAL_YEAR_CONFIGS[2026]!;
  const derived = structuredClone(base2026);
  derived.tax_year = taxYear;
  derived.derived_from_year = 2026;
  derived.derived_note =
    `Tax year ${taxYear} tables are derived from 2026 official MFJ tables; ` +
    'review and override once IRS, CA FTB, and NY DTF publish official inflation adjustments.';
  return derived;
}

/**
 * Validate all integer-cent fields, monotonic brackets, rates, and quarterly weights.
 */
export function validateTaxConfig(config: unknown): TaxConfig {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Tax config must be an object');
  }
  const rec = config as Record<string, unknown>;

  for (const fieldName of CENTS_FIELDS) {
    if (!(fieldName in rec)) {
      throw new Error(`Missing required tax config field: ${fieldName}`);
    }
    const val = rec[fieldName];
    if (!isInt(val) || val < 0) {
      throw new Error(`${fieldName} must be a non-negative integer in cents, got ${String(val)}`);
    }
    if (POSITIVE_CENTS_FIELDS.has(fieldName) && val <= 0) {
      throw new Error(`${fieldName} must be strictly positive, got ${String(val)}`);
    }
  }

  for (const fieldName of RATE_FIELDS) {
    if (!(fieldName in rec)) {
      throw new Error(`Missing required tax config field: ${fieldName}`);
    }
    parseRate(rec[fieldName], fieldName);
  }

  for (const fieldName of OPTIONAL_RATE_FIELDS) {
    if (fieldName in rec && rec[fieldName] !== undefined && rec[fieldName] !== null) {
      parseRate(rec[fieldName], fieldName);
    }
  }

  for (const fieldName of BRACKET_FIELDS) {
    if (!(fieldName in rec)) {
      throw new Error(`Missing required tax config field: ${fieldName}`);
    }
    validateBrackets(rec[fieldName], fieldName);
  }

  for (const fieldName of WEIGHT_FIELDS) {
    if (!(fieldName in rec)) {
      throw new Error(`Missing required tax config field: ${fieldName}`);
    }
    const weights = rec[fieldName];
    if (!Array.isArray(weights) || weights.length !== 4) {
      throw new Error(`${fieldName} must contain exactly 4 quarterly weights`);
    }
    let total = ZERO;
    for (let i = 0; i < 4; i++) {
      total = total.plus(parseRate(weights[i], `${fieldName}[${i}]`));
    }
    if (!total.equals(ONE)) {
      throw new Error(`${fieldName} must sum to 1.00, got ${total.toString()}`);
    }
  }

  return config as TaxConfig;
}

export type { TaxBracketPair, TaxConfig };
