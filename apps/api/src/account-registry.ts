import type {
  AccountRegistryPort,
  AccountRecord,
  HouseholdSettings,
  OwnerRole,
  TaxWrapper,
} from '@w2fu/shared';
import type { DatabasePort } from './types/db.js';
import { DEFAULT_HOUSEHOLD_SETTINGS, getOwnerDisplayMap } from './state-registry.js';

export const OWNER_DISPLAY_FOLDERS: Record<OwnerRole, string> = getOwnerDisplayMap(
  DEFAULT_HOUSEHOLD_SETTINGS,
);

export const DEFAULT_ASSUMPTIONS_BY_WRAPPER: Record<TaxWrapper, Record<string, unknown>> = {
  taxable: {
    qualified_div_pct: 0.0,
    us_treasury_interest_pct: 0.0,
    notes:
      'Conservative default: 100% ordinary & state-taxable until overridden or superseded by 1099.',
  },
  hsa: {
    qualified_div_pct: 0.0,
    us_treasury_interest_pct: 0.0,
    notes: 'HSA: excluded from Federal income, taxable in California (non-conformity).',
  },
  tax_deferred_401k_ira: {
    notes: 'Tax-deferred retirement account: excluded from current-year taxable income.',
  },
  roth: {
    notes: 'Roth account: qualified growth/distributions excluded from taxable income.',
  },
  '529': {
    notes: '529 education savings: excluded from current-year taxable income.',
  },
  credit_card: {
    notes: 'Credit card statement: non-taxable debt/purchase activity and IRS purchase rebates.',
  },
  real_estate: {
    notes: 'Real estate asset: non-taxable wealth account excluded from income reconciliation.',
  },
  loan_mortgage: {
    notes: 'Loan or mortgage liability: non-taxable debt excluded from income reconciliation.',
  },
  other_asset: {
    notes: 'Other non-taxable asset: excluded from current-year taxable income.',
  },
  other_liability: {
    notes: 'Other non-taxable liability: excluded from current-year taxable income.',
  },
};

const VALID_OWNERS = new Set<OwnerRole>(['user', 'spouse', 'joint']);
const VALID_WRAPPERS = new Set<TaxWrapper>([
  'taxable',
  'hsa',
  'tax_deferred_401k_ira',
  'roth',
  '529',
  'credit_card',
  'real_estate',
  'loan_mortgage',
  'other_asset',
  'other_liability',
]);

const GENERIC_OWNER_LABELS = new Set([
  'primary',
  'spouse',
  'user',
  'partner',
  'joint',
  'self',
  'me',
  'owner',
  'household',
  'individual',
  'account',
]);

function extractDisplayNameTokens(rawDisplayName: unknown): { full: string; parts: string[] } {
  if (typeof rawDisplayName !== 'string') {
    return { full: '', parts: [] };
  }
  const full = rawDisplayName.trim().toLowerCase();
  if (!full || GENERIC_OWNER_LABELS.has(full)) {
    return { full: '', parts: [] };
  }
  const parts = full
    .split(/[^a-z0-9]+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 3 && !GENERIC_OWNER_LABELS.has(p));
  return { full, parts };
}

/**
 * Infer household owner ('user', 'spouse', or 'joint') from configured keywords
 * and unambiguous display-name tokens.
 */
export function inferOwnerFromText(
  text: string,
  ownerSettings?: HouseholdSettings | Record<string, unknown> | null,
): OwnerRole | null {
  const lowered = (text || '').toLowerCase();
  if (!lowered) {
    return null;
  }

  let ownersCfg: Record<string, unknown>;
  if (ownerSettings && typeof ownerSettings === 'object' && !Array.isArray(ownerSettings)) {
    const rec = ownerSettings as Record<string, unknown>;
    if ('owners' in rec && rec.owners && typeof rec.owners === 'object') {
      ownersCfg = rec.owners as Record<string, unknown>;
    } else {
      ownersCfg = rec;
    }
  } else {
    ownersCfg = DEFAULT_HOUSEHOLD_SETTINGS.owners;
  }

  const getRoleEntry = (role: OwnerRole): Record<string, unknown> | null => {
    const entry = ownersCfg[role];
    return entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)
      : null;
  };

  // Precompute display_name tokens for user & spouse so shared surnames (e.g. "Smith")
  // are never treated as unambiguous single-individual identifiers.
  const userNameInfo = extractDisplayNameTokens(getRoleEntry('user')?.display_name);
  const spouseNameInfo = extractDisplayNameTokens(getRoleEntry('spouse')?.display_name);
  const userPartSet = new Set(userNameInfo.parts);
  const spousePartSet = new Set(spouseNameInfo.parts);

  const matchesKeyword = (kw: string): boolean => {
    const clean = kw.trim().toLowerCase();
    if (!clean) return false;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = /^[a-z0-9]/.test(clean) ? '\\b' : '';
    const suffix = /[a-z0-9]$/.test(clean) ? '\\b' : '';
    return new RegExp(`${prefix}${escaped}${suffix}`).test(lowered);
  };

  const matches = (role: OwnerRole): boolean => {
    const entry = getRoleEntry(role);
    if (!entry) {
      return false;
    }
    const candidates: string[] = [];
    const { keywords } = entry;
    if (Array.isArray(keywords)) {
      for (const kw of keywords) {
        if (typeof kw === 'string' && kw.trim()) {
          candidates.push(kw);
        }
      }
    }
    if (role === 'user') {
      if (userNameInfo.full) candidates.push(userNameInfo.full);
      for (const part of userNameInfo.parts) {
        if (!spousePartSet.has(part)) {
          candidates.push(part);
        }
      }
    } else if (role === 'spouse') {
      if (spouseNameInfo.full) candidates.push(spouseNameInfo.full);
      for (const part of spouseNameInfo.parts) {
        if (!userPartSet.has(part)) {
          candidates.push(part);
        }
      }
    }
    return candidates.some((kw) => matchesKeyword(kw));
  };

  const hasUser = matches('user');
  const hasSpouse = matches('spouse');
  const hasJoint =
    matches('joint') ||
    lowered.includes('co-owners') ||
    lowered.includes('joint with right of survivorship');

  if (hasUser && hasSpouse) {
    return 'joint';
  }
  if (hasJoint && hasUser === hasSpouse) {
    return 'joint';
  }
  if (hasUser) {
    return 'user';
  }
  if (hasSpouse) {
    return 'spouse';
  }
  return null;
}

/**
 * Resolves parsed PDF statements to persistent Postgres account wrappers.
 */
export class AccountRegistry implements AccountRegistryPort {
  private readonly db: DatabasePort;

  constructor(db: DatabasePort) {
    this.db = db;
  }

  async resolveOrCreate(opts: {
    institution: string;
    accountLast4?: string;
    planNumber?: string;
    owner?: OwnerRole;
    taxWrapper?: TaxWrapper;
    label?: string;
  }): Promise<AccountRecord> {
    const cleanInst = (opts.institution || 'Unknown Institution').trim();
    const cleanLast4 = (opts.accountLast4 || '').trim();
    const cleanPlan = (opts.planNumber || '').trim();
    const resolvedOwner: OwnerRole =
      opts.owner && VALID_OWNERS.has(opts.owner) ? opts.owner : 'joint';
    const resolvedWrapper: TaxWrapper =
      opts.taxWrapper && VALID_WRAPPERS.has(opts.taxWrapper) ? opts.taxWrapper : 'taxable';
    let resolvedLabel = (opts.label || '').trim();
    if (!resolvedLabel) {
      const suffix = cleanLast4 ? ` (****${cleanLast4})` : '';
      resolvedLabel = `${cleanInst}${suffix}`;
    }

    const assumptions = { ...(DEFAULT_ASSUMPTIONS_BY_WRAPPER[resolvedWrapper] ?? {}) };

    // Prevent PDF import duplicates when one document includes a plan_number (e.g. "1JU")
    // and another statement for the exact same institution + last4 + owner omits it.
    if (cleanLast4) {
      const activeAccounts = await this.db.listAccounts({ activeOnly: true });
      const cleanInstLower = cleanInst.toLowerCase();
      const sameIdentity = activeAccounts.filter(
        (acc) =>
          acc.institution.trim().toLowerCase() === cleanInstLower &&
          acc.account_last4 === cleanLast4 &&
          acc.owner === resolvedOwner &&
          (acc.disambiguator ?? '') === '',
      );
      const exactPlan = sameIdentity.find((acc) => acc.plan_number === cleanPlan);
      if (exactPlan) {
        return exactPlan;
      }
      if (!cleanPlan && sameIdentity.length > 0) {
        // Incoming PDF omitted plan_number; reuse the existing active account for this last4.
        return sameIdentity.sort((a, b) => a.id - b.id)[0]!;
      }
      if (cleanPlan) {
        const blankPlan = sameIdentity.find((acc) => acc.plan_number === '');
        if (blankPlan) {
          return blankPlan;
        }
      }
    }

    return this.db.upsertAccount({
      institution: cleanInst,
      account_label: resolvedLabel,
      account_last4: cleanLast4,
      owner: resolvedOwner,
      tax_wrapper: resolvedWrapper,
      plan_number: cleanPlan,
      assumptions_json: assumptions,
      is_active: true,
    });
  }
}
