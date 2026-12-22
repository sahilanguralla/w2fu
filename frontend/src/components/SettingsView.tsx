import React, { useCallback, useEffect, useState } from 'react';
import type {
  AccountRecord,
  CustomStateConfig,
  FilingStatus,
  LabelMappingRecord,
  OwnerRole,
  PriorYearReturnRecord,
  StateCatalogEntry,
  TaxBracketPair,
  TaxConfig,
  TaxWrapper,
  UiTheme,
} from '../../../shared/types';
import {
  createAccount,
  getErrorMessage,
  getHouseholdSettings,
  getPriorYearReturn,
  getTaxConfig,
  listAccounts,
  listLabelMappings,
  type OwnerLabels,
  saveLabelMapping,
  savePriorYearReturn,
  saveTaxConfig,
  updateAccount,
  updateHouseholdSettings,
} from '../api';
import { formatCurrency, formatDollarsInput, parseDollarsToCents } from '../formatters';
import { loadSavedTheme, saveAndApplyTheme, UI_THEMES } from '../theme';

const OWNER_OPTIONS: Array<{ value: OwnerRole; label: string }> = [
  { value: 'user', label: 'Primary (user)' },
  { value: 'spouse', label: 'Spouse (spouse)' },
  { value: 'joint', label: 'Joint' },
];

const WRAPPER_OPTIONS: Array<{ value: TaxWrapper; label: string }> = [
  { value: 'taxable', label: 'Taxable' },
  { value: 'hsa', label: 'HSA (Fed-Exempt / CA-Taxable)' },
  { value: 'tax_deferred_401k_ira', label: '401(k) / IRA (Tax-Deferred)' },
  { value: 'roth', label: 'Roth' },
  { value: '529', label: '529' },
  { value: 'credit_card', label: 'Credit Card' },
];

const WRAPPER_LABELS: Record<string, string> = Object.fromEntries(
  WRAPPER_OPTIONS.map((opt) => [opt.value, opt.label]),
);

const OWNER_LABELS: Record<string, string> = Object.fromEntries(
  OWNER_OPTIONS.map((opt) => [opt.value, opt.label]),
);

const COMMON_CATEGORIES = [
  'w2_box1_wages',
  'taxable_wages_fed',
  'taxable_wages_ca',
  'taxable_wages_ny',
  'taxable_wages_oasdi',
  'taxable_wages_medicare',
  'wage_regular',
  'wage_imputed',
  'rsu_income',
  'rsu_withholding_total',
  'interest_taxable',
  'interest_us_treasury',
  'interest_tax_exempt',
  'exempt_interest_dividend',
  'dividend_ordinary',
  'dividend_qualified',
  'cap_gain_short_term',
  'cap_gain_long_term',
  'withholding_fed',
  'withholding_fed_extra',
  'withholding_ca',
  'withholding_ny',
  'withholding_oasdi',
  'withholding_medicare',
  'withholding_casdi',
  'pretax_401k',
  'pretax_hsa',
  'pretax_sec125',
  'pretax_commuter',
  'employer_benefit_nontaxable',
  'foreign_tax_paid',
  'other_income_misc',
];

type SettingsSectionId = 'household' | 'accounts' | 'prior' | 'config' | 'mappings';

const SECTION_TABS: Array<{ id: SettingsSectionId; label: string }> = [
  { id: 'household', label: 'Household & States' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'prior', label: 'Prior-Year Return' },
  { id: 'config', label: 'Tax Brackets & Rules' },
  { id: 'mappings', label: 'Label Mappings' },
];

interface NewAccountDraft {
  institution: string;
  account_label: string;
  account_last4: string;
  owner: OwnerRole;
  tax_wrapper: TaxWrapper;
  plan_number: string;
  notes: string;
}

const INITIAL_NEW_ACCOUNT: NewAccountDraft = {
  institution: '',
  account_label: '',
  account_last4: '',
  owner: 'joint',
  tax_wrapper: 'taxable',
  plan_number: '',
  notes: '',
};

interface MappingFormState {
  institution: string;
  raw_label: string;
  mapped_category: string;
  taxable_fed: boolean;
  taxable_ca: boolean;
  taxable_ny: boolean;
  taxable_fica: boolean;
  explanation: string;
}

const INITIAL_MAPPING_FORM: MappingFormState = {
  institution: '',
  raw_label: '',
  mapped_category: '',
  taxable_fed: true,
  taxable_ca: true,
  taxable_ny: false,
  taxable_fica: false,
  explanation: '',
};

type ExtendedAccount = AccountRecord & {
  account_name?: string;
  account_number_last4?: string;
  account_mask?: string;
  notes?: string;
};

type ExtendedTaxConfig = TaxConfig & {
  oasdi_wage_cap_cents?: number;
  ca_high_income_safe_harbor_threshold_cents?: number;
  is_uncertain_metadata?: boolean;
};

type ExtendedLabelMapping = LabelMappingRecord & {
  category?: string;
};

interface HouseholdFormState {
  userDisplayName: string;
  userKeywords: string;
  spouseDisplayName: string;
  spouseKeywords: string;
  jointDisplayName: string;
  jointKeywords: string;
  filingStatus: FilingStatus;
  nextcloudTaxRoot: string;
  mode: 'auto' | 'custom';
  residentState: string;
  nonResidentStates: string[];
  customStateConfigs: Record<string, CustomStateConfig>;
}

interface PriorFormState {
  filing_status: string;
  fed_agi: string;
  fed_total_tax: string;
  ca_agi_cents: number;
  ca_total_tax: string;
  ny_agi_cents: number;
  ny_total_tax: string;
  fed_cap_loss_carryforward: string;
  ca_cap_loss_carryforward: string;
  confirmed: boolean;
  notes: string;
}

interface TaxConfigFormState {
  fed_std_deduction: string;
  ca_std_deduction: string;
  ny_std_deduction: string;
  oasdi_wage_cap: string;
  ca_sdi_rate: string;
  safe_harbor_high_income_pct: string;
  prior_year_high_income_agi: string;
  ca_high_income_safe_harbor_threshold: string;
  ca_mental_health_threshold: string;
  ca_exemption_phaseout_agi: string;
}

interface BannerState {
  type: 'error' | 'success' | 'warning' | 'info';
  text: string;
}

function resolveEffectiveTaxYear(taxYear: number | string | null | undefined): number {
  const num = Number(taxYear);
  if (Number.isInteger(num) && num >= 2001 && num <= 2099) {
    return num;
  }
  return 2026;
}

function buildPriorYearOptions(defaultPriorYear: number): number[] {
  const base = [2027, 2026, 2025, 2024, 2023, 2022];
  if (!base.includes(defaultPriorYear)) {
    base.push(defaultPriorYear);
  }
  return base.sort((a, b) => b - a);
}

function buildConfigYearOptions(effectiveTaxYear: number): number[] {
  const base = [2025, 2026, 2027];
  if (effectiveTaxYear >= 2025 && effectiveTaxYear <= 2099 && !base.includes(effectiveTaxYear)) {
    base.push(effectiveTaxYear);
  }
  return base.sort((a, b) => a - b);
}

function buildPriorFormState(row: PriorYearReturnRecord | null): PriorFormState {
  return {
    filing_status: row?.filing_status || 'mfj',
    fed_agi: formatDollarsInput(row?.fed_agi_cents ?? 0),
    fed_total_tax: formatDollarsInput(row?.fed_total_tax_cents ?? 0),
    ca_agi_cents: row?.ca_agi_cents ?? 0,
    ca_total_tax: formatDollarsInput(row?.ca_total_tax_cents ?? 0),
    ny_agi_cents: row?.ny_agi_cents ?? 0,
    ny_total_tax: formatDollarsInput(row?.ny_total_tax_cents ?? 0),
    fed_cap_loss_carryforward: formatDollarsInput(row?.fed_cap_loss_carryforward_cents ?? 0),
    ca_cap_loss_carryforward: formatDollarsInput(row?.ca_cap_loss_carryforward_cents ?? 0),
    confirmed: Boolean(row?.confirmed),
    notes: row?.notes || '',
  };
}

function buildTaxConfigFormState(cfg: ExtendedTaxConfig | null): TaxConfigFormState | null {
  if (!cfg) {
    return null;
  }
  return {
    fed_std_deduction: formatDollarsInput(cfg.fed_std_deduction_cents ?? 0),
    ca_std_deduction: formatDollarsInput(cfg.ca_std_deduction_cents ?? 0),
    ny_std_deduction: formatDollarsInput(cfg.ny_std_deduction_cents ?? 0),
    oasdi_wage_cap: formatDollarsInput(cfg.oasdi_wage_base_cents ?? cfg.oasdi_wage_cap_cents ?? 0),
    ca_sdi_rate: String(cfg.ca_sdi_rate ?? '0.013'),
    safe_harbor_high_income_pct: String(cfg.safe_harbor_high_income_pct ?? '1.10'),
    prior_year_high_income_agi: formatDollarsInput(
      cfg.prior_year_high_income_agi_cents ?? 15000000,
    ),
    ca_high_income_safe_harbor_threshold: formatDollarsInput(
      cfg.ca_high_income_safe_harbor_agi_cents ??
        cfg.ca_high_income_safe_harbor_threshold_cents ??
        100000000,
    ),
    ca_mental_health_threshold: formatDollarsInput(
      cfg.ca_mental_health_threshold_cents ?? 100000000,
    ),
    ca_exemption_phaseout_agi: formatDollarsInput(cfg.ca_exemption_phaseout_agi_cents ?? 0),
  };
}

function isValidNonNegativeDollarString(value: string): boolean {
  const cleaned = String(value ?? '')
    .replaceAll('$', '')
    .replaceAll(',', '')
    .trim();
  if (!cleaned) {
    return false;
  }
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0;
}

function parseNonNegativeRate(value: string): string | null {
  const num = Number(String(value ?? '').trim());
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    return null;
  }
  return String(value).trim();
}

function formatRatePercent(rateValue: string | number | null | undefined): string {
  const num = Number(rateValue);
  if (!Number.isFinite(num)) {
    return String(rateValue ?? '');
  }
  return `${(num * 100).toFixed(2).replace(/\.?0+$/, '')}%`;
}

function getAccountName(acct: ExtendedAccount): string {
  return acct.account_label || acct.account_name || '';
}

function getAccountMaskDisplay(acct: ExtendedAccount): string {
  const last4 = acct.account_last4 || acct.account_number_last4 || acct.account_mask || '';
  if (!last4) {
    return '—';
  }
  return last4.startsWith('*') ? last4 : `****${last4}`;
}

function getAccountNotes(acct: ExtendedAccount): string {
  const rawNotes = acct.notes ?? acct.assumptions_json?.notes;
  return typeof rawNotes === 'string' ? rawNotes : '';
}

interface DollarInputFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  hint?: string;
  badge?: string | null;
}

function DollarInputField({
  id,
  label,
  value,
  onChange,
  disabled,
  hint,
  badge,
}: DollarInputFieldProps) {
  return (
    <div className="field-group">
      <label className="field-label" htmlFor={id}>
        {label} {badge ? <span className="badge badge-scanned">{badge}</span> : null}
      </label>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        className="text-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
      />
      {hint ? <span className="field-hint">{hint}</span> : null}
    </div>
  );
}

function BracketScheduleCard({
  title,
  brackets,
}: {
  title: string;
  brackets?: TaxBracketPair[] | null;
}) {
  const list = Array.isArray(brackets) ? brackets : [];
  let prevUpper = 0;

  return (
    <div className="table-card">
      <div className="table-card-header">{title}</div>
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th>Taxable Income Band</th>
              <th>Marginal Rate</th>
            </tr>
          </thead>
          <tbody>
            {list.length === 0 ? (
              <tr>
                <td colSpan={2}>No brackets configured.</td>
              </tr>
            ) : (
              list.map((entry, idx) => {
                const upper = Array.isArray(entry) ? entry[0] : null;
                const rate = Array.isArray(entry) ? entry[1] : null;
                const rangeLabel =
                  upper === null || upper === undefined
                    ? `Over ${formatCurrency(prevUpper)}`
                    : `${formatCurrency(prevUpper)} – ${formatCurrency(upper)}`;
                if (typeof upper === 'number') {
                  prevUpper = upper;
                }
                return (
                  <tr key={`${title}-${idx}`}>
                    <td>{rangeLabel}</td>
                    <td className="mono-value">{formatRatePercent(rate)}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export interface SettingsViewProps {
  taxYear?: number;
  ownerLabels?: OwnerLabels;
  onConfigChanged?: () => void;
}

export default function SettingsView({
  taxYear,
  ownerLabels: propOwnerLabels,
  onConfigChanged,
}: SettingsViewProps) {
  const effectiveTaxYear = resolveEffectiveTaxYear(taxYear);
  const defaultPriorYear = effectiveTaxYear - 1;

  const [activeSection, setActiveSection] = useState<SettingsSectionId>('household');
  const [activeTheme, setActiveTheme] = useState<UiTheme>(() => loadSavedTheme());
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [mappingEditorOpen, setMappingEditorOpen] = useState(false);

  // 0. Household & Multi-State state
  const [householdForm, setHouseholdForm] = useState<HouseholdFormState>({
    userDisplayName: propOwnerLabels?.user || 'Primary',
    userKeywords: '',
    spouseDisplayName: propOwnerLabels?.spouse || 'Spouse',
    spouseKeywords: '',
    jointDisplayName: propOwnerLabels?.joint || 'Joint',
    jointKeywords: 'joint',
    filingStatus: 'mfj',
    nextcloudTaxRoot: '/Taxes',
    mode: 'auto',
    residentState: '',
    nonResidentStates: [],
    customStateConfigs: {},
  });
  const [stateCatalog, setStateCatalog] = useState<StateCatalogEntry[]>([]);
  const [detectedStates, setDetectedStates] = useState<string[]>([]);
  const [activeStates, setActiveStates] = useState<string[]>([]);
  const [nonResidentAddCode, setNonResidentAddCode] = useState('');
  const [customStateCode, setCustomStateCode] = useState('');
  const [customStateDisclosureOpen, setCustomStateDisclosureOpen] = useState(false);
  const [loadingHousehold, setLoadingHousehold] = useState(true);
  const [savingHousehold, setSavingHousehold] = useState(false);

  // 1. Account Registry state
  const [accounts, setAccounts] = useState<ExtendedAccount[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [newAccount, setNewAccount] = useState<NewAccountDraft>(INITIAL_NEW_ACCOUNT);
  const [creatingAccount, setCreatingAccount] = useState(false);
  const [editingAccountId, setEditingAccountId] = useState<number | null>(null);
  const [editAccountForm, setEditAccountForm] = useState<{
    account_label: string;
    owner: OwnerRole;
    tax_wrapper: TaxWrapper;
    notes: string;
  }>({
    account_label: '',
    owner: 'joint',
    tax_wrapper: 'taxable',
    notes: '',
  });
  const [savingAccountId, setSavingAccountId] = useState<number | null>(null);

  // 2. Prior-Year Return state
  const [priorYear, setPriorYear] = useState(defaultPriorYear);
  const [priorForm, setPriorForm] = useState<PriorFormState>(() => buildPriorFormState(null));
  const [loadingPrior, setLoadingPrior] = useState(true);
  const [savingPrior, setSavingPrior] = useState(false);

  // 3. Tax Config state
  const [cfgYear, setCfgYear] = useState(effectiveTaxYear >= 2025 ? effectiveTaxYear : 2026);
  const [rawTaxConfig, setRawTaxConfig] = useState<ExtendedTaxConfig | null>(null);
  const [isDefaultTaxConfig, setIsDefaultTaxConfig] = useState(true);
  const [taxConfigForm, setTaxConfigForm] = useState<TaxConfigFormState | null>(null);
  const [loadingTaxConfig, setLoadingTaxConfig] = useState(true);
  const [savingTaxConfig, setSavingTaxConfig] = useState(false);

  // 4. Label Mappings state
  const [labelMappings, setLabelMappings] = useState<ExtendedLabelMapping[]>([]);
  const [loadingMappings, setLoadingMappings] = useState(true);
  const [mappingForm, setMappingForm] = useState<MappingFormState>(INITIAL_MAPPING_FORM);
  const [savingMapping, setSavingMapping] = useState(false);

  const notifyChanged = useCallback(() => {
    if (typeof onConfigChanged === 'function') {
      onConfigChanged();
    }
  }, [onConfigChanged]);

  useEffect(() => {
    setPriorYear(defaultPriorYear);
    if (effectiveTaxYear >= 2025) {
      setCfgYear(effectiveTaxYear);
    }
  }, [defaultPriorYear, effectiveTaxYear]);

  // Load Accounts & Label Mappings on mount
  const refreshAccounts = useCallback(async () => {
    setLoadingAccounts(true);
    try {
      const res = await listAccounts();
      setAccounts(Array.isArray(res?.accounts) ? res.accounts : []);
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to load accounts.') });
    } finally {
      setLoadingAccounts(false);
    }
  }, []);

  const refreshMappings = useCallback(async () => {
    setLoadingMappings(true);
    try {
      const res = await listLabelMappings();
      setLabelMappings(Array.isArray(res?.label_mappings) ? res.label_mappings : []);
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to load label mappings.') });
    } finally {
      setLoadingMappings(false);
    }
  }, []);

  const refreshHousehold = useCallback(async () => {
    setLoadingHousehold(true);
    try {
      const res = await getHouseholdSettings();
      const s = res?.settings;
      const owners = s?.owners;
      const ss = s?.state_settings;
      const customCfgs = ss?.custom_state_configs || {};
      const activeList = Array.isArray(res?.active_states) ? res.active_states : [];
      setStateCatalog(Array.isArray(res?.state_catalog) ? res.state_catalog : []);
      setDetectedStates(Array.isArray(res?.detected_states) ? res.detected_states : []);
      setActiveStates(activeList);
      setHouseholdForm({
        userDisplayName: owners?.user?.display_name || 'Primary',
        userKeywords: Array.isArray(owners?.user?.keywords) ? owners.user.keywords.join(', ') : '',
        spouseDisplayName: owners?.spouse?.display_name || 'Spouse',
        spouseKeywords: Array.isArray(owners?.spouse?.keywords)
          ? owners.spouse.keywords.join(', ')
          : '',
        jointDisplayName: owners?.joint?.display_name || 'Joint',
        jointKeywords: Array.isArray(owners?.joint?.keywords)
          ? owners.joint.keywords.join(', ')
          : 'joint',
        filingStatus: s?.filing_status || 'mfj',
        nextcloudTaxRoot: s?.nextcloud_tax_root || '/Taxes',
        mode: ss?.mode || 'auto',
        residentState: ss?.resident_state || '',
        nonResidentStates: Array.isArray(ss?.non_resident_states) ? ss.non_resident_states : [],
        customStateConfigs: customCfgs,
      });
      setCustomStateCode((prev) => {
        if (prev) {
          return prev;
        }
        const firstCustom = activeList.find((c) => c !== 'CA' && c !== 'NY');
        return firstCustom || Object.keys(customCfgs)[0] || 'IL';
      });
      if (Object.values(customCfgs).some((cfg) => cfg?.rate_mode && cfg.rate_mode !== 'default')) {
        setCustomStateDisclosureOpen(true);
      }
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to load household & state settings.'),
      });
    } finally {
      setLoadingHousehold(false);
    }
  }, []);

  useEffect(() => {
    refreshHousehold();
    refreshAccounts();
    refreshMappings();
  }, [refreshHousehold, refreshAccounts, refreshMappings]);

  // Load Prior-Year Return when priorYear changes
  useEffect(() => {
    let cancelled = false;
    setLoadingPrior(true);
    (async () => {
      try {
        const res = await getPriorYearReturn(priorYear);
        if (!cancelled) {
          setPriorForm(buildPriorFormState(res?.prior_year_return || null));
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setBanner({
            type: 'error',
            text: getErrorMessage(err, 'Failed to load prior-year return.'),
          });
        }
      } finally {
        if (!cancelled) {
          setLoadingPrior(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [priorYear]);

  // Load Tax Config when cfgYear changes
  useEffect(() => {
    let cancelled = false;
    setLoadingTaxConfig(true);
    (async () => {
      try {
        const res = await getTaxConfig(cfgYear);
        if (!cancelled) {
          const cfg = res?.config || null;
          setRawTaxConfig(cfg);
          setIsDefaultTaxConfig(Boolean(res?.is_default));
          setTaxConfigForm(buildTaxConfigFormState(cfg));
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setBanner({
            type: 'error',
            text: getErrorMessage(err, 'Failed to load tax year config.'),
          });
        }
      } finally {
        if (!cancelled) {
          setLoadingTaxConfig(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cfgYear]);

  // --- Handlers: Account Registry ---

  async function handleCreateAccount(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const institution = newAccount.institution.trim();
    const accountLabel = newAccount.account_label.trim();
    if (!institution || !accountLabel) {
      setBanner({ type: 'error', text: 'Institution and account name are required.' });
      return;
    }

    setCreatingAccount(true);
    setBanner(null);
    try {
      const notes = newAccount.notes.trim();
      await createAccount({
        institution,
        account_label: accountLabel,
        account_last4: newAccount.account_last4.trim(),
        owner: newAccount.owner,
        tax_wrapper: newAccount.tax_wrapper,
        plan_number: newAccount.plan_number.trim(),
        assumptions_json: notes ? { notes } : {},
      });
      setNewAccount(INITIAL_NEW_ACCOUNT);
      await refreshAccounts();
      notifyChanged();
      setBanner({ type: 'success', text: `Saved account "${accountLabel}".` });
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to create account.') });
    } finally {
      setCreatingAccount(false);
    }
  }

  function startEditingAccount(acct: ExtendedAccount) {
    setEditingAccountId(acct.id);
    setEditAccountForm({
      account_label: getAccountName(acct),
      owner: acct.owner || 'joint',
      tax_wrapper: acct.tax_wrapper || 'taxable',
      notes: getAccountNotes(acct),
    });
  }

  function cancelEditingAccount() {
    setEditingAccountId(null);
  }

  async function handleSaveAccountEdit(acct: ExtendedAccount) {
    const trimmedLabel = editAccountForm.account_label.trim();
    if (!trimmedLabel) {
      setBanner({ type: 'error', text: 'Account name cannot be empty.' });
      return;
    }

    setSavingAccountId(acct.id);
    setBanner(null);
    try {
      const updatedAssumptions = {
        ...(acct.assumptions_json && typeof acct.assumptions_json === 'object'
          ? acct.assumptions_json
          : {}),
        notes: editAccountForm.notes.trim(),
      };
      const res = await updateAccount(acct.id, {
        account_label: trimmedLabel,
        owner: editAccountForm.owner,
        tax_wrapper: editAccountForm.tax_wrapper,
        assumptions_json: updatedAssumptions,
      });
      const updatedAcct = res?.account;
      if (updatedAcct) {
        setAccounts((prev) => prev.map((row) => (row.id === acct.id ? updatedAcct : row)));
      } else {
        await refreshAccounts();
      }
      setEditingAccountId(null);
      notifyChanged();
      setBanner({ type: 'success', text: `Updated account "${trimmedLabel}".` });
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to update account.') });
    } finally {
      setSavingAccountId(null);
    }
  }

  // --- Handlers: Prior-Year Return ---

  async function handleSavePriorYear(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const dollarFields: Array<[string, string]> = [
      ['Federal AGI', priorForm.fed_agi],
      ['Federal Total Tax', priorForm.fed_total_tax],
      ['California Total Tax', priorForm.ca_total_tax],
      ['New York Total Tax', priorForm.ny_total_tax],
      ['Federal Capital Loss Carryforward', priorForm.fed_cap_loss_carryforward],
      ['California Capital Loss Carryforward', priorForm.ca_cap_loss_carryforward],
    ];
    for (const [label, val] of dollarFields) {
      if (!isValidNonNegativeDollarString(val)) {
        setBanner({ type: 'error', text: `${label} must be a non-negative dollar amount.` });
        return;
      }
    }

    setSavingPrior(true);
    setBanner(null);
    try {
      const res = await savePriorYearReturn(priorYear, {
        filing_status: priorForm.filing_status || 'mfj',
        fed_agi_cents: parseDollarsToCents(priorForm.fed_agi),
        fed_total_tax_cents: parseDollarsToCents(priorForm.fed_total_tax),
        ca_agi_cents: priorForm.ca_agi_cents ?? 0,
        ca_total_tax_cents: parseDollarsToCents(priorForm.ca_total_tax),
        ny_agi_cents: priorForm.ny_agi_cents ?? 0,
        ny_total_tax_cents: parseDollarsToCents(priorForm.ny_total_tax),
        fed_cap_loss_carryforward_cents: parseDollarsToCents(priorForm.fed_cap_loss_carryforward),
        ca_cap_loss_carryforward_cents: parseDollarsToCents(priorForm.ca_cap_loss_carryforward),
        confirmed: Boolean(priorForm.confirmed),
        notes: priorForm.notes.trim() || null,
      });
      if (res?.prior_year_return) {
        setPriorForm(buildPriorFormState(res.prior_year_return));
      }
      notifyChanged();
      setBanner({ type: 'success', text: `Saved ${priorYear} prior-year Safe Harbor return.` });
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to save prior-year return.') });
    } finally {
      setSavingPrior(false);
    }
  }

  // --- Handlers: Tax Config ---

  async function handleSaveTaxConfig(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!rawTaxConfig || !taxConfigForm) {
      return;
    }

    const dollarFields: Array<[string, string]> = [
      ['Federal Standard Deduction', taxConfigForm.fed_std_deduction],
      ['California Standard Deduction', taxConfigForm.ca_std_deduction],
      ['New York Standard Deduction', taxConfigForm.ny_std_deduction],
      ['OASDI Wage Cap', taxConfigForm.oasdi_wage_cap],
      ['Prior-Year High-Income AGI Threshold', taxConfigForm.prior_year_high_income_agi],
      ['CA High-Income Safe Harbor Threshold', taxConfigForm.ca_high_income_safe_harbor_threshold],
      ['CA Mental Health Tax Threshold', taxConfigForm.ca_mental_health_threshold],
      ['CA Exemption Phaseout AGI', taxConfigForm.ca_exemption_phaseout_agi],
    ];
    for (const [label, val] of dollarFields) {
      if (!isValidNonNegativeDollarString(val)) {
        setBanner({ type: 'error', text: `${label} must be a non-negative dollar amount.` });
        return;
      }
    }

    const caSdiRate = parseNonNegativeRate(taxConfigForm.ca_sdi_rate);
    if (caSdiRate === null) {
      setBanner({
        type: 'error',
        text: 'CA SDI rate must be a decimal fraction between 0 and 1 (e.g., 0.013).',
      });
      return;
    }

    const safeHarborPctNum = Number(String(taxConfigForm.safe_harbor_high_income_pct ?? '').trim());
    if (!Number.isFinite(safeHarborPctNum) || safeHarborPctNum < 0 || safeHarborPctNum > 2) {
      setBanner({
        type: 'error',
        text: 'High-income safe harbor multiplier must be a decimal (e.g., 1.10).',
      });
      return;
    }

    setSavingTaxConfig(true);
    setBanner(null);
    try {
      const updatedConfig: ExtendedTaxConfig = {
        ...rawTaxConfig,
        tax_year: cfgYear,
        fed_std_deduction_cents: parseDollarsToCents(taxConfigForm.fed_std_deduction),
        ca_std_deduction_cents: parseDollarsToCents(taxConfigForm.ca_std_deduction),
        ny_std_deduction_cents: parseDollarsToCents(taxConfigForm.ny_std_deduction),
        oasdi_wage_base_cents: parseDollarsToCents(taxConfigForm.oasdi_wage_cap),
        ca_sdi_rate: caSdiRate,
        safe_harbor_high_income_pct: String(taxConfigForm.safe_harbor_high_income_pct).trim(),
        prior_year_high_income_agi_cents: parseDollarsToCents(
          taxConfigForm.prior_year_high_income_agi,
        ),
        ca_high_income_safe_harbor_agi_cents: parseDollarsToCents(
          taxConfigForm.ca_high_income_safe_harbor_threshold,
        ),
        ca_mental_health_threshold_cents: parseDollarsToCents(
          taxConfigForm.ca_mental_health_threshold,
        ),
        ca_exemption_phaseout_agi_cents: parseDollarsToCents(
          taxConfigForm.ca_exemption_phaseout_agi,
        ),
      };

      const res = await saveTaxConfig(cfgYear, { config: updatedConfig });
      const savedCfg = res?.config || updatedConfig;
      setRawTaxConfig(savedCfg);
      setIsDefaultTaxConfig(false);
      setTaxConfigForm(buildTaxConfigFormState(savedCfg));
      notifyChanged();
      setBanner({ type: 'success', text: `Saved ${cfgYear} tax year configuration.` });
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to save tax configuration.') });
    } finally {
      setSavingTaxConfig(false);
    }
  }

  // --- Handlers: Label Mappings ---

  function handleLoadMappingIntoForm(mapping: ExtendedLabelMapping) {
    setMappingEditorOpen(true);
    setMappingForm({
      institution: mapping.institution || '',
      raw_label: mapping.raw_label || '',
      mapped_category: mapping.mapped_category || mapping.category || '',
      taxable_fed: Boolean(mapping.taxable_fed),
      taxable_ca: Boolean(mapping.taxable_ca),
      taxable_ny: Boolean(mapping.taxable_ny),
      taxable_fica: Boolean(mapping.taxable_fica),
      explanation: mapping.explanation || '',
    });
  }

  async function handleSaveLabelMapping(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const institution = mappingForm.institution.trim();
    const rawLabel = mappingForm.raw_label.trim();
    const mappedCategory = mappingForm.mapped_category.trim();
    if (!institution || !rawLabel || !mappedCategory) {
      setBanner({
        type: 'error',
        text: 'Institution, raw label, and category are required for a label mapping.',
      });
      return;
    }

    setSavingMapping(true);
    setBanner(null);
    try {
      await saveLabelMapping({
        institution,
        raw_label: rawLabel,
        mapped_category: mappedCategory,
        taxable_fed: Boolean(mappingForm.taxable_fed),
        taxable_ca: Boolean(mappingForm.taxable_ca),
        taxable_ny: Boolean(mappingForm.taxable_ny),
        taxable_fica: Boolean(mappingForm.taxable_fica),
        explanation: mappingForm.explanation.trim(),
      });
      setMappingForm(INITIAL_MAPPING_FORM);
      await refreshMappings();
      notifyChanged();
      setBanner({
        type: 'success',
        text: `Saved label mapping "${rawLabel}" (${institution}).`,
      });
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to save label mapping.') });
    } finally {
      setSavingMapping(false);
    }
  }

  const showSection = (id: SettingsSectionId) => activeSection === id;
  const priorYearOptions = buildPriorYearOptions(defaultPriorYear);
  const configYearOptions = buildConfigYearOptions(effectiveTaxYear);

  const sectionSubtitles: Record<SettingsSectionId, string> = {
    household: `${householdForm.filingStatus.toUpperCase()} · ${
      activeStates.length > 0 ? activeStates.join(', ') : 'Auto-Detect'
    }`,
    accounts: `${accounts.length} linked`,
    prior: priorForm.confirmed ? `${priorYear} Confirmed` : `${priorYear} Unconfirmed`,
    config: `${cfgYear} rules`,
    mappings: `${labelMappings.length} rule${labelMappings.length === 1 ? '' : 's'}`,
  };

  const uncertainFields = Array.isArray(rawTaxConfig?.uncertain_fields)
    ? rawTaxConfig.uncertain_fields
    : [];
  const hasUncertainMetadata = Boolean(
    rawTaxConfig?.is_uncertain_metadata ||
    uncertainFields.length > 0 ||
    rawTaxConfig?.derived_from_year ||
    rawTaxConfig?.derived_note,
  );

  return (
    <section className="panel inspector-pane" aria-label="w2fu Settings">
      <div className="inspector-header">
        <div className="inspector-title-group">
          <h2 className="inspector-filename">Settings &amp; Tax Rules</h2>
          <div className="inspector-path">
            Manage household profiles, state detection/overrides, account wrappers, tax brackets,
            and label mappings
          </div>
        </div>
      </div>

      {banner ? (
        <div className={`alert alert-${banner.type}`} role="status">
          <span>{banner.text}</span>
          <button
            type="button"
            className="alert-close"
            onClick={() => setBanner(null)}
            aria-label="Dismiss notification"
          >
            ×
          </button>
        </div>
      ) : null}

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {SECTION_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-current={activeSection === tab.id ? 'page' : undefined}
              className={`settings-nav-item ${
                activeSection === tab.id ? 'settings-nav-item-active' : ''
              }`}
              onClick={() => setActiveSection(tab.id)}
            >
              <span className="settings-nav-title">{tab.label}</span>
              <span className="settings-nav-sub">{sectionSubtitles[tab.id]}</span>
            </button>
          ))}
        </nav>

        <div className="settings-content">
          {/* 0. Household & Multi-State Configuration */}
          {showSection('household') ? (
            <section className="inspector-section" aria-labelledby="settings-household-heading">
              <div
                className="table-card ui segment theme-settings-card"
                aria-labelledby="settings-theme-heading"
              >
                <div className="table-card-header theme-card-header-row">
                  <span id="settings-theme-heading">Appearance &amp; Semantic UI Theme</span>
                  <span className="badge badge-info ui mini label">Saved locally in browser</span>
                </div>
                <div className="inspector-pane">
                  <div className="theme-picker-grid" role="group" aria-label="Select UI theme">
                    {UI_THEMES.map((theme) => {
                      const isSelected = activeTheme === theme.id;
                      return (
                        <button
                          key={theme.id}
                          type="button"
                          className={`theme-card ui card ${isSelected ? 'theme-card-active' : ''}`}
                          aria-pressed={isSelected}
                          data-testid={`theme-option-${theme.id}`}
                          onClick={() => {
                            const applied = saveAndApplyTheme(theme.id);
                            setActiveTheme(applied);
                          }}
                        >
                          <span className={`theme-swatch ${theme.swatchClass}`} aria-hidden="true">
                            <span className="theme-swatch-bar" />
                            <span className="theme-swatch-pill" />
                          </span>
                          <span className="theme-card-body">
                            <span className="theme-card-title-row">
                              <span className="theme-card-title">{theme.label}</span>
                              {isSelected ? (
                                <span className="badge badge-extracted ui mini teal label">
                                  Active
                                </span>
                              ) : null}
                            </span>
                            <span className="theme-card-desc">{theme.description}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="section-header-row">
                <h3 id="settings-household-heading" className="section-title">
                  Household Profiles &amp; Multi-State Rules
                </h3>
                <span className="section-kicker">states &amp; owners</span>
              </div>

              <div className="state-status-strip">
                <span className="badge badge-info">
                  Detected in Docs:{' '}
                  {detectedStates.length > 0 ? detectedStates.join(', ') : 'None yet'}
                </span>
                <span className="badge badge-extracted">
                  Active States:{' '}
                  {activeStates.length > 0 ? activeStates.join(', ') : 'Federal Only'}
                </span>
              </div>

              {loadingHousehold ? (
                <p className="field-hint">Loading household &amp; state settings...</p>
              ) : (
                <form
                  className="table-card"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setSavingHousehold(true);
                    setBanner(null);
                    const parseKw = (raw: string) =>
                      String(raw || '')
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean);
                    try {
                      const payload = {
                        owners: {
                          user: {
                            display_name: householdForm.userDisplayName.trim() || 'Primary',
                            keywords: parseKw(householdForm.userKeywords),
                          },
                          spouse: {
                            display_name: householdForm.spouseDisplayName.trim() || 'Spouse',
                            keywords: parseKw(householdForm.spouseKeywords),
                          },
                          joint: {
                            display_name: householdForm.jointDisplayName.trim() || 'Joint',
                            keywords: parseKw(householdForm.jointKeywords),
                          },
                        },
                        filing_status: householdForm.filingStatus,
                        nextcloud_tax_root: householdForm.nextcloudTaxRoot.trim() || '/Taxes',
                        state_settings: {
                          mode: householdForm.mode,
                          resident_state: householdForm.residentState || null,
                          non_resident_states: householdForm.nonResidentStates,
                          custom_state_configs: householdForm.customStateConfigs,
                        },
                      };
                      const saved = await updateHouseholdSettings(payload);
                      setDetectedStates(
                        Array.isArray(saved?.detected_states) ? saved.detected_states : [],
                      );
                      setActiveStates(
                        Array.isArray(saved?.active_states) ? saved.active_states : [],
                      );
                      setBanner({ type: 'success', text: 'Saved household and state settings.' });
                      notifyChanged();
                    } catch (err: unknown) {
                      setBanner({
                        type: 'error',
                        text: getErrorMessage(err, 'Failed to save household settings.'),
                      });
                    } finally {
                      setSavingHousehold(false);
                    }
                  }}
                  noValidate
                >
                  <div className="table-card-header">
                    Household Owners &amp; Filing State Configuration
                  </div>
                  <div className="inspector-pane">
                    <div className="meta-grid">
                      <div className="field-group">
                        <label className="field-label" htmlFor="hh-user-name">
                          Primary Owner Label
                        </label>
                        <input
                          id="hh-user-name"
                          type="text"
                          className="text-input"
                          value={householdForm.userDisplayName}
                          onChange={(e) =>
                            setHouseholdForm((p) => ({ ...p, userDisplayName: e.target.value }))
                          }
                          disabled={savingHousehold}
                        />
                      </div>
                      <div className="field-group">
                        <label className="field-label" htmlFor="hh-user-kw">
                          Primary PDF Keywords (comma-separated)
                        </label>
                        <input
                          id="hh-user-kw"
                          type="text"
                          className="text-input"
                          placeholder="e.g. alice smith, acme corp"
                          value={householdForm.userKeywords}
                          onChange={(e) =>
                            setHouseholdForm((p) => ({ ...p, userKeywords: e.target.value }))
                          }
                          disabled={savingHousehold}
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor="hh-spouse-name">
                          Spouse Owner Label
                        </label>
                        <input
                          id="hh-spouse-name"
                          type="text"
                          className="text-input"
                          value={householdForm.spouseDisplayName}
                          onChange={(e) =>
                            setHouseholdForm((p) => ({ ...p, spouseDisplayName: e.target.value }))
                          }
                          disabled={savingHousehold}
                        />
                      </div>
                      <div className="field-group">
                        <label className="field-label" htmlFor="hh-spouse-kw">
                          Spouse PDF Keywords (comma-separated)
                        </label>
                        <input
                          id="hh-spouse-kw"
                          type="text"
                          className="text-input"
                          placeholder="e.g. bob smith, state university"
                          value={householdForm.spouseKeywords}
                          onChange={(e) =>
                            setHouseholdForm((p) => ({ ...p, spouseKeywords: e.target.value }))
                          }
                          disabled={savingHousehold}
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor="hh-filing-status">
                          Filing Status
                        </label>
                        <select
                          id="hh-filing-status"
                          className="select-input"
                          value={householdForm.filingStatus}
                          onChange={(e) =>
                            setHouseholdForm((p) => ({
                              ...p,
                              filingStatus: e.target.value as FilingStatus,
                            }))
                          }
                          disabled={savingHousehold}
                        >
                          <option value="mfj">Married Filing Jointly (MFJ)</option>
                          <option value="single">Single</option>
                          <option value="mfs">Married Filing Separately (MFS)</option>
                          <option value="hoh">Head of Household (HOH)</option>
                        </select>
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor="hh-state-mode">
                          State Detection Mode
                        </label>
                        <select
                          id="hh-state-mode"
                          className="select-input"
                          value={householdForm.mode}
                          onChange={(e) =>
                            setHouseholdForm((p) => ({
                              ...p,
                              mode: e.target.value === 'custom' ? 'custom' : 'auto',
                            }))
                          }
                          disabled={savingHousehold}
                        >
                          <option value="auto">
                            Auto-Detect from Documents + Configured Resident
                          </option>
                          <option value="custom">Custom Selection Only</option>
                        </select>
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor="hh-resident-state">
                          Resident State
                        </label>
                        <select
                          id="hh-resident-state"
                          className="select-input"
                          value={householdForm.residentState}
                          onChange={(e) => {
                            const code = e.target.value;
                            setHouseholdForm((p) => ({
                              ...p,
                              residentState: code,
                              nonResidentStates: p.nonResidentStates.filter((c) => c !== code),
                            }));
                          }}
                          disabled={savingHousehold}
                        >
                          <option value="">Auto / None Selected</option>
                          {stateCatalog.map((st) => (
                            <option key={st.code} value={st.code}>
                              {st.code} — {st.name}{' '}
                              {!st.has_income_tax
                                ? '(No Income Tax)'
                                : st.engine === 'built_in'
                                  ? '(Built-in Engine)'
                                  : st.engine === 'flat'
                                    ? `(Flat ${(st.default_flat_rate * 100).toFixed(2)}%)`
                                    : '(Configurable)'}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor="hh-add-nonres">
                          Add Non-Resident / Extra State
                        </label>
                        <div className="toolbar-group">
                          <select
                            id="hh-add-nonres"
                            className="select-input"
                            value={nonResidentAddCode}
                            onChange={(e) => setNonResidentAddCode(e.target.value)}
                            disabled={savingHousehold}
                          >
                            <option value="">Select state...</option>
                            {stateCatalog
                              .filter(
                                (st) =>
                                  st.code !== householdForm.residentState &&
                                  !householdForm.nonResidentStates.includes(st.code),
                              )
                              .map((st) => (
                                <option key={st.code} value={st.code}>
                                  {st.code} — {st.name}
                                </option>
                              ))}
                          </select>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={!nonResidentAddCode || savingHousehold}
                            onClick={() => {
                              if (!nonResidentAddCode) {
                                return;
                              }
                              setHouseholdForm((p) => ({
                                ...p,
                                nonResidentStates: [...p.nonResidentStates, nonResidentAddCode],
                              }));
                              setNonResidentAddCode('');
                            }}
                          >
                            Add
                          </button>
                        </div>
                      </div>
                    </div>

                    {householdForm.nonResidentStates.length > 0 ? (
                      <div className="chip-row">
                        {householdForm.nonResidentStates.map((code) => (
                          <span key={code} className="chip-pill">
                            <span>{code}</span>
                            <button
                              type="button"
                              className="chip-remove"
                              aria-label={`Remove ${code}`}
                              onClick={() =>
                                setHouseholdForm((p) => ({
                                  ...p,
                                  nonResidentStates: p.nonResidentStates.filter((c) => c !== code),
                                }))
                              }
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {(() => {
                      const configurableStates = stateCatalog.filter(
                        (st) => st.has_income_tax && st.engine !== 'built_in',
                      );
                      const activeCustomCode =
                        customStateCode &&
                        configurableStates.some((s) => s.code === customStateCode)
                          ? customStateCode
                          : configurableStates[0]?.code || 'IL';
                      const currentCfg: CustomStateConfig = householdForm.customStateConfigs?.[
                        activeCustomCode
                      ] || {
                        rate_mode: 'default',
                      };
                      const setCfg = (
                        updater:
                          CustomStateConfig | ((prev: CustomStateConfig) => CustomStateConfig),
                      ) =>
                        setHouseholdForm((p) => {
                          const prevCfg: CustomStateConfig = p.customStateConfigs?.[
                            activeCustomCode
                          ] || {
                            rate_mode: 'default',
                          };
                          const nextCfg =
                            typeof updater === 'function' ? updater(prevCfg) : updater;
                          return {
                            ...p,
                            customStateConfigs: {
                              ...p.customStateConfigs,
                              [activeCustomCode]: nextCfg,
                            },
                          };
                        });

                      return (
                        <details
                          className="disclosure-panel"
                          data-testid="custom-state-disclosure"
                          open={customStateDisclosureOpen}
                          onToggle={(e) => setCustomStateDisclosureOpen(e.currentTarget.open)}
                        >
                          <summary className="disclosure-summary">
                            Custom State Rate / Brackets Override
                          </summary>
                          <div className="disclosure-body custom-state-box">
                            <div className="meta-grid">
                              <div className="field-group">
                                <label className="field-label" htmlFor="hh-custom-state">
                                  State to Configure
                                </label>
                                <select
                                  id="hh-custom-state"
                                  className="select-input"
                                  value={activeCustomCode}
                                  onChange={(e) => setCustomStateCode(e.target.value)}
                                  disabled={savingHousehold}
                                >
                                  {configurableStates.map((st) => (
                                    <option key={st.code} value={st.code}>
                                      {st.code} — {st.name}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              <div className="field-group">
                                <label className="field-label" htmlFor="hh-custom-mode">
                                  Calculation Mode
                                </label>
                                <select
                                  id="hh-custom-mode"
                                  className="select-input"
                                  value={currentCfg.rate_mode || 'default'}
                                  onChange={(e) => {
                                    const nextMode = e.target
                                      .value as CustomStateConfig['rate_mode'];
                                    if (
                                      nextMode === 'brackets' &&
                                      !Array.isArray(currentCfg.brackets)
                                    ) {
                                      setCfg({
                                        ...currentCfg,
                                        rate_mode: 'brackets',
                                        brackets: [
                                          { up_to: 50000, rate: 0.03 },
                                          { up_to: null, rate: 0.05 },
                                        ],
                                      });
                                    } else {
                                      setCfg({ ...currentCfg, rate_mode: nextMode });
                                    }
                                  }}
                                  disabled={savingHousehold}
                                >
                                  <option value="default">Use Built-In Default Rate</option>
                                  <option value="flat">Custom Flat Rate</option>
                                  <option value="brackets">Custom Progressive Brackets</option>
                                </select>
                              </div>

                              {currentCfg.rate_mode === 'flat' ? (
                                <div className="field-group">
                                  <label className="field-label" htmlFor="hh-custom-flat">
                                    Flat Rate (decimal, e.g. 0.0495)
                                  </label>
                                  <input
                                    id="hh-custom-flat"
                                    type="number"
                                    min="0"
                                    max="0.25"
                                    step="0.0001"
                                    className="text-input"
                                    value={currentCfg.flat_rate ?? '0.05'}
                                    onChange={(e) =>
                                      setCfg({
                                        ...currentCfg,
                                        flat_rate: Number(e.target.value || 0),
                                      })
                                    }
                                    disabled={savingHousehold}
                                  />
                                </div>
                              ) : null}

                              {currentCfg.rate_mode !== 'default' ? (
                                <div className="field-group">
                                  <label className="field-label" htmlFor="hh-custom-ded">
                                    Standard Deduction ($)
                                  </label>
                                  <input
                                    id="hh-custom-ded"
                                    type="number"
                                    min="0"
                                    step="1"
                                    className="text-input"
                                    placeholder="Optional"
                                    value={currentCfg.standard_deduction ?? ''}
                                    onChange={(e) =>
                                      setCfg({
                                        ...currentCfg,
                                        standard_deduction:
                                          e.target.value === ''
                                            ? undefined
                                            : Number(e.target.value),
                                      })
                                    }
                                    disabled={savingHousehold}
                                  />
                                </div>
                              ) : null}
                            </div>

                            {currentCfg.rate_mode === 'brackets' &&
                            Array.isArray(currentCfg.brackets) ? (
                              <div className="custom-brackets-list">
                                {currentCfg.brackets.map((b, bIdx) => {
                                  const brackets = currentCfg.brackets ?? [];
                                  return (
                                    <div key={bIdx} className="bracket-row">
                                      <input
                                        type="number"
                                        min="1"
                                        step="1"
                                        className="text-input"
                                        aria-label={`Bracket ${bIdx + 1} upper limit`}
                                        placeholder={
                                          bIdx === brackets.length - 1
                                            ? 'No Cap (Top)'
                                            : 'Upper Limit ($)'
                                        }
                                        value={b.up_to ?? ''}
                                        disabled={savingHousehold || bIdx === brackets.length - 1}
                                        onChange={(e) => {
                                          const next = [...brackets];
                                          const existing = next[bIdx];
                                          if (!existing) {
                                            return;
                                          }
                                          next[bIdx] = {
                                            ...existing,
                                            up_to:
                                              e.target.value === '' ? null : Number(e.target.value),
                                          };
                                          setCfg({ ...currentCfg, brackets: next });
                                        }}
                                      />
                                      <input
                                        type="number"
                                        min="0"
                                        max="0.25"
                                        step="0.0001"
                                        className="text-input"
                                        aria-label={`Bracket ${bIdx + 1} rate`}
                                        placeholder="Rate (e.g. 0.05)"
                                        value={b.rate}
                                        disabled={savingHousehold}
                                        onChange={(e) => {
                                          const next = [...brackets];
                                          const existing = next[bIdx];
                                          if (!existing) {
                                            return;
                                          }
                                          next[bIdx] = {
                                            ...existing,
                                            rate: Number(e.target.value || 0),
                                          };
                                          setCfg({ ...currentCfg, brackets: next });
                                        }}
                                      />
                                      {brackets.length > 1 && bIdx < brackets.length - 1 ? (
                                        <button
                                          type="button"
                                          className="btn btn-ghost btn-sm"
                                          onClick={() => {
                                            const next = brackets.filter((_, i) => i !== bIdx);
                                            setCfg({ ...currentCfg, brackets: next });
                                          }}
                                        >
                                          Remove
                                        </button>
                                      ) : null}
                                    </div>
                                  );
                                })}
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => {
                                    const brackets = currentCfg.brackets ?? [];
                                    const len = brackets.length;
                                    const prevEntry = len >= 2 ? brackets[len - 2] : undefined;
                                    const lastEntry = len >= 1 ? brackets[len - 1] : undefined;
                                    const prevUpper = prevEntry
                                      ? Number(prevEntry.up_to || 25000)
                                      : 0;
                                    const next = [
                                      ...brackets.slice(0, -1),
                                      { up_to: prevUpper + 25000, rate: 0.04 },
                                      ...(lastEntry ? [lastEntry] : []),
                                    ];
                                    setCfg({ ...currentCfg, brackets: next });
                                  }}
                                >
                                  + Add Bracket Tier
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </details>
                      );
                    })()}

                    <div className="modal-actions">
                      <button type="submit" className="btn btn-primary" disabled={savingHousehold}>
                        {savingHousehold ? 'Saving...' : 'Save Household & State Settings'}
                      </button>
                    </div>
                  </div>
                </form>
              )}
            </section>
          ) : null}

          {/* 1. Account Registry */}
          {showSection('accounts') ? (
            <section className="inspector-section" aria-labelledby="settings-accounts-heading">
              <div className="section-header-row">
                <h3 id="settings-accounts-heading" className="section-title">
                  1. Account Registry ({accounts.length})
                </h3>
                <span className="section-kicker">accounts</span>
              </div>

              <div className="alert alert-info" role="note">
                <span>
                  <strong>Tax wrapper treatment:</strong> <strong>Taxable</strong> accounts feed
                  Federal &amp; State investment income. <strong>HSA</strong> accounts are{' '}
                  <strong>Federal-exempt / California-taxable</strong> (CA non-conformity).{' '}
                  <strong>401(k)/IRA</strong>, <strong>Roth</strong>, <strong>529</strong>, and{' '}
                  <strong>Credit Card</strong> accounts are excluded from current-year taxable
                  income.
                </span>
              </div>

              <div className="table-card">
                <div className="table-card-header">Registered Accounts</div>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Institution</th>
                        <th>Account Name</th>
                        <th>Mask / Last 4</th>
                        <th>Owner</th>
                        <th>Tax Wrapper</th>
                        <th>Plan #</th>
                        <th>Notes</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {loadingAccounts ? (
                        <tr>
                          <td colSpan={8}>Loading accounts...</td>
                        </tr>
                      ) : accounts.length === 0 ? (
                        <tr>
                          <td colSpan={8}>No accounts registered yet. Add one below.</td>
                        </tr>
                      ) : (
                        accounts.map((acct) => {
                          const isEditing = editingAccountId === acct.id;
                          const isSaving = savingAccountId === acct.id;
                          return (
                            <tr key={acct.id}>
                              <td>{acct.institution}</td>
                              <td>
                                {isEditing ? (
                                  <input
                                    type="text"
                                    className="text-input"
                                    aria-label="Edit account name"
                                    value={editAccountForm.account_label}
                                    onChange={(e) =>
                                      setEditAccountForm((prev) => ({
                                        ...prev,
                                        account_label: e.target.value,
                                      }))
                                    }
                                    disabled={isSaving}
                                  />
                                ) : (
                                  getAccountName(acct)
                                )}
                              </td>
                              <td className="mono-value">{getAccountMaskDisplay(acct)}</td>
                              <td>
                                {isEditing ? (
                                  <select
                                    className="select-input"
                                    aria-label="Edit account owner"
                                    value={editAccountForm.owner}
                                    onChange={(e) =>
                                      setEditAccountForm((prev) => ({
                                        ...prev,
                                        owner: e.target.value as OwnerRole,
                                      }))
                                    }
                                    disabled={isSaving}
                                  >
                                    {OWNER_OPTIONS.map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <span className="badge">
                                    {OWNER_LABELS[acct.owner] || acct.owner}
                                  </span>
                                )}
                              </td>
                              <td>
                                {isEditing ? (
                                  <select
                                    className="select-input"
                                    aria-label="Edit tax wrapper"
                                    value={editAccountForm.tax_wrapper}
                                    onChange={(e) =>
                                      setEditAccountForm((prev) => ({
                                        ...prev,
                                        tax_wrapper: e.target.value as TaxWrapper,
                                      }))
                                    }
                                    disabled={isSaving}
                                  >
                                    {WRAPPER_OPTIONS.map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <span className="badge badge-year">
                                    {WRAPPER_LABELS[acct.tax_wrapper] || acct.tax_wrapper}
                                  </span>
                                )}
                              </td>
                              <td className="mono-value">{acct.plan_number || '—'}</td>
                              <td>
                                {isEditing ? (
                                  <input
                                    type="text"
                                    className="text-input"
                                    aria-label="Edit account notes"
                                    value={editAccountForm.notes}
                                    onChange={(e) =>
                                      setEditAccountForm((prev) => ({
                                        ...prev,
                                        notes: e.target.value,
                                      }))
                                    }
                                    disabled={isSaving}
                                  />
                                ) : (
                                  getAccountNotes(acct) || '—'
                                )}
                              </td>
                              <td>
                                {isEditing ? (
                                  <div className="toolbar-group">
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-sm"
                                      onClick={() => handleSaveAccountEdit(acct)}
                                      disabled={isSaving}
                                    >
                                      {isSaving ? 'Saving...' : 'Save'}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-ghost btn-sm"
                                      onClick={cancelEditingAccount}
                                      disabled={isSaving}
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => startEditingAccount(acct)}
                                  >
                                    Edit
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <details className="disclosure-panel">
                <summary className="disclosure-summary">+ Add Account</summary>
                <div className="disclosure-body">
                  <form className="table-card" onSubmit={handleCreateAccount} noValidate>
                    <div className="table-card-header">New Account Details</div>
                    <div className="inspector-pane">
                      <div className="meta-grid">
                        <div className="field-group">
                          <label className="field-label" htmlFor="acct-institution">
                            Institution
                          </label>
                          <input
                            id="acct-institution"
                            type="text"
                            className="text-input"
                            placeholder="e.g. Fidelity, Bank of America"
                            value={newAccount.institution}
                            onChange={(e) =>
                              setNewAccount((prev) => ({ ...prev, institution: e.target.value }))
                            }
                            disabled={creatingAccount}
                          />
                        </div>
                        <div className="field-group">
                          <label className="field-label" htmlFor="acct-name">
                            Account Name
                          </label>
                          <input
                            id="acct-name"
                            type="text"
                            className="text-input"
                            placeholder="e.g. Individual Brokerage"
                            value={newAccount.account_label}
                            onChange={(e) =>
                              setNewAccount((prev) => ({ ...prev, account_label: e.target.value }))
                            }
                            disabled={creatingAccount}
                          />
                        </div>
                        <div className="field-group">
                          <label className="field-label" htmlFor="acct-last4">
                            Last 4 / Mask
                          </label>
                          <input
                            id="acct-last4"
                            type="text"
                            className="text-input"
                            placeholder="e.g. 1234"
                            maxLength={12}
                            value={newAccount.account_last4}
                            onChange={(e) =>
                              setNewAccount((prev) => ({ ...prev, account_last4: e.target.value }))
                            }
                            disabled={creatingAccount}
                          />
                        </div>
                        <div className="field-group">
                          <label className="field-label" htmlFor="acct-owner">
                            Owner
                          </label>
                          <select
                            id="acct-owner"
                            className="select-input"
                            value={newAccount.owner}
                            onChange={(e) =>
                              setNewAccount((prev) => ({
                                ...prev,
                                owner: e.target.value as OwnerRole,
                              }))
                            }
                            disabled={creatingAccount}
                          >
                            {OWNER_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field-group">
                          <label className="field-label" htmlFor="acct-wrapper">
                            Tax Wrapper
                          </label>
                          <select
                            id="acct-wrapper"
                            className="select-input"
                            value={newAccount.tax_wrapper}
                            onChange={(e) =>
                              setNewAccount((prev) => ({
                                ...prev,
                                tax_wrapper: e.target.value as TaxWrapper,
                              }))
                            }
                            disabled={creatingAccount}
                          >
                            {WRAPPER_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field-group">
                          <label className="field-label" htmlFor="acct-plan">
                            Plan Number (optional)
                          </label>
                          <input
                            id="acct-plan"
                            type="text"
                            className="text-input"
                            placeholder="e.g. PLAN-001"
                            maxLength={24}
                            value={newAccount.plan_number}
                            onChange={(e) =>
                              setNewAccount((prev) => ({ ...prev, plan_number: e.target.value }))
                            }
                            disabled={creatingAccount}
                          />
                        </div>
                      </div>
                      <div className="field-group">
                        <label className="field-label" htmlFor="acct-notes">
                          Notes (optional)
                        </label>
                        <input
                          id="acct-notes"
                          type="text"
                          className="text-input"
                          placeholder="Optional tax assumptions or account notes"
                          value={newAccount.notes}
                          onChange={(e) =>
                            setNewAccount((prev) => ({ ...prev, notes: e.target.value }))
                          }
                          disabled={creatingAccount}
                        />
                      </div>
                      <div className="toolbar-group">
                        <button
                          type="submit"
                          className="btn btn-primary"
                          disabled={creatingAccount}
                        >
                          {creatingAccount ? 'Adding Account...' : 'Add Account'}
                        </button>
                      </div>
                    </div>
                  </form>
                </div>
              </details>
            </section>
          ) : null}

          {/* 2. Prior-Year Return (Safe Harbor Basis) */}
          {showSection('prior') ? (
            <section className="inspector-section" aria-labelledby="settings-prior-heading">
              <div className="section-header-row">
                <h3 id="settings-prior-heading" className="section-title">
                  2. Prior-Year Return (Safe Harbor Basis)
                </h3>
                <div className="toolbar-group">
                  <label className="field-label" htmlFor="prior-year-select">
                    Prior Tax Year
                  </label>
                  <select
                    id="prior-year-select"
                    className="select-input tax-year-select"
                    value={priorYear}
                    onChange={(e) => setPriorYear(Number.parseInt(e.target.value, 10))}
                    disabled={loadingPrior || savingPrior}
                  >
                    {priorYearOptions.map((yr) => (
                      <option key={yr} value={yr}>
                        {yr}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {!priorForm.confirmed ? (
                <div className="alert alert-warning" role="status">
                  <span>
                    Safe Harbor defaults to 90% of current-year projected tax until confirmed.
                  </span>
                </div>
              ) : (
                <div className="alert alert-success" role="status">
                  <span>
                    {priorYear} prior-year return figures are confirmed and active for Safe Harbor
                    calculations.
                  </span>
                </div>
              )}

              <form className="table-card" onSubmit={handleSavePriorYear} noValidate>
                <div className="table-card-header">
                  {priorYear} Return Figures ({loadingPrior ? 'Loading...' : 'MFJ Basis'})
                </div>
                <div className="inspector-pane">
                  <div className="meta-grid">
                    <DollarInputField
                      id="prior-fed-agi"
                      label="Federal AGI ($)"
                      value={priorForm.fed_agi}
                      onChange={(val) => setPriorForm((prev) => ({ ...prev, fed_agi: val }))}
                      disabled={loadingPrior || savingPrior}
                    />
                    <DollarInputField
                      id="prior-fed-tax"
                      label="Federal Total Tax ($)"
                      value={priorForm.fed_total_tax}
                      onChange={(val) => setPriorForm((prev) => ({ ...prev, fed_total_tax: val }))}
                      disabled={loadingPrior || savingPrior}
                    />
                    <DollarInputField
                      id="prior-ca-tax"
                      label="California Total Tax ($)"
                      value={priorForm.ca_total_tax}
                      onChange={(val) => setPriorForm((prev) => ({ ...prev, ca_total_tax: val }))}
                      disabled={loadingPrior || savingPrior}
                    />
                    <DollarInputField
                      id="prior-ny-tax"
                      label="New York Total Tax ($)"
                      value={priorForm.ny_total_tax}
                      onChange={(val) => setPriorForm((prev) => ({ ...prev, ny_total_tax: val }))}
                      disabled={loadingPrior || savingPrior}
                    />
                    <DollarInputField
                      id="prior-fed-loss"
                      label="Federal Cap Loss Carryforward ($)"
                      value={priorForm.fed_cap_loss_carryforward}
                      onChange={(val) =>
                        setPriorForm((prev) => ({ ...prev, fed_cap_loss_carryforward: val }))
                      }
                      disabled={loadingPrior || savingPrior}
                    />
                    <DollarInputField
                      id="prior-ca-loss"
                      label="California Cap Loss Carryforward ($)"
                      value={priorForm.ca_cap_loss_carryforward}
                      onChange={(val) =>
                        setPriorForm((prev) => ({ ...prev, ca_cap_loss_carryforward: val }))
                      }
                      disabled={loadingPrior || savingPrior}
                    />
                  </div>

                  <div className="field-group">
                    <label className="field-label" htmlFor="prior-notes">
                      Notes
                    </label>
                    <input
                      id="prior-notes"
                      type="text"
                      className="text-input"
                      placeholder="e.g. From filed Form 1040 Line 11 & Line 24"
                      value={priorForm.notes}
                      onChange={(e) => setPriorForm((prev) => ({ ...prev, notes: e.target.value }))}
                      disabled={loadingPrior || savingPrior}
                    />
                  </div>

                  <div className="inspector-toolbar">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={priorForm.confirmed}
                        onChange={(e) =>
                          setPriorForm((prev) => ({ ...prev, confirmed: e.target.checked }))
                        }
                        disabled={loadingPrior || savingPrior}
                      />
                      <span>Confirmed against filed {priorYear} tax return</span>
                    </label>

                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={loadingPrior || savingPrior}
                    >
                      {savingPrior ? 'Saving...' : `Save ${priorYear} Prior-Year Return`}
                    </button>
                  </div>
                </div>
              </form>
            </section>
          ) : null}

          {/* 3. Tax Year Brackets & Rules */}
          {showSection('config') ? (
            <section className="inspector-section" aria-labelledby="settings-config-heading">
              <div className="section-header-row">
                <h3 id="settings-config-heading" className="section-title">
                  3. Tax Year Brackets &amp; Rules
                </h3>
                <div className="toolbar-group">
                  <span className={`badge ${isDefaultTaxConfig ? '' : 'badge-extracted'}`}>
                    {isDefaultTaxConfig ? 'Built-in Default' : 'Custom Saved'}
                  </span>
                  <label className="field-label" htmlFor="cfg-year-select">
                    Tax Year
                  </label>
                  <select
                    id="cfg-year-select"
                    className="select-input tax-year-select"
                    value={cfgYear}
                    onChange={(e) => setCfgYear(Number.parseInt(e.target.value, 10))}
                    disabled={loadingTaxConfig || savingTaxConfig}
                  >
                    {configYearOptions.map((yr) => (
                      <option key={yr} value={yr}>
                        {yr}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {hasUncertainMetadata ? (
                <div className="alert alert-warning" role="status">
                  <span>
                    <span className="badge badge-scanned">[uncertain]</span>{' '}
                    {rawTaxConfig?.derived_note
                      ? rawTaxConfig.derived_note
                      : `Tax year ${cfgYear} includes indexed constant(s) marked uncertain:`}{' '}
                    {uncertainFields.length > 0 ? (
                      <strong className="mono-value">{uncertainFields.join(', ')}</strong>
                    ) : null}
                  </span>
                </div>
              ) : null}

              {loadingTaxConfig || !taxConfigForm ? (
                <div className="table-card">
                  <div className="inspector-pane">Loading {cfgYear} tax configuration...</div>
                </div>
              ) : (
                <div className="tables-stack">
                  <form className="table-card" onSubmit={handleSaveTaxConfig} noValidate>
                    <div className="table-card-header">
                      {cfgYear} Deductions, Caps, Rates &amp; Safe Harbor Thresholds
                    </div>
                    <div className="inspector-pane">
                      <div className="meta-grid">
                        <DollarInputField
                          id="cfg-fed-std-ded"
                          label="Federal Standard Deduction ($)"
                          value={taxConfigForm.fed_std_deduction}
                          onChange={(val) =>
                            setTaxConfigForm((prev) =>
                              prev ? { ...prev, fed_std_deduction: val } : prev,
                            )
                          }
                          disabled={savingTaxConfig}
                          badge={
                            uncertainFields.includes('fed_std_deduction_cents')
                              ? '[uncertain]'
                              : null
                          }
                        />
                        <DollarInputField
                          id="cfg-ca-std-ded"
                          label="CA Standard Deduction ($)"
                          value={taxConfigForm.ca_std_deduction}
                          onChange={(val) =>
                            setTaxConfigForm((prev) =>
                              prev ? { ...prev, ca_std_deduction: val } : prev,
                            )
                          }
                          disabled={savingTaxConfig}
                          badge={
                            uncertainFields.includes('ca_std_deduction_cents')
                              ? '[uncertain]'
                              : null
                          }
                        />
                        <DollarInputField
                          id="cfg-ny-std-ded"
                          label="NY Standard Deduction ($)"
                          value={taxConfigForm.ny_std_deduction}
                          onChange={(val) =>
                            setTaxConfigForm((prev) =>
                              prev ? { ...prev, ny_std_deduction: val } : prev,
                            )
                          }
                          disabled={savingTaxConfig}
                          badge={
                            uncertainFields.includes('ny_std_deduction_cents')
                              ? '[uncertain]'
                              : null
                          }
                        />
                        <DollarInputField
                          id="cfg-oasdi-cap"
                          label="OASDI Wage Cap ($)"
                          value={taxConfigForm.oasdi_wage_cap}
                          onChange={(val) =>
                            setTaxConfigForm((prev) =>
                              prev ? { ...prev, oasdi_wage_cap: val } : prev,
                            )
                          }
                          disabled={savingTaxConfig}
                          badge={
                            uncertainFields.includes('oasdi_wage_base_cents') ? '[uncertain]' : null
                          }
                        />
                        <div className="field-group">
                          <label className="field-label" htmlFor="cfg-ca-sdi-rate">
                            CA SDI Rate (decimal fraction)
                          </label>
                          <input
                            id="cfg-ca-sdi-rate"
                            type="text"
                            inputMode="decimal"
                            className="text-input"
                            value={taxConfigForm.ca_sdi_rate}
                            onChange={(e) =>
                              setTaxConfigForm((prev) =>
                                prev ? { ...prev, ca_sdi_rate: e.target.value } : prev,
                              )
                            }
                            disabled={savingTaxConfig}
                          />
                          <span className="field-hint">
                            Current: {formatRatePercent(taxConfigForm.ca_sdi_rate)} (uncapped)
                          </span>
                        </div>
                        <DollarInputField
                          id="cfg-ca-exemption-phaseout"
                          label="CA Exemption Phaseout AGI ($)"
                          value={taxConfigForm.ca_exemption_phaseout_agi}
                          onChange={(val) =>
                            setTaxConfigForm((prev) =>
                              prev ? { ...prev, ca_exemption_phaseout_agi: val } : prev,
                            )
                          }
                          disabled={savingTaxConfig}
                          badge={
                            uncertainFields.includes('ca_exemption_phaseout_agi_cents')
                              ? '[uncertain]'
                              : null
                          }
                        />
                        <div className="field-group">
                          <label className="field-label" htmlFor="cfg-sh-pct">
                            Safe Harbor High-Income Multiplier
                          </label>
                          <input
                            id="cfg-sh-pct"
                            type="text"
                            inputMode="decimal"
                            className="text-input"
                            value={taxConfigForm.safe_harbor_high_income_pct}
                            onChange={(e) =>
                              setTaxConfigForm((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      safe_harbor_high_income_pct: e.target.value,
                                    }
                                  : prev,
                              )
                            }
                            disabled={savingTaxConfig}
                          />
                          <span className="field-hint">
                            Statutory Fed/CA/NY high-income prior-year factor (e.g. 1.10 = 110%)
                          </span>
                        </div>
                        <DollarInputField
                          id="cfg-prior-high-agi"
                          label="Prior-Year High-Income AGI ($)"
                          value={taxConfigForm.prior_year_high_income_agi}
                          onChange={(val) =>
                            setTaxConfigForm((prev) =>
                              prev ? { ...prev, prior_year_high_income_agi: val } : prev,
                            )
                          }
                          disabled={savingTaxConfig}
                          hint="Statutory MFJ threshold ($150,000.00)"
                        />
                        <DollarInputField
                          id="cfg-ca-high-income-sh"
                          label="CA High-Income Safe Harbor AGI ($)"
                          value={taxConfigForm.ca_high_income_safe_harbor_threshold}
                          onChange={(val) =>
                            setTaxConfigForm((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    ca_high_income_safe_harbor_threshold: val,
                                  }
                                : prev,
                            )
                          }
                          disabled={savingTaxConfig}
                          hint="CA >= $1,000,000 AGI removes prior-year safe harbor"
                        />
                        <DollarInputField
                          id="cfg-ca-mental-health"
                          label="CA Mental Health Tax Threshold ($)"
                          value={taxConfigForm.ca_mental_health_threshold}
                          onChange={(val) =>
                            setTaxConfigForm((prev) =>
                              prev ? { ...prev, ca_mental_health_threshold: val } : prev,
                            )
                          }
                          disabled={savingTaxConfig}
                        />
                      </div>

                      <div className="toolbar-group">
                        <button
                          type="submit"
                          className="btn btn-primary"
                          disabled={savingTaxConfig}
                        >
                          {savingTaxConfig ? 'Saving...' : `Save ${cfgYear} Tax Config`}
                        </button>
                      </div>
                    </div>
                  </form>

                  <div className="two-col-grid">
                    <BracketScheduleCard
                      title={`${cfgYear} Federal Ordinary Brackets (MFJ)`}
                      brackets={rawTaxConfig?.fed_ordinary_brackets}
                    />
                    <BracketScheduleCard
                      title={`${cfgYear} Federal LTCG / Qualified Brackets (MFJ)`}
                      brackets={rawTaxConfig?.fed_ltcg_brackets}
                    />
                    <BracketScheduleCard
                      title={`${cfgYear} California Resident Brackets (MFJ)`}
                      brackets={rawTaxConfig?.ca_brackets}
                    />
                    <BracketScheduleCard
                      title={`${cfgYear} New York Brackets (MFJ)`}
                      brackets={rawTaxConfig?.ny_brackets}
                    />
                  </div>
                </div>
              )}
            </section>
          ) : null}

          {/* 4. Custom Label Mappings */}
          {showSection('mappings') ? (
            <section className="inspector-section" aria-labelledby="settings-mappings-heading">
              <div className="section-header-row">
                <h3 id="settings-mappings-heading" className="section-title">
                  4. Custom Label Mappings ({labelMappings.length})
                </h3>
                <span className="section-kicker">label_mappings</span>
              </div>

              <div className="table-card">
                <div className="table-card-header">Saved Label Overrides</div>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Institution</th>
                        <th>Raw Label</th>
                        <th>Category</th>
                        <th>Fed</th>
                        <th>CA</th>
                        <th>NY</th>
                        <th>FICA</th>
                        <th>Explanation</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {loadingMappings ? (
                        <tr>
                          <td colSpan={9}>Loading label mappings...</td>
                        </tr>
                      ) : labelMappings.length === 0 ? (
                        <tr>
                          <td colSpan={9}>No custom label mappings saved yet.</td>
                        </tr>
                      ) : (
                        labelMappings.map((m) => (
                          <tr key={m.id || `${m.institution}-${m.raw_label}`}>
                            <td>{m.institution}</td>
                            <td className="mono-value">{m.raw_label}</td>
                            <td className="mono-value">{m.mapped_category || m.category}</td>
                            <td>{m.taxable_fed ? 'Yes' : 'No'}</td>
                            <td>{m.taxable_ca ? 'Yes' : 'No'}</td>
                            <td>{m.taxable_ny ? 'Yes' : 'No'}</td>
                            <td>{m.taxable_fica ? 'Yes' : 'No'}</td>
                            <td>{m.explanation || '—'}</td>
                            <td>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => handleLoadMappingIntoForm(m)}
                              >
                                Edit
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <details
                className="disclosure-panel"
                open={mappingEditorOpen}
                onToggle={(e) => setMappingEditorOpen(e.currentTarget.open)}
              >
                <summary className="disclosure-summary">+ Add or Update Label Mapping</summary>
                <div className="disclosure-body">
                  <form className="table-card" onSubmit={handleSaveLabelMapping} noValidate>
                    <div className="table-card-header">Label Mapping Rule</div>
                    <div className="inspector-pane">
                      <div className="meta-grid">
                        <div className="field-group">
                          <label className="field-label" htmlFor="map-institution">
                            Institution
                          </label>
                          <input
                            id="map-institution"
                            type="text"
                            className="text-input"
                            placeholder="e.g. Employer Name"
                            value={mappingForm.institution}
                            onChange={(e) =>
                              setMappingForm((prev) => ({ ...prev, institution: e.target.value }))
                            }
                            disabled={savingMapping}
                          />
                        </div>
                        <div className="field-group">
                          <label className="field-label" htmlFor="map-raw-label">
                            Raw Label
                          </label>
                          <input
                            id="map-raw-label"
                            type="text"
                            className="text-input"
                            placeholder="Exact label from payslip or PDF"
                            value={mappingForm.raw_label}
                            onChange={(e) =>
                              setMappingForm((prev) => ({ ...prev, raw_label: e.target.value }))
                            }
                            disabled={savingMapping}
                          />
                        </div>
                        <div className="field-group">
                          <label className="field-label" htmlFor="map-category">
                            Mapped Category
                          </label>
                          <input
                            id="map-category"
                            type="text"
                            list="settings-category-options"
                            className="text-input"
                            placeholder="e.g. wages, pretax_401k"
                            value={mappingForm.mapped_category}
                            onChange={(e) =>
                              setMappingForm((prev) => ({
                                ...prev,
                                mapped_category: e.target.value,
                              }))
                            }
                            disabled={savingMapping}
                          />
                          <datalist id="settings-category-options">
                            {COMMON_CATEGORIES.map((cat) => (
                              <option key={cat} value={cat} />
                            ))}
                          </datalist>
                        </div>
                        <div className="field-group">
                          <label className="field-label" htmlFor="map-explanation">
                            Explanation (optional)
                          </label>
                          <input
                            id="map-explanation"
                            type="text"
                            className="text-input"
                            placeholder="Reason for override"
                            value={mappingForm.explanation}
                            onChange={(e) =>
                              setMappingForm((prev) => ({ ...prev, explanation: e.target.value }))
                            }
                            disabled={savingMapping}
                          />
                        </div>
                      </div>

                      <div className="inspector-toolbar">
                        <div className="toolbar-group">
                          <label className="checkbox-label">
                            <input
                              type="checkbox"
                              checked={mappingForm.taxable_fed}
                              onChange={(e) =>
                                setMappingForm((prev) => ({
                                  ...prev,
                                  taxable_fed: e.target.checked,
                                }))
                              }
                              disabled={savingMapping}
                            />
                            <span>Taxable Fed</span>
                          </label>
                          <label className="checkbox-label">
                            <input
                              type="checkbox"
                              checked={mappingForm.taxable_ca}
                              onChange={(e) =>
                                setMappingForm((prev) => ({
                                  ...prev,
                                  taxable_ca: e.target.checked,
                                }))
                              }
                              disabled={savingMapping}
                            />
                            <span>Taxable CA</span>
                          </label>
                          <label className="checkbox-label">
                            <input
                              type="checkbox"
                              checked={mappingForm.taxable_ny}
                              onChange={(e) =>
                                setMappingForm((prev) => ({
                                  ...prev,
                                  taxable_ny: e.target.checked,
                                }))
                              }
                              disabled={savingMapping}
                            />
                            <span>Taxable NY</span>
                          </label>
                          <label className="checkbox-label">
                            <input
                              type="checkbox"
                              checked={mappingForm.taxable_fica}
                              onChange={(e) =>
                                setMappingForm((prev) => ({
                                  ...prev,
                                  taxable_fica: e.target.checked,
                                }))
                              }
                              disabled={savingMapping}
                            />
                            <span>Taxable FICA</span>
                          </label>
                        </div>

                        <button type="submit" className="btn btn-primary" disabled={savingMapping}>
                          {savingMapping ? 'Saving...' : 'Save Label Mapping'}
                        </button>
                      </div>
                    </div>
                  </form>
                </div>
              </details>
            </section>
          ) : null}
        </div>
      </div>
    </section>
  );
}
