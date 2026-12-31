import AddIcon from '@mui/icons-material/Add';
import CloseIcon from '@mui/icons-material/Close';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import RefreshIcon from '@mui/icons-material/Refresh';
import TrendingUpIcon from '@mui/icons-material/TrendingUp';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Collapse from '@mui/material/Collapse';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type {
  EnrichedRsuGrant,
  GrantOwnerRole,
  RsuVestRecord,
  StockQuoteRecord,
  VestStatus,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type AddRsuVestPayload,
  addRsuVest,
  createRsuGrant,
  deleteRsuVest,
  fetchSingleRsuQuote,
  getErrorMessage,
  getRsuPrices,
  listRsuGrants,
  type OwnerLabels,
  refreshRsuPrices,
  updateRsuGrant,
  updateRsuVest,
} from '../../api/client';
import {
  KpiCard,
  ResponsiveTableBox,
  SectionHeader,
  StatusChip,
} from '../../shared/components/UiPrimitives';
import {
  formatCurrency,
  formatDollarsInput,
  formatPercent,
  parseDollarsToCents,
} from '../../shared/formatters';
import ImportVestingPdfModal from './ImportVestingPdfModal';

type ExtendedVest = RsuVestRecord & {
  tax_year?: number | null;
  gross_shares?: string | number;
  vest_price_cents?: number | null;
  actual_total_taxes_cents?: number | null;
  sold_to_cover_shares?: string | null;
  vest_source?: string | null;
};

type ExtendedGrant = Omit<EnrichedRsuGrant, 'vests'> & {
  grant_identifier?: string;
  company?: string;
  default_share_price_cents?: number | null;
  vests: ExtendedVest[];
};

interface NewGrantDraft {
  owner: GrantOwnerRole;
  grantIdentifier: string;
  company: string;
  ticker: string;
  caAllocationPct: string;
  nyAllocationPct: string;
  caWorkdays: string;
  nyWorkdays: string;
  totalWorkdays: string;
  defaultSharePrice: string;
  notes: string;
}

interface GrantEditDraft {
  ticker: string;
  caAllocationPct: string;
  nyAllocationPct: string;
  caWorkdays: string;
  nyWorkdays: string;
  totalWorkdays: string;
  defaultSharePrice: string;
  notes: string;
}

interface VestEditDraft {
  vestPrice: string;
  actualTaxes: string;
  status: VestStatus;
}

interface NewVestDraft {
  vestDate: string;
  grossShares: string;
  vestPrice: string;
  status: VestStatus;
}

interface WorkdayPayload {
  ny_workdays: number | null;
  total_workdays: number | null;
  ca_allocation_pct: number;
  ny_allocation_pct: number;
}

function getOwnerLabel(owner: GrantOwnerRole | string, ownerLabels?: OwnerLabels): string {
  if (owner === 'spouse') {
    return ownerLabels?.spouse || 'Spouse';
  }
  return ownerLabels?.user || 'Primary';
}

function normalizeVestStatus(status: string | null | undefined): VestStatus {
  if (status === 'vested') {
    return 'vested';
  }
  return 'projected';
}

function getVestTaxYear(vest: ExtendedVest): number | null {
  if (vest?.tax_year !== undefined && vest?.tax_year !== null) {
    return Number(vest.tax_year);
  }
  const raw = String(vest?.vest_date || '');
  if (raw.length >= 4) {
    const parsed = Number.parseInt(raw.slice(0, 4), 10);
    if (Number.isInteger(parsed)) {
      return parsed;
    }
  }
  return null;
}

function getVestShares(vest: ExtendedVest): number {
  const raw = vest?.shares ?? vest?.gross_shares ?? 0;
  const num = Number(raw);
  return Number.isFinite(num) ? num : 0;
}

function getVestPriceCents(vest: ExtendedVest, grant: ExtendedGrant): number {
  if (vest?.actual_fmv_cents !== undefined && vest?.actual_fmv_cents !== null) {
    return Number(vest.actual_fmv_cents);
  }
  if (vest?.vest_price_cents !== undefined && vest?.vest_price_cents !== null) {
    return Number(vest.vest_price_cents);
  }
  const grantDefault = grant?.assumed_share_price_cents ?? grant?.default_share_price_cents;
  if (grantDefault !== undefined && grantDefault !== null) {
    return Number(grantDefault);
  }
  return 0;
}

function computeEstimatedGrossCents(
  vest: ExtendedVest,
  grant: ExtendedGrant,
  overridePriceCents: number | null,
): number {
  const shares = getVestShares(vest);
  if (overridePriceCents !== null && overridePriceCents !== undefined) {
    return Math.round(shares * overridePriceCents);
  }
  const status = normalizeVestStatus(vest?.status);
  if (
    status === 'vested' &&
    vest?.actual_gross_cents !== undefined &&
    vest?.actual_gross_cents !== null
  ) {
    return Number(vest.actual_gross_cents);
  }
  const priceCents = getVestPriceCents(vest, grant);
  return Math.round(shares * priceCents);
}

function computeWorkdayPayload(draft: {
  nyWorkdays: string;
  caWorkdays: string;
  totalWorkdays: string;
  caAllocationPct: string;
  nyAllocationPct: string;
}): WorkdayPayload {
  const nyStr = String(draft.nyWorkdays ?? '').trim();
  const caStr = String(draft.caWorkdays ?? '').trim();
  const totStr = String(draft.totalWorkdays ?? '').trim();

  const hasAnyWorkday = nyStr !== '' || caStr !== '' || totStr !== '';
  if (hasAnyWorkday) {
    const nyVal = nyStr === '' ? 0 : Number.parseInt(nyStr, 10);
    const caVal = caStr === '' ? null : Number.parseInt(caStr, 10);
    let totVal = totStr === '' ? null : Number.parseInt(totStr, 10);

    if (!Number.isInteger(nyVal) || nyVal < 0) {
      throw new Error('NY workdays must be a non-negative integer.');
    }
    if (totVal === null && caVal !== null) {
      if (!Number.isInteger(caVal) || caVal < 0) {
        throw new Error('CA workdays must be a non-negative integer.');
      }
      totVal = nyVal + caVal;
    }
    if (totVal === null || !Number.isInteger(totVal) || totVal <= 0) {
      throw new Error('Total workdays must be a positive integer when specifying workdays.');
    }
    if (nyVal > totVal) {
      throw new Error('NY workdays cannot exceed total workdays.');
    }

    const nyPct = Number(((nyVal / totVal) * 100).toFixed(4));
    const caPct = Number((100 - nyPct).toFixed(4));
    return {
      ny_workdays: nyVal,
      total_workdays: totVal,
      ny_allocation_pct: nyPct,
      ca_allocation_pct: caPct,
    };
  }

  const caPct = Number(String(draft.caAllocationPct ?? '').trim() || '100');
  const nyPct = Number(String(draft.nyAllocationPct ?? '').trim() || '0');
  if (!Number.isFinite(caPct) || caPct < 0 || caPct > 100) {
    throw new Error('CA allocation % must be between 0 and 100.');
  }
  if (!Number.isFinite(nyPct) || nyPct < 0 || nyPct > 100) {
    throw new Error('NY allocation % must be between 0 and 100.');
  }
  if (caPct + nyPct > 100.0001) {
    throw new Error('CA allocation % + NY allocation % cannot exceed 100%.');
  }

  return {
    ny_workdays: null,
    total_workdays: null,
    ca_allocation_pct: caPct,
    ny_allocation_pct: nyPct,
  };
}

const INITIAL_NEW_GRANT: NewGrantDraft = {
  owner: 'user',
  grantIdentifier: '',
  company: '',
  ticker: '',
  caAllocationPct: '100',
  nyAllocationPct: '0',
  caWorkdays: '',
  nyWorkdays: '',
  totalWorkdays: '',
  defaultSharePrice: '',
  notes: '',
};

export interface RsuGrantsViewProps {
  taxYear?: number | string | null;
  ownerLabels?: OwnerLabels;
  onDataChanged?: () => void | Promise<void>;
}

export default function RsuGrantsView({ taxYear, ownerLabels, onDataChanged }: RsuGrantsViewProps) {
  const [grants, setGrants] = useState<ExtendedGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [filterByTaxYear, setFilterByTaxYear] = useState(false);

  const [showAddGrant, setShowAddGrant] = useState(false);
  const [newGrant, setNewGrant] = useState<NewGrantDraft>(INITIAL_NEW_GRANT);
  const [creatingGrant, setCreatingGrant] = useState(false);

  const [editingGrantId, setEditingGrantId] = useState<number | null>(null);
  const [grantEditDraft, setGrantEditDraft] = useState<GrantEditDraft | null>(null);
  const [savingGrantId, setSavingGrantId] = useState<number | null>(null);

  const [vestDrafts, setVestDrafts] = useState<Record<number, VestEditDraft>>({});
  const [editingVestId, setEditingVestId] = useState<number | null>(null);
  const [savingVestId, setSavingVestId] = useState<number | null>(null);
  const [confirmDeleteVestId, setConfirmDeleteVestId] = useState<number | null>(null);
  const [deletingVestId, setDeletingVestId] = useState<number | null>(null);

  const [newVestDrafts, setNewVestDrafts] = useState<Record<number, NewVestDraft>>({});
  const [addingVestGrantId, setAddingVestGrantId] = useState<number | null>(null);
  const [addVestOpenGrantId, setAddVestOpenGrantId] = useState<number | null>(null);

  const [quotes, setQuotes] = useState<Record<string, StockQuoteRecord>>({});
  const [stockPriceEnabled, setStockPriceEnabled] = useState(true);
  const [refreshingPrices, setRefreshingPrices] = useState(false);
  const [pullingGrantId, setPullingGrantId] = useState<number | null>(null);
  const [fetchingNewQuote, setFetchingNewQuote] = useState(false);
  const [fetchingEditQuoteId, setFetchingEditQuoteId] = useState<number | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);

  const loadGrants = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [res, pricesRes] = await Promise.all([
        listRsuGrants(),
        getRsuPrices().catch(() => null),
      ]);
      const loaded = Array.isArray(res?.grants) ? res.grants : [];
      setGrants(loaded);
      if (pricesRes) {
        if (typeof pricesRes.stock_price_enabled === 'boolean') {
          setStockPriceEnabled(pricesRes.stock_price_enabled);
        }
        if (pricesRes.quotes && typeof pricesRes.quotes === 'object') {
          setQuotes(pricesRes.quotes);
        }
      }
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to load RSU grants.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadGrants();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadGrants]);

  const notifyChanged = useCallback(async () => {
    await loadGrants();
    if (typeof onDataChanged === 'function') {
      await onDataChanged();
    }
  }, [loadGrants, onDataChanged]);

  function getQuoteForTicker(ticker: string | null | undefined): StockQuoteRecord | null {
    const normalized = String(ticker ?? '')
      .trim()
      .toUpperCase();
    return normalized && quotes[normalized] ? quotes[normalized] : null;
  }

  async function handleRefreshAllPrices() {
    setError('');
    setNotice('');
    setRefreshingPrices(true);
    try {
      const res = await refreshRsuPrices({ apply_to_grants: true, force_refresh: true });
      if (typeof res.stock_price_enabled === 'boolean') {
        setStockPriceEnabled(res.stock_price_enabled);
      }
      if (res.quotes && typeof res.quotes === 'object') {
        setQuotes((prev) => ({ ...prev, ...res.quotes }));
      }
      const updatedCount = Array.isArray(res.updated_grant_ids) ? res.updated_grant_ids.length : 0;
      const errList = Array.isArray(res.errors) ? res.errors : [];
      const quoteCount = res.quotes ? Object.keys(res.quotes).length : 0;
      if (updatedCount > 0 && errList.length === 0) {
        setNotice(
          `Updated stock prices for ${updatedCount} grant${updatedCount === 1 ? '' : 's'}.`,
        );
      } else if (updatedCount > 0 && errList.length > 0) {
        const failedSummary = errList.map((e) => `${e.ticker}: ${e.error}`).join('; ');
        setNotice(
          `Updated ${updatedCount} grant${updatedCount === 1 ? '' : 's'}. Errors: ${failedSummary}`,
        );
      } else if (errList.length > 0) {
        const failedSummary = errList.map((e) => `${e.ticker}: ${e.error}`).join('; ');
        setError(`Stock price refresh errors: ${failedSummary}`);
      } else if (quoteCount > 0) {
        setNotice(`Fetched latest prices for ${quoteCount} ticker${quoteCount === 1 ? '' : 's'}.`);
      } else {
        setNotice('No grant tickers configured to refresh.');
      }
      await notifyChanged();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to refresh stock prices.'));
    } finally {
      setRefreshingPrices(false);
    }
  }

  async function handlePullGrantPrice(grant: ExtendedGrant) {
    const ticker = String(grant.ticker ?? '')
      .trim()
      .toUpperCase();
    if (!ticker) return;
    setError('');
    setNotice('');
    setPullingGrantId(grant.id);
    try {
      const res = await refreshRsuPrices({
        grant_id: grant.id,
        apply_to_grants: true,
        force_refresh: true,
      });
      if (res.quotes && typeof res.quotes === 'object') {
        setQuotes((prev) => ({ ...prev, ...res.quotes }));
      }
      const errList = Array.isArray(res.errors) ? res.errors : [];
      const fetched = res.quotes?.[ticker];
      if (fetched) {
        setNotice(`Updated ${ticker} price to ${formatCurrency(fetched.price_cents)}.`);
      } else if (errList.length > 0) {
        setError(errList.map((e) => `${e.ticker}: ${e.error}`).join('; '));
      } else {
        setNotice(`No quote returned for ${ticker}.`);
      }
      await notifyChanged();
    } catch (err: unknown) {
      setError(getErrorMessage(err, `Failed to pull price for ${ticker}.`));
    } finally {
      setPullingGrantId(null);
    }
  }

  async function handleFetchNewGrantPrice() {
    const ticker = newGrant.ticker.trim();
    if (!ticker) {
      setError('Enter a ticker symbol before fetching a price.');
      return;
    }
    setError('');
    setNotice('');
    setFetchingNewQuote(true);
    try {
      const res = await fetchSingleRsuQuote({ ticker });
      if (res?.quote) {
        setQuotes((prev) => ({ ...prev, [res.quote.ticker]: res.quote }));
        setNewGrant((prev) => ({
          ...prev,
          ticker: res.quote.ticker,
          defaultSharePrice: formatDollarsInput(res.quote.price_cents),
        }));
        setNotice(`Fetched ${res.quote.ticker} price: ${formatCurrency(res.quote.price_cents)}.`);
      }
    } catch (err: unknown) {
      setError(getErrorMessage(err, `Failed to fetch price for ${ticker}.`));
    } finally {
      setFetchingNewQuote(false);
    }
  }

  async function handleFetchEditGrantPrice(grantId: number) {
    if (!grantEditDraft) return;
    const ticker = grantEditDraft.ticker.trim();
    if (!ticker) {
      setError('Enter a ticker symbol before fetching a price.');
      return;
    }
    setError('');
    setNotice('');
    setFetchingEditQuoteId(grantId);
    try {
      const res = await fetchSingleRsuQuote({ ticker });
      if (res?.quote) {
        setQuotes((prev) => ({ ...prev, [res.quote.ticker]: res.quote }));
        setGrantEditDraft((prev) =>
          prev
            ? {
                ...prev,
                ticker: res.quote.ticker,
                defaultSharePrice: formatDollarsInput(res.quote.price_cents),
              }
            : prev,
        );
        setNotice(`Fetched ${res.quote.ticker} price: ${formatCurrency(res.quote.price_cents)}.`);
      }
    } catch (err: unknown) {
      setError(getErrorMessage(err, `Failed to fetch price for ${ticker}.`));
    } finally {
      setFetchingEditQuoteId(null);
    }
  }

  const activeTaxYearNum =
    taxYear !== undefined && taxYear !== null && taxYear !== '' && taxYear !== 'all'
      ? Number(taxYear)
      : null;

  const yearSummary = useMemo(() => {
    let totalGrossCents = 0;
    let nySourcedCents = 0;
    let vestCount = 0;
    for (const grant of grants) {
      const nyPct = Number(grant.effective_ny_pct ?? grant.ny_allocation_pct ?? 0);
      const vests = Array.isArray(grant.vests) ? grant.vests : [];
      for (const vest of vests) {
        const vYear = getVestTaxYear(vest);
        if (activeTaxYearNum !== null && vYear !== activeTaxYearNum) {
          continue;
        }
        const gross = computeEstimatedGrossCents(vest, grant, null);
        totalGrossCents += gross;
        nySourcedCents += Math.round((gross * nyPct) / 100);
        vestCount += 1;
      }
    }
    return { totalGrossCents, nySourcedCents, vestCount };
  }, [grants, activeTaxYearNum]);

  function handleNewGrantPctChange(field: 'nyAllocationPct' | 'caAllocationPct', value: string) {
    setNewGrant((prev) => {
      const next: NewGrantDraft = { ...prev, [field]: value };
      const num = Number(value);
      if (value.trim() !== '' && Number.isFinite(num) && num >= 0 && num <= 100) {
        if (field === 'nyAllocationPct') {
          next.caAllocationPct = String(Number((100 - num).toFixed(4)));
        } else if (field === 'caAllocationPct') {
          next.nyAllocationPct = String(Number((100 - num).toFixed(4)));
        }
      }
      return next;
    });
  }

  async function handleCreateGrant(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setNotice('');

    const grantLabel = newGrant.grantIdentifier.trim();
    if (!grantLabel) {
      setError('Grant identifier is required.');
      return;
    }

    let allocPayload: WorkdayPayload;
    try {
      allocPayload = computeWorkdayPayload(newGrant);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Invalid allocation.'));
      return;
    }

    const priceStr = newGrant.defaultSharePrice.trim();
    const assumedSharePriceCents = priceStr ? parseDollarsToCents(priceStr) : null;
    if (assumedSharePriceCents !== null && assumedSharePriceCents < 0) {
      setError('Default share price cannot be negative.');
      return;
    }

    setCreatingGrant(true);
    try {
      await createRsuGrant({
        owner: newGrant.owner,
        grant_label: grantLabel,
        employer: newGrant.company.trim() || '',
        ticker: newGrant.ticker.trim(),
        assumed_share_price_cents: assumedSharePriceCents,
        notes: newGrant.notes.trim() || null,
        ...allocPayload,
      });
      setNewGrant(INITIAL_NEW_GRANT);
      setShowAddGrant(false);
      setNotice(`Saved RSU grant "${grantLabel}".`);
      await notifyChanged();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to create RSU grant.'));
    } finally {
      setCreatingGrant(false);
    }
  }

  function startEditGrant(grant: ExtendedGrant) {
    const nyWd =
      grant.ny_workdays !== null && grant.ny_workdays !== undefined ? grant.ny_workdays : null;
    const totWd =
      grant.total_workdays !== null && grant.total_workdays !== undefined
        ? grant.total_workdays
        : null;
    const caWd = nyWd !== null && totWd !== null ? Math.max(0, totWd - nyWd) : '';
    const defaultPriceCents =
      grant.assumed_share_price_cents ?? grant.default_share_price_cents ?? null;

    setEditingGrantId(grant.id);
    setGrantEditDraft({
      ticker: grant.ticker || '',
      caAllocationPct: String(grant.effective_ca_pct ?? grant.ca_allocation_pct ?? 100),
      nyAllocationPct: String(grant.effective_ny_pct ?? grant.ny_allocation_pct ?? 0),
      caWorkdays: caWd === '' ? '' : String(caWd),
      nyWorkdays: nyWd !== null ? String(nyWd) : '',
      totalWorkdays: totWd !== null ? String(totWd) : '',
      defaultSharePrice:
        defaultPriceCents !== null && defaultPriceCents !== undefined
          ? formatDollarsInput(defaultPriceCents)
          : '',
      notes: grant.notes || '',
    });
  }

  function handleEditGrantPctChange(field: 'nyAllocationPct' | 'caAllocationPct', value: string) {
    setGrantEditDraft((prev) => {
      if (!prev) {
        return prev;
      }
      const next: GrantEditDraft = { ...prev, [field]: value };
      const num = Number(value);
      if (value.trim() !== '' && Number.isFinite(num) && num >= 0 && num <= 100) {
        if (field === 'nyAllocationPct') {
          next.caAllocationPct = String(Number((100 - num).toFixed(4)));
        } else if (field === 'caAllocationPct') {
          next.nyAllocationPct = String(Number((100 - num).toFixed(4)));
        }
      }
      return next;
    });
  }

  async function handleSaveGrantEdit(event: React.FormEvent<HTMLFormElement>, grantId: number) {
    event.preventDefault();
    if (!grantEditDraft) {
      return;
    }
    setError('');
    setNotice('');

    let allocPayload: WorkdayPayload;
    try {
      allocPayload = computeWorkdayPayload(grantEditDraft);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Invalid allocation.'));
      return;
    }

    const priceStr = grantEditDraft.defaultSharePrice.trim();
    const assumedSharePriceCents = priceStr ? parseDollarsToCents(priceStr) : null;
    if (assumedSharePriceCents !== null && assumedSharePriceCents < 0) {
      setError('Default share price cannot be negative.');
      return;
    }

    setSavingGrantId(grantId);
    try {
      await updateRsuGrant(grantId, {
        ticker: grantEditDraft.ticker.trim(),
        assumed_share_price_cents: assumedSharePriceCents,
        notes: grantEditDraft.notes.trim() || null,
        ...allocPayload,
      });
      setEditingGrantId(null);
      setGrantEditDraft(null);
      setNotice('Updated grant allocation and settings.');
      await notifyChanged();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to update RSU grant.'));
    } finally {
      setSavingGrantId(null);
    }
  }

  function getVestDraft(vest: ExtendedVest): VestEditDraft {
    const existing = vestDrafts[vest.id];
    if (existing) {
      return existing;
    }
    const priceCents = vest.actual_fmv_cents ?? vest.vest_price_cents ?? null;
    const taxesCents = vest.total_taxes_cents ?? vest.actual_total_taxes_cents ?? null;
    return {
      vestPrice:
        priceCents !== null && priceCents !== undefined ? formatDollarsInput(priceCents) : '',
      actualTaxes:
        taxesCents !== null && taxesCents !== undefined ? formatDollarsInput(taxesCents) : '',
      status: normalizeVestStatus(vest.status),
    };
  }

  function updateVestDraftField<K extends keyof VestEditDraft>(
    vest: ExtendedVest,
    field: K,
    value: VestEditDraft[K],
  ) {
    setVestDrafts((prev) => {
      const current = prev[vest.id] || getVestDraft(vest);
      return {
        ...prev,
        [vest.id]: {
          ...current,
          [field]: value,
        },
      };
    });
  }

  async function handleSaveVestRow(vest: ExtendedVest) {
    setError('');
    setNotice('');
    const draft = getVestDraft(vest);
    const priceTrimmed = draft.vestPrice.trim();
    const taxesTrimmed = draft.actualTaxes.trim();

    const actualFmvCents = priceTrimmed ? parseDollarsToCents(priceTrimmed) : null;
    const totalTaxesCents = taxesTrimmed ? parseDollarsToCents(taxesTrimmed) : null;

    if (actualFmvCents !== null && actualFmvCents < 0) {
      setError('Vest price cannot be negative.');
      return;
    }
    if (totalTaxesCents !== null && totalTaxesCents < 0) {
      setError('Actual taxes cannot be negative.');
      return;
    }

    const sharesNum = getVestShares(vest);
    const actualGrossCents =
      draft.status === 'vested' && actualFmvCents !== null
        ? Math.round(sharesNum * actualFmvCents)
        : null;

    setSavingVestId(vest.id);
    try {
      await updateRsuVest(vest.id, {
        actual_fmv_cents: actualFmvCents,
        actual_gross_cents: actualGrossCents,
        total_taxes_cents: totalTaxesCents,
        status: draft.status,
      });
      setVestDrafts((prev) => {
        const next = { ...prev };
        delete next[vest.id];
        return next;
      });
      setEditingVestId(null);
      setNotice(`Saved vest event on ${vest.vest_date}.`);
      await notifyChanged();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to update vest event.'));
    } finally {
      setSavingVestId(null);
    }
  }

  async function handleConfirmDeleteVest(vestId: number) {
    setError('');
    setNotice('');
    setDeletingVestId(vestId);
    try {
      await deleteRsuVest(vestId);
      setConfirmDeleteVestId(null);
      setEditingVestId(null);
      setNotice('Deleted RSU vest event.');
      await notifyChanged();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to delete vest event.'));
    } finally {
      setDeletingVestId(null);
    }
  }

  function getNewVestDraft(grant: ExtendedGrant): NewVestDraft {
    return (
      newVestDrafts[grant.id] || {
        vestDate: '',
        grossShares: '',
        vestPrice:
          grant.assumed_share_price_cents !== null && grant.assumed_share_price_cents !== undefined
            ? formatDollarsInput(grant.assumed_share_price_cents)
            : '',
        status: 'projected',
      }
    );
  }

  function updateNewVestField<K extends keyof NewVestDraft>(
    grant: ExtendedGrant,
    field: K,
    value: NewVestDraft[K],
  ) {
    setNewVestDrafts((prev) => ({
      ...prev,
      [grant.id]: {
        ...getNewVestDraft(grant),
        [field]: value,
      },
    }));
  }

  async function handleAddVest(event: React.FormEvent<HTMLFormElement>, grant: ExtendedGrant) {
    event.preventDefault();
    setError('');
    setNotice('');
    const draft = getNewVestDraft(grant);
    const vestDate = draft.vestDate.trim();
    const sharesStr = draft.grossShares.trim();
    const sharesNum = Number(sharesStr);

    if (!vestDate) {
      setError('Vest date is required.');
      return;
    }
    if (!sharesStr || !Number.isFinite(sharesNum) || sharesNum < 0) {
      setError('Gross shares must be a non-negative number.');
      return;
    }

    const priceTrimmed = draft.vestPrice.trim();
    const fmvCents = priceTrimmed ? parseDollarsToCents(priceTrimmed) : null;
    if (fmvCents !== null && fmvCents < 0) {
      setError('Vest price cannot be negative.');
      return;
    }

    const payload: AddRsuVestPayload = {
      vest_date: vestDate,
      shares: sharesStr,
      status: normalizeVestStatus(draft.status),
    };
    if (fmvCents !== null) {
      payload.actual_fmv_cents = fmvCents;
      if (payload.status === 'vested') {
        payload.actual_gross_cents = Math.round(sharesNum * fmvCents);
      }
    }

    setAddingVestGrantId(grant.id);
    try {
      await addRsuVest(grant.id, payload);
      setNewVestDrafts((prev) => {
        const next = { ...prev };
        delete next[grant.id];
        return next;
      });
      setAddVestOpenGrantId((prev) => (prev === grant.id ? null : prev));
      setNotice(
        `Added vest event on ${vestDate} to ${grant.grant_label || grant.grant_identifier}.`,
      );
      await notifyChanged();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to add vest event.'));
    } finally {
      setAddingVestGrantId(null);
    }
  }

  return (
    <Stack component="section" spacing={2.5} aria-label="RSU Grants and Vesting Schedule">
      <SectionHeader
        title="RSU Grants & Vesting Schedule"
        subtitle="Manage grant CA/NY workday sourcing allocations, actual Shareworks releases, and scheduled vests."
        action={
          <>
            {activeTaxYearNum !== null ? (
              <Button
                type="button"
                variant={filterByTaxYear ? 'contained' : 'outlined'}
                color={filterByTaxYear ? 'secondary' : 'inherit'}
                size="small"
                onClick={() => setFilterByTaxYear((prev) => !prev)}
              >
                {filterByTaxYear ? `Showing ${activeTaxYearNum} Only` : 'Showing All Years'}
              </Button>
            ) : null}
            <Button
              type="button"
              data-testid="import-shareworks-vesting-btn"
              variant="outlined"
              size="small"
              startIcon={<CloudUploadIcon />}
              onClick={() => setImportModalOpen(true)}
            >
              Import Shareworks PDF
            </Button>
            <Button
              type="button"
              data-testid="refresh-rsu-prices"
              variant="outlined"
              size="small"
              startIcon={<TrendingUpIcon />}
              onClick={handleRefreshAllPrices}
              disabled={refreshingPrices || loading || !stockPriceEnabled}
            >
              {refreshingPrices ? 'Updating Prices...' : 'Refresh Stock Prices'}
            </Button>
            <Button
              type="button"
              variant="outlined"
              size="small"
              startIcon={<RefreshIcon />}
              onClick={loadGrants}
              disabled={loading}
            >
              {loading ? 'Refreshing...' : 'Refresh'}
            </Button>
            <Button
              type="button"
              variant="contained"
              size="small"
              startIcon={showAddGrant ? <CloseIcon /> : <AddIcon />}
              onClick={() => setShowAddGrant((prev) => !prev)}
            >
              {showAddGrant ? 'Close Add RSU Grant' : '+ Add RSU Grant'}
            </Button>
          </>
        }
      />

      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: {
            xs: 'minmax(0, 1fr)',
            sm: 'repeat(2, minmax(0, 1fr))',
            md: 'repeat(4, minmax(0, 1fr))',
          },
          gap: 2,
        }}
      >
        <KpiCard label="Active Grants" value={String(grants.length)} />
        <KpiCard
          label={activeTaxYearNum !== null ? `${activeTaxYearNum} Vests` : 'Total Vests'}
          value={String(yearSummary.vestCount)}
        />
        <KpiCard label="Est. RSU Gross" value={formatCurrency(yearSummary.totalGrossCents)} />
        <KpiCard
          label="NY-Sourced RSU"
          value={formatCurrency(yearSummary.nySourcedCents)}
          highlight
          valueColor="primary"
        />
      </Box>

      {error ? (
        <Alert severity="error" role="alert" onClose={() => setError('')}>
          {error}
        </Alert>
      ) : null}

      {notice ? (
        <Alert severity="success" role="status" onClose={() => setNotice('')}>
          {notice}
        </Alert>
      ) : null}

      <Collapse in={showAddGrant} unmountOnExit>
        <Card>
          <CardHeader
            title="Add RSU Grant"
            slotProps={{ title: { variant: 'subtitle1' } }}
            sx={{ py: 1.5 }}
          />
          <Divider />
          <CardContent>
            <Box component="form" onSubmit={handleCreateGrant}>
              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: {
                    xs: 'minmax(0, 1fr)',
                    sm: 'repeat(2, minmax(0, 1fr))',
                    md: 'repeat(3, minmax(0, 1fr))',
                  },
                  gap: 2,
                }}
              >
                <FormControl fullWidth size="small">
                  <InputLabel id="new-grant-owner-label">Owner</InputLabel>
                  <Select<GrantOwnerRole>
                    labelId="new-grant-owner-label"
                    id="new-grant-owner"
                    label="Owner"
                    value={newGrant.owner}
                    onChange={(e) =>
                      setNewGrant((p) => ({
                        ...p,
                        owner: e.target.value === 'spouse' ? 'spouse' : 'user',
                      }))
                    }
                  >
                    <MenuItem value="user">{ownerLabels?.user || 'Primary'} (user)</MenuItem>
                    <MenuItem value="spouse">{ownerLabels?.spouse || 'Spouse'} (spouse)</MenuItem>
                  </Select>
                </FormControl>

                <TextField
                  id="new-grant-id"
                  label="Grant Identifier"
                  placeholder="e.g. GRANT-2026-01"
                  value={newGrant.grantIdentifier}
                  onChange={(e) => setNewGrant((p) => ({ ...p, grantIdentifier: e.target.value }))}
                  required
                  fullWidth
                />

                <TextField
                  id="new-grant-company"
                  label="Company"
                  placeholder="Employer Name"
                  value={newGrant.company}
                  onChange={(e) => setNewGrant((p) => ({ ...p, company: e.target.value }))}
                  fullWidth
                />

                <TextField
                  id="new-grant-ticker"
                  label="Ticker"
                  placeholder="e.g. ACME"
                  value={newGrant.ticker}
                  onChange={(e) => setNewGrant((p) => ({ ...p, ticker: e.target.value }))}
                  fullWidth
                />

                <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
                  <TextField
                    id="new-grant-price"
                    label="Default Share Price ($)"
                    placeholder="80.00"
                    value={newGrant.defaultSharePrice}
                    onChange={(e) =>
                      setNewGrant((p) => ({ ...p, defaultSharePrice: e.target.value }))
                    }
                    fullWidth
                  />
                  <Button
                    type="button"
                    data-testid="fetch-new-grant-price"
                    variant="outlined"
                    size="small"
                    onClick={handleFetchNewGrantPrice}
                    disabled={fetchingNewQuote || !newGrant.ticker.trim() || !stockPriceEnabled}
                    sx={{ whiteSpace: 'nowrap', height: 40, flexShrink: 0 }}
                  >
                    {fetchingNewQuote ? 'Fetching...' : 'Fetch Price'}
                  </Button>
                </Stack>

                <TextField
                  id="new-grant-ca-pct"
                  label="CA Allocation (%)"
                  type="number"
                  slotProps={{ htmlInput: { step: '0.01', min: '0', max: '100' } }}
                  value={newGrant.caAllocationPct}
                  onChange={(e) => handleNewGrantPctChange('caAllocationPct', e.target.value)}
                  fullWidth
                />

                <TextField
                  id="new-grant-ny-pct"
                  label="NY Allocation (%)"
                  type="number"
                  slotProps={{ htmlInput: { step: '0.01', min: '0', max: '100' } }}
                  value={newGrant.nyAllocationPct}
                  onChange={(e) => handleNewGrantPctChange('nyAllocationPct', e.target.value)}
                  fullWidth
                />

                <TextField
                  id="new-grant-ny-wd"
                  label="NY Workdays (optional)"
                  type="number"
                  placeholder="e.g. 60"
                  slotProps={{ htmlInput: { min: '0', step: '1' } }}
                  value={newGrant.nyWorkdays}
                  onChange={(e) => setNewGrant((p) => ({ ...p, nyWorkdays: e.target.value }))}
                  fullWidth
                />

                <TextField
                  id="new-grant-ca-wd"
                  label="CA Workdays (optional)"
                  type="number"
                  placeholder="e.g. 180"
                  slotProps={{ htmlInput: { min: '0', step: '1' } }}
                  value={newGrant.caWorkdays}
                  onChange={(e) => setNewGrant((p) => ({ ...p, caWorkdays: e.target.value }))}
                  fullWidth
                />

                <TextField
                  id="new-grant-tot-wd"
                  label="Total Workdays (optional)"
                  type="number"
                  placeholder="e.g. 240"
                  slotProps={{ htmlInput: { min: '1', step: '1' } }}
                  value={newGrant.totalWorkdays}
                  onChange={(e) => setNewGrant((p) => ({ ...p, totalWorkdays: e.target.value }))}
                  fullWidth
                />
              </Box>

              <TextField
                id="new-grant-notes"
                label="Notes"
                placeholder="Grant date, vesting cadence, or NY relocation sourcing notes"
                value={newGrant.notes}
                onChange={(e) => setNewGrant((p) => ({ ...p, notes: e.target.value }))}
                fullWidth
                sx={{ mt: 2 }}
              />

              <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end', mt: 2 }}>
                <Button
                  type="button"
                  variant="outlined"
                  onClick={() => setShowAddGrant(false)}
                  disabled={creatingGrant}
                >
                  Cancel
                </Button>
                <Button type="submit" variant="contained" disabled={creatingGrant}>
                  {creatingGrant ? 'Saving Grant...' : 'Save RSU Grant'}
                </Button>
              </Stack>
            </Box>
          </CardContent>
        </Card>
      </Collapse>

      {loading && grants.length === 0 ? (
        <Paper sx={{ p: 4, textAlign: 'center' }}>
          <Stack spacing={1.5} sx={{ alignItems: 'center' }}>
            <CircularProgress size={28} />
            <Typography variant="subtitle1" color="text.secondary">
              Loading RSU grants...
            </Typography>
          </Stack>
        </Paper>
      ) : grants.length === 0 ? (
        <Paper sx={{ p: 4, textAlign: 'center' }}>
          <Typography variant="h6" gutterBottom>
            No RSU grants yet
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Click &ldquo;+ Add RSU Grant&rdquo; above or parse a Shareworks RSU statement to
            populate grants and vests.
          </Typography>
        </Paper>
      ) : (
        <Stack spacing={2.5}>
          {grants.map((grant) => {
            const grantLabel = grant.grant_label || grant.grant_identifier || `Grant #${grant.id}`;
            const companyLabel = grant.employer || grant.company || 'Employer';
            const caPct = Number(grant.effective_ca_pct ?? grant.ca_allocation_pct ?? 100);
            const nyPct = Number(grant.effective_ny_pct ?? grant.ny_allocation_pct ?? 0);
            const defaultPriceCents =
              grant.assumed_share_price_cents ?? grant.default_share_price_cents ?? null;
            const hasWorkdays =
              grant.ny_workdays !== null &&
              grant.ny_workdays !== undefined &&
              grant.total_workdays !== null &&
              grant.total_workdays !== undefined;
            const caWorkdays = hasWorkdays
              ? Math.max(0, Number(grant.total_workdays) - Number(grant.ny_workdays))
              : null;

            const rawVests = Array.isArray(grant.vests) ? grant.vests : [];
            const sortedVests = [...rawVests]
              .filter((v) => {
                if (!filterByTaxYear || activeTaxYearNum === null) {
                  return true;
                }
                return getVestTaxYear(v) === activeTaxYearNum;
              })
              .sort((a, b) => String(a.vest_date || '').localeCompare(String(b.vest_date || '')));

            const isEditing = editingGrantId === grant.id;
            const isAddVestOpen = addVestOpenGrantId === grant.id;
            const newVestDraft = getNewVestDraft(grant);
            const liveQuote = getQuoteForTicker(grant.ticker);

            return (
              <Card key={grant.id} component="article">
                <Box
                  sx={{
                    px: 2,
                    py: 1.5,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 1.5,
                    borderBottom: 1,
                    borderColor: 'divider',
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={1}
                    useFlexGap
                    sx={{ alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}
                  >
                    <Typography variant="subtitle1" component="h3">
                      {grantLabel}
                    </Typography>
                    <StatusChip label={getOwnerLabel(grant.owner, ownerLabels)} />
                    <StatusChip
                      label={`${companyLabel}${grant.ticker ? ` (${grant.ticker})` : ''}`}
                    />
                    <StatusChip label={`CA: ${formatPercent(caPct)}`} color="success" />
                    <StatusChip
                      label={`NY: ${formatPercent(nyPct)}`}
                      color={nyPct > 0 ? 'warning' : 'default'}
                    />
                    {hasWorkdays ? (
                      <StatusChip
                        label={`Workdays: ${grant.ny_workdays} NY / ${caWorkdays} CA (${grant.total_workdays} total)`}
                      />
                    ) : null}
                    <StatusChip
                      label={`Default Price: ${
                        defaultPriceCents !== null ? formatCurrency(defaultPriceCents) : 'Not set'
                      }`}
                    />
                    {liveQuote ? (
                      <Tooltip
                        title={`Source: ${liveQuote.source} · Fetched: ${liveQuote.fetched_at}`}
                      >
                        <Chip
                          label={`Live: ${formatCurrency(liveQuote.price_cents)}`}
                          color="info"
                          variant="outlined"
                          sx={{ fontWeight: 600 }}
                        />
                      </Tooltip>
                    ) : null}
                  </Stack>

                  <Stack
                    direction="row"
                    spacing={1}
                    useFlexGap
                    sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                  >
                    {grant.ticker && grant.ticker.trim() && stockPriceEnabled ? (
                      <Button
                        type="button"
                        data-testid={`pull-grant-price-${grant.id}`}
                        variant="outlined"
                        size="small"
                        disabled={pullingGrantId === grant.id || refreshingPrices}
                        onClick={() => handlePullGrantPrice(grant)}
                      >
                        {pullingGrantId === grant.id ? 'Pulling...' : 'Pull Price'}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      data-testid={`toggle-add-vest-${grant.id}`}
                      variant={isAddVestOpen ? 'contained' : 'outlined'}
                      size="small"
                      onClick={() =>
                        setAddVestOpenGrantId((prev) => (prev === grant.id ? null : grant.id))
                      }
                    >
                      {isAddVestOpen ? 'Close Add Vest' : '+ Add Vest'}
                    </Button>
                    <Button
                      type="button"
                      variant={isEditing ? 'contained' : 'outlined'}
                      size="small"
                      onClick={() => {
                        if (isEditing) {
                          setEditingGrantId(null);
                          setGrantEditDraft(null);
                        } else {
                          startEditGrant(grant);
                        }
                      }}
                    >
                      {isEditing ? 'Cancel Edit' : 'Edit Allocation / Workdays'}
                    </Button>
                  </Stack>
                </Box>

                {grant.notes && !isEditing ? (
                  <Box
                    sx={{
                      px: 2,
                      py: 1,
                      borderBottom: 1,
                      borderColor: 'divider',
                      bgcolor: 'action.hover',
                    }}
                  >
                    <Typography variant="body2" color="text.secondary">
                      {grant.notes}
                    </Typography>
                  </Box>
                ) : null}

                <Collapse in={isEditing && Boolean(grantEditDraft)} unmountOnExit>
                  {grantEditDraft ? (
                    <Box
                      component="form"
                      onSubmit={(e) => handleSaveGrantEdit(e, grant.id)}
                      sx={{
                        p: 2,
                        borderBottom: 1,
                        borderColor: 'divider',
                        bgcolor: 'action.hover',
                      }}
                    >
                      <Box
                        sx={{
                          display: 'grid',
                          gridTemplateColumns: {
                            xs: 'minmax(0, 1fr)',
                            sm: 'repeat(2, minmax(0, 1fr))',
                            md: 'repeat(4, minmax(0, 1fr))',
                          },
                          gap: 2,
                        }}
                      >
                        <TextField
                          id={`edit-ca-pct-${grant.id}`}
                          label="CA Allocation (%)"
                          type="number"
                          slotProps={{ htmlInput: { step: '0.01', min: '0', max: '100' } }}
                          value={grantEditDraft.caAllocationPct}
                          onChange={(e) =>
                            handleEditGrantPctChange('caAllocationPct', e.target.value)
                          }
                          fullWidth
                        />

                        <TextField
                          id={`edit-ny-pct-${grant.id}`}
                          label="NY Allocation (%)"
                          type="number"
                          slotProps={{ htmlInput: { step: '0.01', min: '0', max: '100' } }}
                          value={grantEditDraft.nyAllocationPct}
                          onChange={(e) =>
                            handleEditGrantPctChange('nyAllocationPct', e.target.value)
                          }
                          fullWidth
                        />

                        <TextField
                          id={`edit-ny-wd-${grant.id}`}
                          label="NY Workdays"
                          type="number"
                          placeholder="Clear for % mode"
                          slotProps={{ htmlInput: { min: '0', step: '1' } }}
                          value={grantEditDraft.nyWorkdays}
                          onChange={(e) =>
                            setGrantEditDraft((p) => (p ? { ...p, nyWorkdays: e.target.value } : p))
                          }
                          fullWidth
                        />

                        <TextField
                          id={`edit-ca-wd-${grant.id}`}
                          label="CA Workdays"
                          type="number"
                          placeholder="Optional"
                          slotProps={{ htmlInput: { min: '0', step: '1' } }}
                          value={grantEditDraft.caWorkdays}
                          onChange={(e) =>
                            setGrantEditDraft((p) => (p ? { ...p, caWorkdays: e.target.value } : p))
                          }
                          fullWidth
                        />

                        <TextField
                          id={`edit-tot-wd-${grant.id}`}
                          label="Total Workdays"
                          type="number"
                          placeholder="Clear for % mode"
                          slotProps={{ htmlInput: { min: '1', step: '1' } }}
                          value={grantEditDraft.totalWorkdays}
                          onChange={(e) =>
                            setGrantEditDraft((p) =>
                              p ? { ...p, totalWorkdays: e.target.value } : p,
                            )
                          }
                          fullWidth
                        />

                        <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
                          <TextField
                            id={`edit-price-${grant.id}`}
                            label="Default Share Price ($)"
                            value={grantEditDraft.defaultSharePrice}
                            onChange={(e) =>
                              setGrantEditDraft((p) =>
                                p ? { ...p, defaultSharePrice: e.target.value } : p,
                              )
                            }
                            fullWidth
                          />
                          <Button
                            type="button"
                            data-testid={`fetch-edit-grant-price-${grant.id}`}
                            variant="outlined"
                            size="small"
                            onClick={() => handleFetchEditGrantPrice(grant.id)}
                            disabled={
                              fetchingEditQuoteId === grant.id ||
                              !grantEditDraft.ticker.trim() ||
                              !stockPriceEnabled
                            }
                            sx={{ whiteSpace: 'nowrap', height: 40, flexShrink: 0 }}
                          >
                            {fetchingEditQuoteId === grant.id ? 'Fetching...' : 'Fetch Price'}
                          </Button>
                        </Stack>

                        <TextField
                          id={`edit-ticker-${grant.id}`}
                          label="Ticker"
                          value={grantEditDraft.ticker}
                          onChange={(e) =>
                            setGrantEditDraft((p) => (p ? { ...p, ticker: e.target.value } : p))
                          }
                          fullWidth
                        />

                        <TextField
                          id={`edit-notes-${grant.id}`}
                          label="Notes"
                          value={grantEditDraft.notes}
                          onChange={(e) =>
                            setGrantEditDraft((p) => (p ? { ...p, notes: e.target.value } : p))
                          }
                          fullWidth
                        />
                      </Box>

                      <Stack direction="row" sx={{ justifyContent: 'flex-end', mt: 2 }}>
                        <Button
                          type="submit"
                          variant="contained"
                          size="small"
                          disabled={savingGrantId === grant.id}
                        >
                          {savingGrantId === grant.id ? 'Saving...' : 'Save Grant Allocation'}
                        </Button>
                      </Stack>
                    </Box>
                  ) : null}
                </Collapse>

                <Box sx={{ p: 2 }}>
                  <ResponsiveTableBox>
                    <Table size="small">
                      <TableHead>
                        <TableRow>
                          <TableCell>Vest Date</TableCell>
                          <TableCell align="right">Shares</TableCell>
                          <TableCell align="right">FMV</TableCell>
                          <TableCell>Status</TableCell>
                          <TableCell>Source</TableCell>
                          <TableCell align="right">Est. Gross</TableCell>
                          <TableCell align="right">NY Sourced</TableCell>
                          <TableCell>Actions</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {sortedVests.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={8}>
                              <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                                {filterByTaxYear && activeTaxYearNum !== null
                                  ? `No vests in ${activeTaxYearNum} for this grant.`
                                  : 'No vest events recorded for this grant yet.'}
                              </Typography>
                            </TableCell>
                          </TableRow>
                        ) : (
                          sortedVests.map((vest) => {
                            const draft = getVestDraft(vest);
                            const vYear = getVestTaxYear(vest);
                            const shares = getVestShares(vest);
                            const soldShares =
                              vest.tax_shares_sold ?? vest.sold_to_cover_shares ?? null;
                            const netShares = vest.net_shares ?? null;
                            const overridePrice = draft.vestPrice.trim()
                              ? parseDollarsToCents(draft.vestPrice)
                              : null;
                            const displayPriceCents =
                              overridePrice !== null
                                ? overridePrice
                                : getVestPriceCents(vest, grant);
                            const estGrossCents = computeEstimatedGrossCents(
                              vest,
                              grant,
                              overridePrice,
                            );
                            const nySourcedCents = Math.round((estGrossCents * nyPct) / 100);
                            const vestSource =
                              vest.vest_source ||
                              (vest.reconciled_document_id ? 'Shareworks PDF' : 'Manual');
                            const isTargetYear =
                              activeTaxYearNum !== null && vYear === activeTaxYearNum;
                            const isRowEditing = editingVestId === vest.id;

                            return (
                              <React.Fragment key={vest.id}>
                                <TableRow hover>
                                  <TableCell>
                                    <Typography variant="body2" className="mono-value">
                                      {vest.vest_date}
                                      {isTargetYear ? ' *' : ''}
                                    </Typography>
                                    <Typography variant="caption" color="text.secondary">
                                      {vYear ? `Tax ${vYear}` : '—'}
                                      {soldShares !== null || netShares !== null
                                        ? ` · Sold ${soldShares ?? 0} / Net ${netShares ?? '—'}`
                                        : ''}
                                    </Typography>
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    {shares}
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    {formatCurrency(displayPriceCents)}
                                  </TableCell>
                                  <TableCell>
                                    <StatusChip
                                      label={draft.status === 'vested' ? 'Vested' : 'Scheduled'}
                                      color={draft.status === 'vested' ? 'success' : 'info'}
                                    />
                                  </TableCell>
                                  <TableCell>
                                    <StatusChip
                                      label={vestSource}
                                      color={vest.reconciled_document_id ? 'success' : 'default'}
                                    />
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    {formatCurrency(estGrossCents)}
                                  </TableCell>
                                  <TableCell align="right" className="mono-value">
                                    {formatCurrency(nySourcedCents)}
                                  </TableCell>
                                  <TableCell>
                                    <Button
                                      type="button"
                                      variant="outlined"
                                      size="small"
                                      onClick={() => {
                                        setConfirmDeleteVestId(null);
                                        setEditingVestId(isRowEditing ? null : vest.id);
                                      }}
                                    >
                                      {isRowEditing ? 'Done' : 'Edit'}
                                    </Button>
                                  </TableCell>
                                </TableRow>
                                {isRowEditing ? (
                                  <TableRow sx={{ bgcolor: 'action.hover' }}>
                                    <TableCell colSpan={8} sx={{ py: 2 }}>
                                      <Box
                                        sx={{
                                          display: 'grid',
                                          gridTemplateColumns: {
                                            xs: 'minmax(0, 1fr)',
                                            sm: 'repeat(2, minmax(0, 1fr))',
                                            md: 'repeat(4, minmax(0, 1fr))',
                                          },
                                          gap: 1.5,
                                          alignItems: 'center',
                                        }}
                                      >
                                        <TextField
                                          id={`vest-price-${vest.id}`}
                                          label="Vest Price ($)"
                                          placeholder={
                                            defaultPriceCents !== null
                                              ? formatDollarsInput(defaultPriceCents)
                                              : '0.00'
                                          }
                                          value={draft.vestPrice}
                                          onChange={(e) =>
                                            updateVestDraftField(vest, 'vestPrice', e.target.value)
                                          }
                                          fullWidth
                                        />

                                        <TextField
                                          id={`vest-taxes-${vest.id}`}
                                          label="Actual Taxes ($)"
                                          placeholder="0.00"
                                          value={draft.actualTaxes}
                                          onChange={(e) =>
                                            updateVestDraftField(
                                              vest,
                                              'actualTaxes',
                                              e.target.value,
                                            )
                                          }
                                          fullWidth
                                        />

                                        <FormControl fullWidth size="small">
                                          <InputLabel id={`vest-status-label-${vest.id}`}>
                                            Status
                                          </InputLabel>
                                          <Select<VestStatus>
                                            labelId={`vest-status-label-${vest.id}`}
                                            id={`vest-status-${vest.id}`}
                                            label="Status"
                                            value={draft.status}
                                            onChange={(e) =>
                                              updateVestDraftField(
                                                vest,
                                                'status',
                                                normalizeVestStatus(e.target.value),
                                              )
                                            }
                                          >
                                            <MenuItem value="vested">Vested</MenuItem>
                                            <MenuItem value="projected">
                                              Scheduled / Projected
                                            </MenuItem>
                                          </Select>
                                        </FormControl>

                                        <Stack
                                          direction="row"
                                          spacing={1}
                                          useFlexGap
                                          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                                        >
                                          <Button
                                            type="button"
                                            variant="contained"
                                            size="small"
                                            disabled={savingVestId === vest.id}
                                            onClick={() => handleSaveVestRow(vest)}
                                          >
                                            {savingVestId === vest.id ? 'Saving...' : 'Save Row'}
                                          </Button>
                                          {confirmDeleteVestId === vest.id ? (
                                            <>
                                              <Button
                                                type="button"
                                                variant="contained"
                                                color="error"
                                                size="small"
                                                disabled={deletingVestId === vest.id}
                                                onClick={() => handleConfirmDeleteVest(vest.id)}
                                              >
                                                {deletingVestId === vest.id
                                                  ? 'Deleting...'
                                                  : 'Confirm Delete'}
                                              </Button>
                                              <Button
                                                type="button"
                                                variant="text"
                                                size="small"
                                                disabled={deletingVestId === vest.id}
                                                onClick={() => setConfirmDeleteVestId(null)}
                                              >
                                                Cancel
                                              </Button>
                                            </>
                                          ) : (
                                            <Button
                                              type="button"
                                              variant="text"
                                              color="error"
                                              size="small"
                                              onClick={() => setConfirmDeleteVestId(vest.id)}
                                            >
                                              Delete
                                            </Button>
                                          )}
                                        </Stack>
                                      </Box>
                                    </TableCell>
                                  </TableRow>
                                ) : null}
                              </React.Fragment>
                            );
                          })
                        )}
                      </TableBody>
                    </Table>
                  </ResponsiveTableBox>
                </Box>

                <Collapse in={isAddVestOpen} unmountOnExit>
                  <Box
                    component="form"
                    data-testid={`add-vest-form-${grant.id}`}
                    onSubmit={(e) => handleAddVest(e, grant)}
                    sx={{
                      p: 2,
                      borderTop: 1,
                      borderColor: 'divider',
                      bgcolor: 'action.hover',
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 1.5,
                    }}
                  >
                    <Stack
                      direction="row"
                      spacing={1.5}
                      useFlexGap
                      sx={{ alignItems: 'center', flexWrap: 'wrap', flex: 1, minWidth: 0 }}
                    >
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{
                          textTransform: 'uppercase',
                          letterSpacing: '0.06em',
                          fontWeight: 700,
                        }}
                      >
                        Add Vest Event
                      </Typography>
                      <TextField
                        type="date"
                        label="Vest Date"
                        slotProps={{
                          inputLabel: { shrink: true },
                          htmlInput: { 'aria-label': `New vest date for ${grantLabel}` },
                        }}
                        value={newVestDraft.vestDate}
                        onChange={(e) => updateNewVestField(grant, 'vestDate', e.target.value)}
                        required
                        sx={{ minWidth: 160 }}
                      />
                      <TextField
                        type="number"
                        label="Gross Shares"
                        placeholder="Gross shares"
                        slotProps={{
                          htmlInput: {
                            step: '0.0001',
                            min: '0',
                            'aria-label': `New vest gross shares for ${grantLabel}`,
                          },
                        }}
                        value={newVestDraft.grossShares}
                        onChange={(e) => updateNewVestField(grant, 'grossShares', e.target.value)}
                        required
                        sx={{ width: 140 }}
                      />
                      <TextField
                        type="text"
                        label="Price ($)"
                        placeholder="Price ($)"
                        slotProps={{
                          htmlInput: { 'aria-label': `New vest price for ${grantLabel}` },
                        }}
                        value={newVestDraft.vestPrice}
                        onChange={(e) => updateNewVestField(grant, 'vestPrice', e.target.value)}
                        sx={{ width: 130 }}
                      />
                      <FormControl size="small" sx={{ minWidth: 190 }}>
                        <InputLabel id={`new-vest-status-label-${grant.id}`}>Status</InputLabel>
                        <Select<VestStatus>
                          labelId={`new-vest-status-label-${grant.id}`}
                          label="Status"
                          inputProps={{ 'aria-label': `New vest status for ${grantLabel}` }}
                          value={newVestDraft.status}
                          onChange={(e) =>
                            updateNewVestField(grant, 'status', normalizeVestStatus(e.target.value))
                          }
                        >
                          <MenuItem value="projected">Scheduled / Projected</MenuItem>
                          <MenuItem value="vested">Vested</MenuItem>
                        </Select>
                      </FormControl>
                    </Stack>
                    <Button
                      type="submit"
                      variant="contained"
                      size="small"
                      disabled={addingVestGrantId === grant.id}
                    >
                      {addingVestGrantId === grant.id ? 'Adding...' : 'Save Vest'}
                    </Button>
                  </Box>
                </Collapse>
              </Card>
            );
          })}
        </Stack>
      )}

      <ImportVestingPdfModal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        ownerLabels={ownerLabels}
        onImported={async (res) => {
          setImportModalOpen(false);
          const skippedSuffix =
            res.skipped_vested_count > 0
              ? ` (${res.skipped_vested_count} existing vested row${res.skipped_vested_count === 1 ? '' : 's'} preserved)`
              : '';
          setNotice(
            `Imported ${res.imported_vests_count} projected vest${res.imported_vests_count === 1 ? '' : 's'} across ${res.imported_grants_count} grant${res.imported_grants_count === 1 ? '' : 's'} (${res.total_unvested_shares} shares)${skippedSuffix}.`,
          );
          await notifyChanged();
        }}
      />
    </Stack>
  );
}
