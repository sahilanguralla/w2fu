import AddIcon from '@mui/icons-material/Add';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import EditIcon from '@mui/icons-material/Edit';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import SaveIcon from '@mui/icons-material/Save';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Autocomplete from '@mui/material/Autocomplete';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonBase from '@mui/material/ButtonBase';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputLabel from '@mui/material/InputLabel';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import { useTheme } from '@mui/material/styles';
import Tab from '@mui/material/Tab';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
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
} from '@w2fu/shared';
import React, { useCallback, useEffect, useState } from 'react';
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
} from '../../api/client';
import { useUiTheme } from '../../app/Providers';
import type { SettingsSectionId } from '../../app/router';
import {
  ResponsiveTableBox,
  SectionHeader,
  StatusChip,
} from '../../shared/components/UiPrimitives';
import { formatCurrency, formatDollarsInput, parseDollarsToCents } from '../../shared/formatters';
import { UI_THEMES } from '../../theme';
import IntegrationsSection, { type IntegrationsSummary } from './IntegrationsSection';

const OWNER_OPTIONS: { value: OwnerRole; label: string }[] = [
  { value: 'user', label: 'Primary (user)' },
  { value: 'spouse', label: 'Spouse (spouse)' },
  { value: 'joint', label: 'Joint' },
];

const WRAPPER_OPTIONS: { value: TaxWrapper; label: string }[] = [
  { value: 'taxable', label: 'Taxable' },
  { value: 'hsa', label: 'HSA (Fed-Exempt / CA-Taxable)' },
  { value: 'tax_deferred_401k_ira', label: '401(k) / IRA (Tax-Deferred)' },
  { value: 'roth', label: 'Roth' },
  { value: '529', label: '529' },
  { value: 'credit_card', label: 'Credit Card' },
  { value: 'real_estate', label: 'Real Estate' },
  { value: 'loan_mortgage', label: 'Mortgage / Loan' },
  { value: 'other_asset', label: 'Other Asset' },
  { value: 'other_liability', label: 'Other Liability' },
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

export type { SettingsSectionId };

const SECTION_TABS: { id: SettingsSectionId; label: string }[] = [
  { id: 'household', label: 'Household & States' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'prior', label: 'Prior-Year Return' },
  { id: 'config', label: 'Tax Brackets & Rules' },
  { id: 'mappings', label: 'Label Mappings' },
  { id: 'integrations', label: 'Integrations' },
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
  ca_agi: string;
  ca_total_tax: string;
  ny_agi: string;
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
    ca_agi: formatDollarsInput(row?.ca_agi_cents ?? 0),
    ca_total_tax: formatDollarsInput(row?.ca_total_tax_cents ?? 0),
    ny_agi: formatDollarsInput(row?.ny_agi_cents ?? 0),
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
    <Box>
      <TextField
        id={id}
        label={badge ? `${label} ${badge}` : label}
        fullWidth
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        helperText={hint}
        slotProps={{ htmlInput: { inputMode: 'decimal' } }}
      />
    </Box>
  );
}

interface BracketScheduleCardProps {
  title: string;
  brackets?: TaxBracketPair[] | null;
  onChangeBrackets?: (next: TaxBracketPair[]) => void;
  disabled?: boolean;
}

function BracketScheduleCard({
  title,
  brackets,
  onChangeBrackets,
  disabled = false,
}: BracketScheduleCardProps) {
  const list = Array.isArray(brackets) ? brackets : [];
  const [editing, setEditing] = useState(false);
  let prevUpper = 0;

  return (
    <Card>
      <CardHeader
        title={
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 1,
              flexWrap: 'wrap',
            }}
          >
            <Typography variant="subtitle1">{title}</Typography>
            {onChangeBrackets ? (
              <Button
                size="small"
                variant={editing ? 'contained' : 'outlined'}
                startIcon={editing ? undefined : <EditIcon />}
                disabled={disabled}
                onClick={() => setEditing((prev) => !prev)}
              >
                {editing ? 'Done Editing' : 'Edit Brackets'}
              </Button>
            ) : null}
          </Box>
        }
        sx={{ pb: 1 }}
      />
      <Divider />
      <ResponsiveTableBox>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>{editing ? 'Upper Threshold ($)' : 'Taxable Income Band'}</TableCell>
              <TableCell align="right">Marginal Rate</TableCell>
              {editing ? <TableCell align="right">Action</TableCell> : null}
            </TableRow>
          </TableHead>
          <TableBody>
            {list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={editing ? 3 : 2}>No brackets configured.</TableCell>
              </TableRow>
            ) : (
              list.map((entry, idx) => {
                const upper = Array.isArray(entry) ? entry[0] : null;
                const rate = Array.isArray(entry) ? entry[1] : '0';
                const isTopTier = idx === list.length - 1;
                const rangeLabel =
                  upper === null || upper === undefined
                    ? `Over ${formatCurrency(prevUpper)}`
                    : `${formatCurrency(prevUpper)} – ${formatCurrency(upper)}`;
                if (typeof upper === 'number') {
                  prevUpper = upper;
                }

                if (editing && onChangeBrackets) {
                  return (
                    <TableRow key={`${title}-${idx}`}>
                      <TableCell>
                        <TextField
                          fullWidth
                          disabled={disabled || isTopTier}
                          placeholder={isTopTier ? 'No Cap (Top)' : 'Upper Limit ($)'}
                          aria-label={`${title} tier ${idx + 1} upper limit`}
                          value={
                            upper === null || upper === undefined ? '' : formatDollarsInput(upper)
                          }
                          onChange={(e) => {
                            const next: TaxBracketPair[] = list.map((pair, pIdx) =>
                              pIdx === idx
                                ? [
                                    e.target.value.trim() === ''
                                      ? null
                                      : parseDollarsToCents(e.target.value),
                                    pair[1],
                                  ]
                                : pair,
                            );
                            onChangeBrackets(next);
                          }}
                          slotProps={{ htmlInput: { inputMode: 'decimal' } }}
                        />
                      </TableCell>
                      <TableCell align="right">
                        <TextField
                          fullWidth
                          disabled={disabled}
                          aria-label={`${title} tier ${idx + 1} rate`}
                          value={String(rate ?? '')}
                          onChange={(e) => {
                            const next: TaxBracketPair[] = list.map((pair, pIdx) =>
                              pIdx === idx ? [pair[0], e.target.value] : pair,
                            );
                            onChangeBrackets(next);
                          }}
                          slotProps={{ htmlInput: { inputMode: 'decimal' } }}
                        />
                      </TableCell>
                      <TableCell align="right">
                        {list.length > 1 && !isTopTier ? (
                          <IconButton
                            size="small"
                            aria-label={`Remove tier ${idx + 1}`}
                            disabled={disabled}
                            onClick={() => {
                              onChangeBrackets(list.filter((_, pIdx) => pIdx !== idx));
                            }}
                          >
                            <DeleteOutlinedIcon fontSize="small" />
                          </IconButton>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                }

                return (
                  <TableRow key={`${title}-${idx}`}>
                    <TableCell>{rangeLabel}</TableCell>
                    <TableCell align="right" className="mono-value">
                      {formatRatePercent(rate)}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </ResponsiveTableBox>
      {editing && onChangeBrackets ? (
        <Box sx={{ p: 1.5, borderTop: 1, borderColor: 'divider' }}>
          <Button
            size="small"
            variant="outlined"
            startIcon={<AddIcon />}
            disabled={disabled}
            onClick={() => {
              const len = list.length;
              const prevEntry = len >= 2 ? list[len - 2] : undefined;
              const lastEntry = len >= 1 ? list[len - 1] : undefined;
              const prevUpperCents =
                prevEntry && typeof prevEntry[0] === 'number' ? prevEntry[0] : 0;
              const newPair: TaxBracketPair = [prevUpperCents + 2500000, '0.10'];
              const next: TaxBracketPair[] =
                len >= 1
                  ? [...list.slice(0, -1), newPair, ...(lastEntry ? [lastEntry] : [])]
                  : [newPair, [null, '0.20']];
              onChangeBrackets(next);
            }}
          >
            Add Bracket Tier
          </Button>
        </Box>
      ) : null}
    </Card>
  );
}

export interface SettingsViewProps {
  taxYear?: number;
  section?: SettingsSectionId;
  activeSection?: SettingsSectionId;
  onSectionChange?: (section: SettingsSectionId) => void;
  ownerLabels?: OwnerLabels;
  onConfigChanged?: () => void;
  onSettingsChanged?: () => void;
  onThemeChange?: (theme: UiTheme) => void;
}

export default function SettingsView({
  taxYear,
  section,
  activeSection: propActiveSection,
  onSectionChange,
  ownerLabels: propOwnerLabels,
  onConfigChanged,
  onSettingsChanged,
  onThemeChange,
}: SettingsViewProps) {
  const muiTheme = useTheme();
  const isDesktop = useMediaQuery(muiTheme.breakpoints.up('md'));
  const { uiTheme, setUiTheme } = useUiTheme();

  const effectiveTaxYear = resolveEffectiveTaxYear(taxYear);
  const defaultPriorYear = effectiveTaxYear - 1;

  const controlledSection = section ?? propActiveSection;
  const [internalSection, setInternalSection] = useState<SettingsSectionId>(
    controlledSection ?? 'household',
  );
  const activeSection = controlledSection ?? internalSection;
  const selectSection = useCallback(
    (next: SettingsSectionId) => {
      setInternalSection(next);
      onSectionChange?.(next);
    },
    [onSectionChange],
  );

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
  const [loadedPriorYear, setLoadedPriorYear] = useState<number | null>(null);
  const loadingPrior = loadedPriorYear !== priorYear;
  const [savingPrior, setSavingPrior] = useState(false);

  // 3. Tax Config state
  const [cfgYear, setCfgYear] = useState(effectiveTaxYear >= 2025 ? effectiveTaxYear : 2026);
  const [rawTaxConfig, setRawTaxConfig] = useState<ExtendedTaxConfig | null>(null);
  const [isDefaultTaxConfig, setIsDefaultTaxConfig] = useState(true);
  const [taxConfigForm, setTaxConfigForm] = useState<TaxConfigFormState | null>(null);
  const [loadedCfgYear, setLoadedCfgYear] = useState<number | null>(null);
  const loadingTaxConfig = loadedCfgYear !== cfgYear;
  const [savingTaxConfig, setSavingTaxConfig] = useState(false);

  // 4. Label Mappings state
  const [labelMappings, setLabelMappings] = useState<ExtendedLabelMapping[]>([]);
  const [loadingMappings, setLoadingMappings] = useState(true);
  const [mappingForm, setMappingForm] = useState<MappingFormState>(INITIAL_MAPPING_FORM);
  const [savingMapping, setSavingMapping] = useState(false);

  // 5. Integrations summary state
  const [integrationsSummary, setIntegrationsSummary] = useState<IntegrationsSummary | null>(null);

  const notifyChanged = useCallback(() => {
    onConfigChanged?.();
    onSettingsChanged?.();
  }, [onConfigChanged, onSettingsChanged]);

  // Re-sync selected years when the global tax year changes (adjust state during render).
  const [syncedYears, setSyncedYears] = useState({ defaultPriorYear, effectiveTaxYear });
  if (
    syncedYears.defaultPriorYear !== defaultPriorYear ||
    syncedYears.effectiveTaxYear !== effectiveTaxYear
  ) {
    setSyncedYears({ defaultPriorYear, effectiveTaxYear });
    setPriorYear(defaultPriorYear);
    if (effectiveTaxYear >= 2025) {
      setCfgYear(effectiveTaxYear);
    }
  }

  // Loaders set state only after awaiting (safe to call from effects);
  // refresh* variants additionally show the loading indicator first.
  const loadAccounts = useCallback(
    (): Promise<void> =>
      listAccounts()
        .then((res) => {
          setAccounts(Array.isArray(res?.accounts) ? res.accounts : []);
        })
        .catch((err: unknown) => {
          setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to load accounts.') });
        })
        .finally(() => {
          setLoadingAccounts(false);
        }),
    [],
  );

  const refreshAccounts = useCallback(async () => {
    setLoadingAccounts(true);
    await loadAccounts();
  }, [loadAccounts]);

  const loadMappings = useCallback(
    (): Promise<void> =>
      listLabelMappings()
        .then((res) => {
          setLabelMappings(Array.isArray(res?.label_mappings) ? res.label_mappings : []);
        })
        .catch((err: unknown) => {
          setBanner({
            type: 'error',
            text: getErrorMessage(err, 'Failed to load label mappings.'),
          });
        })
        .finally(() => {
          setLoadingMappings(false);
        }),
    [],
  );

  const refreshMappings = useCallback(async () => {
    setLoadingMappings(true);
    await loadMappings();
  }, [loadMappings]);

  const loadHousehold = useCallback(
    (): Promise<void> =>
      getHouseholdSettings()
        .then((res) => {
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
            userKeywords: Array.isArray(owners?.user?.keywords)
              ? owners.user.keywords.join(', ')
              : '',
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
          if (
            Object.values(customCfgs).some((cfg) => cfg?.rate_mode && cfg.rate_mode !== 'default')
          ) {
            setCustomStateDisclosureOpen(true);
          }
        })
        .catch((err: unknown) => {
          setBanner({
            type: 'error',
            text: getErrorMessage(err, 'Failed to load household & state settings.'),
          });
        })
        .finally(() => {
          setLoadingHousehold(false);
        }),
    [],
  );

  useEffect(() => {
    // Loading flags start true, so the mount fetch uses the non-indicator loaders.
    loadHousehold();
    loadAccounts();
    loadMappings();
  }, [loadHousehold, loadAccounts, loadMappings]);

  // Load Prior-Year Return when priorYear changes
  useEffect(() => {
    let cancelled = false;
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
          setLoadedPriorYear(priorYear);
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
          setLoadedCfgYear(cfgYear);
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
    const dollarFields: [string, string][] = [
      ['Federal AGI', priorForm.fed_agi],
      ['Federal Total Tax', priorForm.fed_total_tax],
      ['California AGI', priorForm.ca_agi],
      ['California Total Tax', priorForm.ca_total_tax],
      ['New York AGI', priorForm.ny_agi],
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
        ca_agi_cents: parseDollarsToCents(priorForm.ca_agi),
        ca_total_tax_cents: parseDollarsToCents(priorForm.ca_total_tax),
        ny_agi_cents: parseDollarsToCents(priorForm.ny_agi),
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

    const dollarFields: [string, string][] = [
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
    integrations: integrationsSummary
      ? `${integrationsSummary.connectionCount} connected${
          integrationsSummary.pendingReviewCount > 0
            ? ` · ${integrationsSummary.pendingReviewCount} review`
            : ''
        }`
      : 'SimpleFIN & SnapTrade',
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
    <Stack component="section" spacing={2.5} aria-label="w2fu Settings">
      <SectionHeader
        title="Settings & Tax Rules"
        subtitle="Manage household profiles, state detection/overrides, account wrappers, tax brackets, and label mappings"
      />

      {banner ? (
        <Alert severity={banner.type} onClose={() => setBanner(null)}>
          {banner.text}
        </Alert>
      ) : null}

      <Box
        className="settings-layout"
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', md: '248px minmax(0, 1fr)' },
          gap: 3,
          alignItems: 'start',
        }}
      >
        {isDesktop ? (
          <Paper component="nav" className="settings-nav" aria-label="Settings sections">
            <List disablePadding>
              {SECTION_TABS.map((tab, idx) => {
                const selected = activeSection === tab.id;
                return (
                  <React.Fragment key={tab.id}>
                    {idx > 0 ? <Divider /> : null}
                    <ListItemButton
                      className="settings-nav-item"
                      selected={selected}
                      aria-current={selected ? 'page' : undefined}
                      onClick={() => selectSection(tab.id)}
                      sx={{
                        borderLeft: 3,
                        borderColor: selected ? 'primary.main' : 'transparent',
                        py: 1.25,
                      }}
                    >
                      <ListItemText
                        primary={tab.label}
                        secondary={sectionSubtitles[tab.id]}
                        slotProps={{
                          primary: {
                            variant: 'body2',
                            sx: { fontWeight: selected ? 700 : 600 },
                          },
                          secondary: {
                            variant: 'caption',
                            noWrap: true,
                          },
                        }}
                      />
                    </ListItemButton>
                  </React.Fragment>
                );
              })}
            </List>
          </Paper>
        ) : (
          <Paper sx={{ overflow: 'hidden' }}>
            <Tabs
              component="nav"
              className="settings-nav"
              aria-label="Settings sections"
              value={activeSection}
              onChange={(_e, val: SettingsSectionId) => selectSection(val)}
              variant="scrollable"
              scrollButtons="auto"
            >
              {SECTION_TABS.map((tab) => (
                <Tab
                  key={tab.id}
                  value={tab.id}
                  className="settings-nav-item"
                  aria-current={activeSection === tab.id ? 'page' : undefined}
                  label={tab.label}
                />
              ))}
            </Tabs>
          </Paper>
        )}

        <Box className="settings-content" sx={{ minWidth: 0 }}>
          {/* 0. Household & Multi-State Configuration */}
          {showSection('household') ? (
            <Stack component="section" spacing={2.5} aria-labelledby="settings-household-heading">
              {/* Appearance & Theme Picker */}
              <Card aria-labelledby="settings-theme-heading">
                <CardHeader
                  title={
                    <Box
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 1,
                        flexWrap: 'wrap',
                      }}
                    >
                      <Typography id="settings-theme-heading" variant="subtitle1">
                        Appearance &amp; Theme
                      </Typography>
                      <StatusChip label="Saved locally in browser" color="info" />
                    </Box>
                  }
                  sx={{ pb: 1 }}
                />
                <Divider />
                <CardContent>
                  <Box
                    role="group"
                    aria-label="Select UI theme"
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, minmax(0, 1fr))' },
                      gap: 2,
                    }}
                  >
                    {UI_THEMES.map((themeMeta) => {
                      const isSelected = uiTheme === themeMeta.id;
                      return (
                        <ButtonBase
                          key={themeMeta.id}
                          component="button"
                          type="button"
                          aria-pressed={isSelected}
                          data-testid={`theme-option-${themeMeta.id}`}
                          onClick={() => {
                            setUiTheme(themeMeta.id);
                            onThemeChange?.(themeMeta.id);
                          }}
                          sx={{
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'stretch',
                            textAlign: 'left',
                            borderRadius: 2,
                            border: 2,
                            borderColor: isSelected ? 'primary.main' : 'divider',
                            bgcolor: 'background.paper',
                            overflow: 'hidden',
                            transition: 'border-color 150ms ease, box-shadow 150ms ease',
                            boxShadow: isSelected ? 2 : 0,
                            '&:hover': {
                              borderColor: 'primary.main',
                            },
                          }}
                        >
                          <Box
                            aria-hidden="true"
                            sx={{
                              height: 52,
                              bgcolor: themeMeta.previewBg,
                              borderBottom: 1,
                              borderColor: 'divider',
                              p: 1.25,
                              display: 'flex',
                              flexDirection: 'column',
                              justifyContent: 'space-between',
                            }}
                          >
                            <Box
                              sx={{
                                height: 8,
                                width: '55%',
                                borderRadius: 1,
                                bgcolor: themeMeta.previewBar,
                              }}
                            />
                            <Box
                              sx={{
                                height: 10,
                                width: 36,
                                borderRadius: 99,
                                bgcolor: themeMeta.previewAccent,
                              }}
                            />
                          </Box>
                          <Box sx={{ p: 1.5, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                            <Box
                              sx={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 1,
                              }}
                            >
                              <Typography variant="subtitle2">{themeMeta.label}</Typography>
                              {isSelected ? <StatusChip label="Active" color="success" /> : null}
                            </Box>
                            <Typography variant="caption" color="text.secondary">
                              {themeMeta.description}
                            </Typography>
                          </Box>
                        </ButtonBase>
                      );
                    })}
                  </Box>
                </CardContent>
              </Card>

              <SectionHeader
                kicker="states & owners"
                title="Household Profiles & Multi-State Rules"
                action={
                  <>
                    <StatusChip
                      label={`Detected in Docs: ${
                        detectedStates.length > 0 ? detectedStates.join(', ') : 'None yet'
                      }`}
                      color="info"
                    />
                    <StatusChip
                      label={`Active States: ${
                        activeStates.length > 0 ? activeStates.join(', ') : 'Federal Only'
                      }`}
                      color="success"
                    />
                  </>
                }
              />

              {loadingHousehold ? (
                <Card>
                  <CardContent>
                    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                      <CircularProgress size={20} />
                      <Typography variant="body2" color="text.secondary">
                        Loading household &amp; state settings...
                      </Typography>
                    </Stack>
                  </CardContent>
                </Card>
              ) : (
                <Card>
                  <CardHeader
                    title={
                      <Typography id="settings-household-heading" variant="subtitle1">
                        Household Owners &amp; Filing State Configuration
                      </Typography>
                    }
                    sx={{ pb: 1 }}
                  />
                  <Divider />
                  <CardContent>
                    <Box
                      component="form"
                      noValidate
                      onSubmit={async (e: React.FormEvent<HTMLFormElement>) => {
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
                          setBanner({
                            type: 'success',
                            text: 'Saved household and state settings.',
                          });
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
                    >
                      <Stack spacing={2.5}>
                        <Box
                          sx={{
                            display: 'grid',
                            gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' },
                            gap: 2,
                          }}
                        >
                          <TextField
                            id="hh-user-name"
                            label="Primary Owner Label"
                            fullWidth
                            value={householdForm.userDisplayName}
                            onChange={(e) =>
                              setHouseholdForm((p) => ({ ...p, userDisplayName: e.target.value }))
                            }
                            disabled={savingHousehold}
                          />
                          <TextField
                            id="hh-user-kw"
                            label="Primary PDF Keywords (comma-separated)"
                            fullWidth
                            placeholder="e.g. alice smith, acme corp"
                            value={householdForm.userKeywords}
                            onChange={(e) =>
                              setHouseholdForm((p) => ({ ...p, userKeywords: e.target.value }))
                            }
                            disabled={savingHousehold}
                          />
                          <TextField
                            id="hh-spouse-name"
                            label="Spouse Owner Label"
                            fullWidth
                            value={householdForm.spouseDisplayName}
                            onChange={(e) =>
                              setHouseholdForm((p) => ({ ...p, spouseDisplayName: e.target.value }))
                            }
                            disabled={savingHousehold}
                          />
                          <TextField
                            id="hh-spouse-kw"
                            label="Spouse PDF Keywords (comma-separated)"
                            fullWidth
                            placeholder="e.g. bob smith, state university"
                            value={householdForm.spouseKeywords}
                            onChange={(e) =>
                              setHouseholdForm((p) => ({ ...p, spouseKeywords: e.target.value }))
                            }
                            disabled={savingHousehold}
                          />

                          <FormControl fullWidth disabled={savingHousehold}>
                            <InputLabel id="hh-filing-status-label">Filing Status</InputLabel>
                            <Select
                              labelId="hh-filing-status-label"
                              id="hh-filing-status"
                              label="Filing Status"
                              value={householdForm.filingStatus}
                              onChange={(e) =>
                                setHouseholdForm((p) => ({
                                  ...p,
                                  filingStatus: e.target.value,
                                }))
                              }
                            >
                              <MenuItem value="mfj">Married Filing Jointly (MFJ)</MenuItem>
                              <MenuItem value="single">Single</MenuItem>
                              <MenuItem value="mfs">Married Filing Separately (MFS)</MenuItem>
                              <MenuItem value="hoh">Head of Household (HOH)</MenuItem>
                            </Select>
                          </FormControl>

                          <FormControl fullWidth disabled={savingHousehold}>
                            <InputLabel id="hh-state-mode-label">State Detection Mode</InputLabel>
                            <Select
                              labelId="hh-state-mode-label"
                              id="hh-state-mode"
                              label="State Detection Mode"
                              value={householdForm.mode}
                              onChange={(e) =>
                                setHouseholdForm((p) => ({
                                  ...p,
                                  mode: e.target.value === 'custom' ? 'custom' : 'auto',
                                }))
                              }
                            >
                              <MenuItem value="auto">
                                Auto-Detect from Documents + Configured Resident
                              </MenuItem>
                              <MenuItem value="custom">Custom Selection Only</MenuItem>
                            </Select>
                          </FormControl>

                          <FormControl fullWidth disabled={savingHousehold}>
                            <InputLabel id="hh-resident-state-label">Resident State</InputLabel>
                            <Select
                              labelId="hh-resident-state-label"
                              id="hh-resident-state"
                              label="Resident State"
                              value={householdForm.residentState}
                              onChange={(e) => {
                                const code = e.target.value;
                                setHouseholdForm((p) => ({
                                  ...p,
                                  residentState: code,
                                  nonResidentStates: p.nonResidentStates.filter((c) => c !== code),
                                }));
                              }}
                            >
                              <MenuItem value="">Auto / None Selected</MenuItem>
                              {stateCatalog.map((st) => (
                                <MenuItem key={st.code} value={st.code}>
                                  {`${st.code} — ${st.name} ${
                                    !st.has_income_tax
                                      ? '(No Income Tax)'
                                      : st.engine === 'built_in'
                                        ? '(Built-in Engine)'
                                        : st.engine === 'flat'
                                          ? `(Flat ${(st.default_flat_rate * 100).toFixed(2)}%)`
                                          : '(Configurable)'
                                  }`}
                                </MenuItem>
                              ))}
                            </Select>
                          </FormControl>

                          <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
                            <FormControl fullWidth disabled={savingHousehold}>
                              <InputLabel id="hh-add-nonres-label">
                                Add Non-Resident / Extra State
                              </InputLabel>
                              <Select
                                labelId="hh-add-nonres-label"
                                id="hh-add-nonres"
                                label="Add Non-Resident / Extra State"
                                value={nonResidentAddCode}
                                onChange={(e) => setNonResidentAddCode(e.target.value)}
                              >
                                <MenuItem value="">Select state...</MenuItem>
                                {stateCatalog
                                  .filter(
                                    (st) =>
                                      st.code !== householdForm.residentState &&
                                      !householdForm.nonResidentStates.includes(st.code),
                                  )
                                  .map((st) => (
                                    <MenuItem key={st.code} value={st.code}>
                                      {`${st.code} — ${st.name}`}
                                    </MenuItem>
                                  ))}
                              </Select>
                            </FormControl>
                            <Button
                              type="button"
                              variant="outlined"
                              disabled={!nonResidentAddCode || savingHousehold}
                              sx={{ height: 40, flexShrink: 0 }}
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
                            </Button>
                          </Stack>

                          <TextField
                            id="hh-nextcloud-root"
                            label="Nextcloud Tax Root Folder"
                            fullWidth
                            placeholder="/Taxes"
                            value={householdForm.nextcloudTaxRoot}
                            onChange={(e) =>
                              setHouseholdForm((p) => ({ ...p, nextcloudTaxRoot: e.target.value }))
                            }
                            disabled={savingHousehold}
                          />
                        </Box>

                        {householdForm.nonResidentStates.length > 0 ? (
                          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                            {householdForm.nonResidentStates.map((code) => (
                              <Chip
                                key={code}
                                label={code}
                                color="primary"
                                variant="outlined"
                                onDelete={() =>
                                  setHouseholdForm((p) => ({
                                    ...p,
                                    nonResidentStates: p.nonResidentStates.filter(
                                      (c) => c !== code,
                                    ),
                                  }))
                                }
                              />
                            ))}
                          </Stack>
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
                            <Accordion
                              variant="outlined"
                              disableGutters
                              data-testid="custom-state-disclosure"
                              expanded={customStateDisclosureOpen}
                              onChange={(_e, expanded) => setCustomStateDisclosureOpen(expanded)}
                            >
                              <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                  Custom State Rate / Brackets Override
                                </Typography>
                              </AccordionSummary>
                              <AccordionDetails>
                                <Stack spacing={2}>
                                  <Box
                                    sx={{
                                      display: 'grid',
                                      gridTemplateColumns: {
                                        xs: '1fr',
                                        sm: 'repeat(2, minmax(0, 1fr))',
                                      },
                                      gap: 2,
                                    }}
                                  >
                                    <FormControl fullWidth disabled={savingHousehold}>
                                      <InputLabel id="hh-custom-state-label">
                                        State to Configure
                                      </InputLabel>
                                      <Select
                                        labelId="hh-custom-state-label"
                                        id="hh-custom-state"
                                        label="State to Configure"
                                        value={
                                          configurableStates.some(
                                            (st) => st.code === activeCustomCode,
                                          )
                                            ? activeCustomCode
                                            : ''
                                        }
                                        onChange={(e) => setCustomStateCode(e.target.value)}
                                      >
                                        {configurableStates.map((st) => (
                                          <MenuItem key={st.code} value={st.code}>
                                            {`${st.code} — ${st.name}`}
                                          </MenuItem>
                                        ))}
                                      </Select>
                                    </FormControl>

                                    <FormControl fullWidth disabled={savingHousehold}>
                                      <InputLabel id="hh-custom-mode-label">
                                        Calculation Mode
                                      </InputLabel>
                                      <Select
                                        labelId="hh-custom-mode-label"
                                        id="hh-custom-mode"
                                        label="Calculation Mode"
                                        value={currentCfg.rate_mode || 'default'}
                                        onChange={(e) => {
                                          const nextMode = e.target.value;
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
                                      >
                                        <MenuItem value="default">
                                          Use Built-In Default Rate
                                        </MenuItem>
                                        <MenuItem value="flat">Custom Flat Rate</MenuItem>
                                        <MenuItem value="brackets">
                                          Custom Progressive Brackets
                                        </MenuItem>
                                      </Select>
                                    </FormControl>

                                    {currentCfg.rate_mode === 'flat' ? (
                                      <TextField
                                        id="hh-custom-flat"
                                        label="Flat Rate (decimal, e.g. 0.0495)"
                                        type="number"
                                        fullWidth
                                        value={currentCfg.flat_rate ?? '0.05'}
                                        onChange={(e) =>
                                          setCfg({
                                            ...currentCfg,
                                            flat_rate: Number(e.target.value || 0),
                                          })
                                        }
                                        disabled={savingHousehold}
                                        slotProps={{
                                          htmlInput: { min: 0, max: 0.25, step: 0.0001 },
                                        }}
                                      />
                                    ) : null}

                                    {currentCfg.rate_mode !== 'default' ? (
                                      <TextField
                                        id="hh-custom-ded"
                                        label="Standard Deduction ($)"
                                        type="number"
                                        fullWidth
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
                                        slotProps={{ htmlInput: { min: 0, step: 1 } }}
                                      />
                                    ) : null}
                                  </Box>

                                  {currentCfg.rate_mode === 'brackets' &&
                                  Array.isArray(currentCfg.brackets) ? (
                                    <Stack spacing={1.5}>
                                      {currentCfg.brackets.map((b, bIdx) => {
                                        const brackets = currentCfg.brackets ?? [];
                                        const isTop = bIdx === brackets.length - 1;
                                        return (
                                          <Stack
                                            key={bIdx}
                                            direction={{ xs: 'column', sm: 'row' }}
                                            spacing={1.5}
                                            sx={{ alignItems: { xs: 'stretch', sm: 'center' } }}
                                          >
                                            <TextField
                                              type="number"
                                              fullWidth
                                              label={`Bracket ${bIdx + 1} Upper Limit ($)`}
                                              placeholder={
                                                isTop ? 'No Cap (Top)' : 'Upper Limit ($)'
                                              }
                                              value={b.up_to ?? ''}
                                              disabled={savingHousehold || isTop}
                                              slotProps={{ htmlInput: { min: 1, step: 1 } }}
                                              onChange={(e) => {
                                                const next = [...brackets];
                                                const existing = next[bIdx];
                                                if (!existing) {
                                                  return;
                                                }
                                                next[bIdx] = {
                                                  ...existing,
                                                  up_to:
                                                    e.target.value === ''
                                                      ? null
                                                      : Number(e.target.value),
                                                };
                                                setCfg({ ...currentCfg, brackets: next });
                                              }}
                                            />
                                            <TextField
                                              type="number"
                                              fullWidth
                                              label={`Bracket ${bIdx + 1} Rate`}
                                              placeholder="Rate (e.g. 0.05)"
                                              value={b.rate}
                                              disabled={savingHousehold}
                                              slotProps={{
                                                htmlInput: { min: 0, max: 0.25, step: 0.0001 },
                                              }}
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
                                            {brackets.length > 1 && !isTop ? (
                                              <Button
                                                type="button"
                                                size="small"
                                                color="error"
                                                variant="text"
                                                onClick={() => {
                                                  const next = brackets.filter(
                                                    (_, i) => i !== bIdx,
                                                  );
                                                  setCfg({ ...currentCfg, brackets: next });
                                                }}
                                              >
                                                Remove
                                              </Button>
                                            ) : null}
                                          </Stack>
                                        );
                                      })}
                                      <Box>
                                        <Button
                                          type="button"
                                          size="small"
                                          variant="outlined"
                                          startIcon={<AddIcon />}
                                          onClick={() => {
                                            const brackets = currentCfg.brackets ?? [];
                                            const len = brackets.length;
                                            const prevEntry =
                                              len >= 2 ? brackets[len - 2] : undefined;
                                            const lastEntry =
                                              len >= 1 ? brackets[len - 1] : undefined;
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
                                          Add Bracket Tier
                                        </Button>
                                      </Box>
                                    </Stack>
                                  ) : null}
                                </Stack>
                              </AccordionDetails>
                            </Accordion>
                          );
                        })()}

                        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
                          <Button
                            type="submit"
                            variant="contained"
                            startIcon={<SaveIcon />}
                            disabled={savingHousehold}
                          >
                            {savingHousehold ? 'Saving...' : 'Save Household & State Settings'}
                          </Button>
                        </Box>
                      </Stack>
                    </Box>
                  </CardContent>
                </Card>
              )}
            </Stack>
          ) : null}

          {/* 1. Account Registry */}
          {showSection('accounts') ? (
            <Stack component="section" spacing={2.5} aria-labelledby="settings-accounts-heading">
              <SectionHeader kicker="accounts" title={`1. Account Registry (${accounts.length})`} />

              <Alert severity="info">
                <strong>Tax wrapper treatment:</strong> <strong>Taxable</strong> accounts feed
                Federal &amp; State investment income. <strong>HSA</strong> accounts are{' '}
                <strong>Federal-exempt / California-taxable</strong> (CA non-conformity).{' '}
                <strong>401(k)/IRA</strong>, <strong>Roth</strong>, <strong>529</strong>, and{' '}
                <strong>Credit Card</strong> accounts are excluded from current-year taxable income.
              </Alert>

              <Card>
                <CardHeader
                  title={
                    <Typography id="settings-accounts-heading" variant="subtitle1">
                      Registered Accounts
                    </Typography>
                  }
                  sx={{ pb: 1 }}
                />
                <Divider />
                <ResponsiveTableBox>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Institution</TableCell>
                        <TableCell>Account Name</TableCell>
                        <TableCell>Mask / Last 4</TableCell>
                        <TableCell>Owner</TableCell>
                        <TableCell>Tax Wrapper</TableCell>
                        <TableCell>Plan #</TableCell>
                        <TableCell>Notes</TableCell>
                        <TableCell align="right">Actions</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {loadingAccounts ? (
                        <TableRow>
                          <TableCell colSpan={8}>Loading accounts...</TableCell>
                        </TableRow>
                      ) : accounts.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={8}>
                            No accounts registered yet. Add one below.
                          </TableCell>
                        </TableRow>
                      ) : (
                        accounts.map((acct) => {
                          const isEditing = editingAccountId === acct.id;
                          const isSaving = savingAccountId === acct.id;
                          return (
                            <TableRow key={acct.id}>
                              <TableCell>{acct.institution}</TableCell>
                              <TableCell sx={{ minWidth: 160 }}>
                                {isEditing ? (
                                  <TextField
                                    fullWidth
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
                              </TableCell>
                              <TableCell className="mono-value">
                                {getAccountMaskDisplay(acct)}
                              </TableCell>
                              <TableCell sx={{ minWidth: 150 }}>
                                {isEditing ? (
                                  <Select
                                    fullWidth
                                    aria-label="Edit account owner"
                                    value={editAccountForm.owner}
                                    onChange={(e) =>
                                      setEditAccountForm((prev) => ({
                                        ...prev,
                                        owner: e.target.value,
                                      }))
                                    }
                                    disabled={isSaving}
                                  >
                                    {OWNER_OPTIONS.map((opt) => (
                                      <MenuItem key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </MenuItem>
                                    ))}
                                  </Select>
                                ) : (
                                  <StatusChip label={OWNER_LABELS[acct.owner] || acct.owner} />
                                )}
                              </TableCell>
                              <TableCell sx={{ minWidth: 190 }}>
                                {isEditing ? (
                                  <Select
                                    fullWidth
                                    aria-label="Edit tax wrapper"
                                    value={editAccountForm.tax_wrapper}
                                    onChange={(e) =>
                                      setEditAccountForm((prev) => ({
                                        ...prev,
                                        tax_wrapper: e.target.value,
                                      }))
                                    }
                                    disabled={isSaving}
                                  >
                                    {WRAPPER_OPTIONS.map((opt) => (
                                      <MenuItem key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </MenuItem>
                                    ))}
                                  </Select>
                                ) : (
                                  <StatusChip
                                    label={WRAPPER_LABELS[acct.tax_wrapper] || acct.tax_wrapper}
                                    color="primary"
                                  />
                                )}
                              </TableCell>
                              <TableCell className="mono-value">
                                {acct.plan_number || '—'}
                              </TableCell>
                              <TableCell sx={{ minWidth: 160 }}>
                                {isEditing ? (
                                  <TextField
                                    fullWidth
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
                              </TableCell>
                              <TableCell align="right">
                                {isEditing ? (
                                  <Stack
                                    direction="row"
                                    spacing={1}
                                    sx={{ justifyContent: 'flex-end' }}
                                  >
                                    <Button
                                      type="button"
                                      size="small"
                                      variant="contained"
                                      onClick={() => handleSaveAccountEdit(acct)}
                                      disabled={isSaving}
                                    >
                                      {isSaving ? 'Saving...' : 'Save'}
                                    </Button>
                                    <Button
                                      type="button"
                                      size="small"
                                      variant="text"
                                      onClick={cancelEditingAccount}
                                      disabled={isSaving}
                                    >
                                      Cancel
                                    </Button>
                                  </Stack>
                                ) : (
                                  <Button
                                    type="button"
                                    size="small"
                                    variant="outlined"
                                    onClick={() => startEditingAccount(acct)}
                                  >
                                    Edit
                                  </Button>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })
                      )}
                    </TableBody>
                  </Table>
                </ResponsiveTableBox>
              </Card>

              <Accordion variant="outlined" disableGutters defaultExpanded={false}>
                <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    + Add Account
                  </Typography>
                </AccordionSummary>
                <AccordionDetails>
                  <Box component="form" onSubmit={handleCreateAccount} noValidate>
                    <Stack spacing={2}>
                      <Box
                        sx={{
                          display: 'grid',
                          gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' },
                          gap: 2,
                        }}
                      >
                        <TextField
                          id="acct-institution"
                          label="Institution"
                          fullWidth
                          placeholder="e.g. Fidelity, Bank of America"
                          value={newAccount.institution}
                          onChange={(e) =>
                            setNewAccount((prev) => ({ ...prev, institution: e.target.value }))
                          }
                          disabled={creatingAccount}
                        />
                        <TextField
                          id="acct-name"
                          label="Account Name"
                          fullWidth
                          placeholder="e.g. Individual Brokerage"
                          value={newAccount.account_label}
                          onChange={(e) =>
                            setNewAccount((prev) => ({ ...prev, account_label: e.target.value }))
                          }
                          disabled={creatingAccount}
                        />
                        <TextField
                          id="acct-last4"
                          label="Last 4 / Mask"
                          fullWidth
                          placeholder="e.g. 1234"
                          value={newAccount.account_last4}
                          onChange={(e) =>
                            setNewAccount((prev) => ({ ...prev, account_last4: e.target.value }))
                          }
                          disabled={creatingAccount}
                          slotProps={{ htmlInput: { maxLength: 12 } }}
                        />
                        <FormControl fullWidth disabled={creatingAccount}>
                          <InputLabel id="acct-owner-label">Owner</InputLabel>
                          <Select
                            labelId="acct-owner-label"
                            id="acct-owner"
                            label="Owner"
                            value={newAccount.owner}
                            onChange={(e) =>
                              setNewAccount((prev) => ({
                                ...prev,
                                owner: e.target.value,
                              }))
                            }
                          >
                            {OWNER_OPTIONS.map((opt) => (
                              <MenuItem key={opt.value} value={opt.value}>
                                {opt.label}
                              </MenuItem>
                            ))}
                          </Select>
                        </FormControl>
                        <FormControl fullWidth disabled={creatingAccount}>
                          <InputLabel id="acct-wrapper-label">Tax Wrapper</InputLabel>
                          <Select
                            labelId="acct-wrapper-label"
                            id="acct-wrapper"
                            label="Tax Wrapper"
                            value={newAccount.tax_wrapper}
                            onChange={(e) =>
                              setNewAccount((prev) => ({
                                ...prev,
                                tax_wrapper: e.target.value,
                              }))
                            }
                          >
                            {WRAPPER_OPTIONS.map((opt) => (
                              <MenuItem key={opt.value} value={opt.value}>
                                {opt.label}
                              </MenuItem>
                            ))}
                          </Select>
                        </FormControl>
                        <TextField
                          id="acct-plan"
                          label="Plan Number (optional)"
                          fullWidth
                          placeholder="e.g. PLAN-001"
                          value={newAccount.plan_number}
                          onChange={(e) =>
                            setNewAccount((prev) => ({ ...prev, plan_number: e.target.value }))
                          }
                          disabled={creatingAccount}
                          slotProps={{ htmlInput: { maxLength: 24 } }}
                        />
                      </Box>
                      <TextField
                        id="acct-notes"
                        label="Notes (optional)"
                        fullWidth
                        placeholder="Optional tax assumptions or account notes"
                        value={newAccount.notes}
                        onChange={(e) =>
                          setNewAccount((prev) => ({ ...prev, notes: e.target.value }))
                        }
                        disabled={creatingAccount}
                      />
                      <Box>
                        <Button
                          type="submit"
                          variant="contained"
                          startIcon={<AddIcon />}
                          disabled={creatingAccount}
                        >
                          {creatingAccount ? 'Adding Account...' : 'Add Account'}
                        </Button>
                      </Box>
                    </Stack>
                  </Box>
                </AccordionDetails>
              </Accordion>
            </Stack>
          ) : null}

          {/* 2. Prior-Year Return (Safe Harbor Basis) */}
          {showSection('prior') ? (
            <Stack component="section" spacing={2.5} aria-labelledby="settings-prior-heading">
              <SectionHeader
                title="2. Prior-Year Return (Safe Harbor Basis)"
                action={
                  <FormControl sx={{ minWidth: 140 }} disabled={loadingPrior || savingPrior}>
                    <InputLabel id="prior-year-select-label">Prior Tax Year</InputLabel>
                    <Select
                      labelId="prior-year-select-label"
                      id="prior-year-select"
                      label="Prior Tax Year"
                      value={String(priorYear)}
                      onChange={(e) => setPriorYear(Number.parseInt(e.target.value, 10))}
                    >
                      {priorYearOptions.map((yr) => (
                        <MenuItem key={yr} value={String(yr)}>
                          {yr}
                        </MenuItem>
                      ))}
                    </Select>
                  </FormControl>
                }
              />

              {!priorForm.confirmed ? (
                <Alert severity="warning">
                  Safe Harbor defaults to 90% of current-year projected tax until confirmed.
                </Alert>
              ) : (
                <Alert severity="success">
                  {priorYear} prior-year return figures are confirmed and active for Safe Harbor
                  calculations.
                </Alert>
              )}

              <Card>
                <CardHeader
                  title={
                    <Typography id="settings-prior-heading" variant="subtitle1">
                      {priorYear} Return Figures ({loadingPrior ? 'Loading...' : 'MFJ Basis'})
                    </Typography>
                  }
                  sx={{ pb: 1 }}
                />
                <Divider />
                <CardContent>
                  <Box component="form" onSubmit={handleSavePriorYear} noValidate>
                    <Stack spacing={2.5}>
                      <Box
                        sx={{
                          display: 'grid',
                          gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' },
                          gap: 2,
                        }}
                      >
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
                          onChange={(val) =>
                            setPriorForm((prev) => ({ ...prev, fed_total_tax: val }))
                          }
                          disabled={loadingPrior || savingPrior}
                        />
                        <DollarInputField
                          id="prior-ca-agi"
                          label="California AGI ($)"
                          value={priorForm.ca_agi}
                          onChange={(val) => setPriorForm((prev) => ({ ...prev, ca_agi: val }))}
                          disabled={loadingPrior || savingPrior}
                        />
                        <DollarInputField
                          id="prior-ca-tax"
                          label="California Total Tax ($)"
                          value={priorForm.ca_total_tax}
                          onChange={(val) =>
                            setPriorForm((prev) => ({ ...prev, ca_total_tax: val }))
                          }
                          disabled={loadingPrior || savingPrior}
                        />
                        <DollarInputField
                          id="prior-ny-agi"
                          label="New York AGI ($)"
                          value={priorForm.ny_agi}
                          onChange={(val) => setPriorForm((prev) => ({ ...prev, ny_agi: val }))}
                          disabled={loadingPrior || savingPrior}
                        />
                        <DollarInputField
                          id="prior-ny-tax"
                          label="New York Total Tax ($)"
                          value={priorForm.ny_total_tax}
                          onChange={(val) =>
                            setPriorForm((prev) => ({ ...prev, ny_total_tax: val }))
                          }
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
                      </Box>

                      <TextField
                        id="prior-notes"
                        label="Notes"
                        fullWidth
                        placeholder="e.g. From filed Form 1040 Line 11 & Line 24"
                        value={priorForm.notes}
                        onChange={(e) =>
                          setPriorForm((prev) => ({ ...prev, notes: e.target.value }))
                        }
                        disabled={loadingPrior || savingPrior}
                      />

                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: 2,
                        }}
                      >
                        <FormControlLabel
                          control={
                            <Checkbox
                              checked={priorForm.confirmed}
                              onChange={(e) =>
                                setPriorForm((prev) => ({ ...prev, confirmed: e.target.checked }))
                              }
                              disabled={loadingPrior || savingPrior}
                            />
                          }
                          label={`Confirmed against filed ${priorYear} tax return`}
                        />

                        <Button
                          type="submit"
                          variant="contained"
                          startIcon={<SaveIcon />}
                          disabled={loadingPrior || savingPrior}
                        >
                          {savingPrior ? 'Saving...' : `Save ${priorYear} Prior-Year Return`}
                        </Button>
                      </Box>
                    </Stack>
                  </Box>
                </CardContent>
              </Card>
            </Stack>
          ) : null}

          {/* 3. Tax Year Brackets & Rules */}
          {showSection('config') ? (
            <Stack component="section" spacing={2.5} aria-labelledby="settings-config-heading">
              <SectionHeader
                title="3. Tax Year Brackets & Rules"
                action={
                  <>
                    <StatusChip
                      label={isDefaultTaxConfig ? 'Built-in Default' : 'Custom Saved'}
                      color={isDefaultTaxConfig ? 'default' : 'success'}
                    />
                    <FormControl
                      sx={{ minWidth: 120 }}
                      disabled={loadingTaxConfig || savingTaxConfig}
                    >
                      <InputLabel id="cfg-year-select-label">Tax Year</InputLabel>
                      <Select
                        labelId="cfg-year-select-label"
                        id="cfg-year-select"
                        label="Tax Year"
                        value={String(cfgYear)}
                        onChange={(e) => setCfgYear(Number.parseInt(e.target.value, 10))}
                      >
                        {configYearOptions.map((yr) => (
                          <MenuItem key={yr} value={String(yr)}>
                            {yr}
                          </MenuItem>
                        ))}
                      </Select>
                    </FormControl>
                  </>
                }
              />

              {hasUncertainMetadata ? (
                <Alert severity="warning">
                  <Box component="span" sx={{ fontWeight: 700, mr: 0.75 }}>
                    [uncertain]
                  </Box>
                  {rawTaxConfig?.derived_note
                    ? rawTaxConfig.derived_note
                    : `Tax year ${cfgYear} includes indexed constant(s) marked uncertain:`}{' '}
                  {uncertainFields.length > 0 ? (
                    <Box component="strong" className="mono-value">
                      {uncertainFields.join(', ')}
                    </Box>
                  ) : null}
                </Alert>
              ) : null}

              {loadingTaxConfig || !taxConfigForm ? (
                <Card>
                  <CardContent>
                    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                      <CircularProgress size={20} />
                      <Typography variant="body2" color="text.secondary">
                        Loading {cfgYear} tax configuration...
                      </Typography>
                    </Stack>
                  </CardContent>
                </Card>
              ) : (
                <Stack spacing={2.5}>
                  <Card>
                    <CardHeader
                      title={
                        <Typography id="settings-config-heading" variant="subtitle1">
                          {cfgYear} Deductions, Caps, Rates &amp; Safe Harbor Thresholds
                        </Typography>
                      }
                      sx={{ pb: 1 }}
                    />
                    <Divider />
                    <CardContent>
                      <Box component="form" onSubmit={handleSaveTaxConfig} noValidate>
                        <Stack spacing={2.5}>
                          <Box
                            sx={{
                              display: 'grid',
                              gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' },
                              gap: 2,
                            }}
                          >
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
                                uncertainFields.includes('oasdi_wage_base_cents')
                                  ? '[uncertain]'
                                  : null
                              }
                            />
                            <TextField
                              id="cfg-ca-sdi-rate"
                              label="CA SDI Rate (decimal fraction)"
                              fullWidth
                              value={taxConfigForm.ca_sdi_rate}
                              onChange={(e) =>
                                setTaxConfigForm((prev) =>
                                  prev ? { ...prev, ca_sdi_rate: e.target.value } : prev,
                                )
                              }
                              disabled={savingTaxConfig}
                              helperText={`Current: ${formatRatePercent(
                                taxConfigForm.ca_sdi_rate,
                              )} (uncapped)`}
                              slotProps={{ htmlInput: { inputMode: 'decimal' } }}
                            />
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
                            <TextField
                              id="cfg-sh-pct"
                              label="Safe Harbor High-Income Multiplier"
                              fullWidth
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
                              helperText="Statutory Fed/CA/NY high-income prior-year factor (e.g. 1.10 = 110%)"
                              slotProps={{ htmlInput: { inputMode: 'decimal' } }}
                            />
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
                          </Box>

                          <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <Button
                              type="submit"
                              variant="contained"
                              startIcon={<SaveIcon />}
                              disabled={savingTaxConfig}
                            >
                              {savingTaxConfig ? 'Saving...' : `Save ${cfgYear} Tax Config`}
                            </Button>
                          </Box>
                        </Stack>
                      </Box>
                    </CardContent>
                  </Card>

                  <Box
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: { xs: '1fr', lg: 'repeat(2, minmax(0, 1fr))' },
                      gap: 2,
                    }}
                  >
                    <BracketScheduleCard
                      title={`${cfgYear} Federal Ordinary Brackets (MFJ)`}
                      brackets={rawTaxConfig?.fed_ordinary_brackets}
                      disabled={savingTaxConfig}
                      onChangeBrackets={(next) =>
                        setRawTaxConfig((prev) =>
                          prev ? { ...prev, fed_ordinary_brackets: next } : prev,
                        )
                      }
                    />
                    <BracketScheduleCard
                      title={`${cfgYear} Federal LTCG / Qualified Brackets (MFJ)`}
                      brackets={rawTaxConfig?.fed_ltcg_brackets}
                      disabled={savingTaxConfig}
                      onChangeBrackets={(next) =>
                        setRawTaxConfig((prev) =>
                          prev ? { ...prev, fed_ltcg_brackets: next } : prev,
                        )
                      }
                    />
                    <BracketScheduleCard
                      title={`${cfgYear} California Resident Brackets (MFJ)`}
                      brackets={rawTaxConfig?.ca_brackets}
                      disabled={savingTaxConfig}
                      onChangeBrackets={(next) =>
                        setRawTaxConfig((prev) => (prev ? { ...prev, ca_brackets: next } : prev))
                      }
                    />
                    <BracketScheduleCard
                      title={`${cfgYear} New York Brackets (MFJ)`}
                      brackets={rawTaxConfig?.ny_brackets}
                      disabled={savingTaxConfig}
                      onChangeBrackets={(next) =>
                        setRawTaxConfig((prev) => (prev ? { ...prev, ny_brackets: next } : prev))
                      }
                    />
                  </Box>
                </Stack>
              )}
            </Stack>
          ) : null}

          {/* 4. Custom Label Mappings */}
          {showSection('mappings') ? (
            <Stack component="section" spacing={2.5} aria-labelledby="settings-mappings-heading">
              <SectionHeader
                kicker="label_mappings"
                title={`4. Custom Label Mappings (${labelMappings.length})`}
              />

              <Card>
                <CardHeader
                  title={
                    <Typography id="settings-mappings-heading" variant="subtitle1">
                      Saved Label Overrides
                    </Typography>
                  }
                  sx={{ pb: 1 }}
                />
                <Divider />
                <ResponsiveTableBox>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Institution</TableCell>
                        <TableCell>Raw Label</TableCell>
                        <TableCell>Category</TableCell>
                        <TableCell>Fed</TableCell>
                        <TableCell>CA</TableCell>
                        <TableCell>NY</TableCell>
                        <TableCell>FICA</TableCell>
                        <TableCell>Explanation</TableCell>
                        <TableCell align="right">Actions</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {loadingMappings ? (
                        <TableRow>
                          <TableCell colSpan={9}>Loading label mappings...</TableCell>
                        </TableRow>
                      ) : labelMappings.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={9}>No custom label mappings saved yet.</TableCell>
                        </TableRow>
                      ) : (
                        labelMappings.map((m) => (
                          <TableRow key={m.id || `${m.institution}-${m.raw_label}`}>
                            <TableCell>{m.institution}</TableCell>
                            <TableCell className="mono-value">{m.raw_label}</TableCell>
                            <TableCell className="mono-value">
                              {m.mapped_category || m.category}
                            </TableCell>
                            <TableCell>{m.taxable_fed ? 'Yes' : 'No'}</TableCell>
                            <TableCell>{m.taxable_ca ? 'Yes' : 'No'}</TableCell>
                            <TableCell>{m.taxable_ny ? 'Yes' : 'No'}</TableCell>
                            <TableCell>{m.taxable_fica ? 'Yes' : 'No'}</TableCell>
                            <TableCell>{m.explanation || '—'}</TableCell>
                            <TableCell align="right">
                              <Button
                                type="button"
                                size="small"
                                variant="outlined"
                                onClick={() => handleLoadMappingIntoForm(m)}
                              >
                                Edit
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </ResponsiveTableBox>
              </Card>

              <Accordion
                variant="outlined"
                disableGutters
                expanded={mappingEditorOpen}
                onChange={(_e, expanded) => setMappingEditorOpen(expanded)}
              >
                <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    + Add or Update Label Mapping
                  </Typography>
                </AccordionSummary>
                <AccordionDetails>
                  <Box component="form" onSubmit={handleSaveLabelMapping} noValidate>
                    <Stack spacing={2}>
                      <Box
                        sx={{
                          display: 'grid',
                          gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' },
                          gap: 2,
                        }}
                      >
                        <TextField
                          id="map-institution"
                          label="Institution"
                          fullWidth
                          placeholder="e.g. Employer Name"
                          value={mappingForm.institution}
                          onChange={(e) =>
                            setMappingForm((prev) => ({ ...prev, institution: e.target.value }))
                          }
                          disabled={savingMapping}
                        />
                        <TextField
                          id="map-raw-label"
                          label="Raw Label"
                          fullWidth
                          placeholder="Exact label from payslip or PDF"
                          value={mappingForm.raw_label}
                          onChange={(e) =>
                            setMappingForm((prev) => ({ ...prev, raw_label: e.target.value }))
                          }
                          disabled={savingMapping}
                        />
                        <Autocomplete
                          freeSolo
                          options={COMMON_CATEGORIES}
                          inputValue={mappingForm.mapped_category}
                          onInputChange={(_e, value) =>
                            setMappingForm((prev) => ({ ...prev, mapped_category: value }))
                          }
                          disabled={savingMapping}
                          renderInput={(params) => (
                            <TextField
                              {...params}
                              id="map-category"
                              label="Mapped Category"
                              placeholder="e.g. wages, pretax_401k"
                            />
                          )}
                        />
                        <TextField
                          id="map-explanation"
                          label="Explanation (optional)"
                          fullWidth
                          placeholder="Reason for override"
                          value={mappingForm.explanation}
                          onChange={(e) =>
                            setMappingForm((prev) => ({ ...prev, explanation: e.target.value }))
                          }
                          disabled={savingMapping}
                        />
                      </Box>

                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: 2,
                        }}
                      >
                        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                          <FormControlLabel
                            control={
                              <Checkbox
                                checked={mappingForm.taxable_fed}
                                onChange={(e) =>
                                  setMappingForm((prev) => ({
                                    ...prev,
                                    taxable_fed: e.target.checked,
                                  }))
                                }
                                disabled={savingMapping}
                              />
                            }
                            label="Taxable Fed"
                          />
                          <FormControlLabel
                            control={
                              <Checkbox
                                checked={mappingForm.taxable_ca}
                                onChange={(e) =>
                                  setMappingForm((prev) => ({
                                    ...prev,
                                    taxable_ca: e.target.checked,
                                  }))
                                }
                                disabled={savingMapping}
                              />
                            }
                            label="Taxable CA"
                          />
                          <FormControlLabel
                            control={
                              <Checkbox
                                checked={mappingForm.taxable_ny}
                                onChange={(e) =>
                                  setMappingForm((prev) => ({
                                    ...prev,
                                    taxable_ny: e.target.checked,
                                  }))
                                }
                                disabled={savingMapping}
                              />
                            }
                            label="Taxable NY"
                          />
                          <FormControlLabel
                            control={
                              <Checkbox
                                checked={mappingForm.taxable_fica}
                                onChange={(e) =>
                                  setMappingForm((prev) => ({
                                    ...prev,
                                    taxable_fica: e.target.checked,
                                  }))
                                }
                                disabled={savingMapping}
                              />
                            }
                            label="Taxable FICA"
                          />
                        </Stack>

                        <Button
                          type="submit"
                          variant="contained"
                          startIcon={<SaveIcon />}
                          disabled={savingMapping}
                        >
                          {savingMapping ? 'Saving...' : 'Save Label Mapping'}
                        </Button>
                      </Box>
                    </Stack>
                  </Box>
                </AccordionDetails>
              </Accordion>
            </Stack>
          ) : null}

          {/* 5. Wealth Integrations & Account Linking */}
          {showSection('integrations') ? (
            <IntegrationsSection
              ownerLabels={{
                user: householdForm.userDisplayName || propOwnerLabels?.user || 'Primary',
                spouse: householdForm.spouseDisplayName || propOwnerLabels?.spouse || 'Spouse',
                joint: householdForm.jointDisplayName || propOwnerLabels?.joint || 'Joint',
              }}
              accounts={accounts}
              onAccountsChanged={async () => {
                await refreshAccounts();
                notifyChanged();
              }}
              onSummaryChange={setIntegrationsSummary}
            />
          ) : null}
        </Box>
      </Box>
    </Stack>
  );
}
