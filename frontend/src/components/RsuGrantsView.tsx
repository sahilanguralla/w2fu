import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  EnrichedRsuGrant,
  GrantOwnerRole,
  RsuVestRecord,
  VestStatus,
} from '../../../shared/types';
import {
  type AddRsuVestPayload,
  addRsuVest,
  createRsuGrant,
  deleteRsuVest,
  getErrorMessage,
  listRsuGrants,
  type OwnerLabels,
  updateRsuGrant,
  updateRsuVest,
} from '../api';
import {
  formatCurrency,
  formatDollarsInput,
  formatPercent,
  parseDollarsToCents,
} from '../formatters';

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

  const loadGrants = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await listRsuGrants();
      const loaded = Array.isArray(res?.grants) ? res.grants : [];
      setGrants(loaded);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to load RSU grants.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadGrants();
  }, [loadGrants]);

  const notifyChanged = useCallback(async () => {
    await loadGrants();
    if (typeof onDataChanged === 'function') {
      await onDataChanged();
    }
  }, [loadGrants, onDataChanged]);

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
    <section className="panel inspector-pane" aria-label="RSU Grants and Vesting Schedule">
      <div className="inspector-header">
        <div className="inspector-title-group">
          <h2 className="inspector-filename">RSU Grants &amp; Vesting Schedule</h2>
          <div className="inspector-path">
            Manage grant CA/NY workday sourcing allocations, actual Shareworks releases, and
            scheduled vests.
          </div>
        </div>

        <div className="inspector-actions">
          {activeTaxYearNum !== null ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setFilterByTaxYear((prev) => !prev)}
            >
              {filterByTaxYear ? `Showing ${activeTaxYearNum} Only` : 'Showing All Years'}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={loadGrants}
            disabled={loading}
          >
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setShowAddGrant((prev) => !prev)}
          >
            {showAddGrant ? 'Close Add RSU Grant' : '+ Add RSU Grant'}
          </button>
        </div>
      </div>

      <div className="kpi-strip-4">
        <div className="meta-card">
          <div className="meta-card-label">Active Grants</div>
          <div className="meta-card-value mono-value">{grants.length}</div>
        </div>
        <div className="meta-card">
          <div className="meta-card-label">
            {activeTaxYearNum !== null ? `${activeTaxYearNum} Vests` : 'Total Vests'}
          </div>
          <div className="meta-card-value mono-value">{yearSummary.vestCount}</div>
        </div>
        <div className="meta-card">
          <div className="meta-card-label">Est. RSU Gross</div>
          <div className="meta-card-value mono-value">
            {formatCurrency(yearSummary.totalGrossCents)}
          </div>
        </div>
        <div className="meta-card kpi-card-highlight">
          <div className="meta-card-label">NY-Sourced RSU</div>
          <div className="meta-card-value mono-value">
            {formatCurrency(yearSummary.nySourcedCents)}
          </div>
        </div>
      </div>

      {error ? (
        <div className="alert alert-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="alert-close"
            onClick={() => setError('')}
            aria-label="Dismiss error"
          >
            ×
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="alert alert-success" role="status">
          <span>{notice}</span>
          <button
            type="button"
            className="alert-close"
            onClick={() => setNotice('')}
            aria-label="Dismiss notice"
          >
            ×
          </button>
        </div>
      ) : null}

      {showAddGrant ? (
        <div className="table-card">
          <div className="table-card-header">Add RSU Grant</div>
          <form className="inspector-pane" onSubmit={handleCreateGrant}>
            <div className="meta-grid">
              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-owner">
                  Owner
                </label>
                <select
                  id="new-grant-owner"
                  className="select-input"
                  value={newGrant.owner}
                  onChange={(e) =>
                    setNewGrant((p) => ({
                      ...p,
                      owner: e.target.value === 'spouse' ? 'spouse' : 'user',
                    }))
                  }
                >
                  <option value="user">{ownerLabels?.user || 'Primary'} (user)</option>
                  <option value="spouse">{ownerLabels?.spouse || 'Spouse'} (spouse)</option>
                </select>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-id">
                  Grant Identifier
                </label>
                <input
                  id="new-grant-id"
                  type="text"
                  className="text-input"
                  placeholder="e.g. GRANT-2026-01"
                  value={newGrant.grantIdentifier}
                  onChange={(e) => setNewGrant((p) => ({ ...p, grantIdentifier: e.target.value }))}
                  required
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-company">
                  Company
                </label>
                <input
                  id="new-grant-company"
                  type="text"
                  className="text-input"
                  placeholder="Employer Name"
                  value={newGrant.company}
                  onChange={(e) => setNewGrant((p) => ({ ...p, company: e.target.value }))}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-ticker">
                  Ticker
                </label>
                <input
                  id="new-grant-ticker"
                  type="text"
                  className="text-input"
                  placeholder="e.g. ACME"
                  value={newGrant.ticker}
                  onChange={(e) => setNewGrant((p) => ({ ...p, ticker: e.target.value }))}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-price">
                  Default Share Price ($)
                </label>
                <input
                  id="new-grant-price"
                  type="text"
                  className="text-input"
                  placeholder="80.00"
                  value={newGrant.defaultSharePrice}
                  onChange={(e) =>
                    setNewGrant((p) => ({ ...p, defaultSharePrice: e.target.value }))
                  }
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-ca-pct">
                  CA Allocation (%)
                </label>
                <input
                  id="new-grant-ca-pct"
                  type="number"
                  step="0.01"
                  min="0"
                  max="100"
                  className="text-input"
                  value={newGrant.caAllocationPct}
                  onChange={(e) => handleNewGrantPctChange('caAllocationPct', e.target.value)}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-ny-pct">
                  NY Allocation (%)
                </label>
                <input
                  id="new-grant-ny-pct"
                  type="number"
                  step="0.01"
                  min="0"
                  max="100"
                  className="text-input"
                  value={newGrant.nyAllocationPct}
                  onChange={(e) => handleNewGrantPctChange('nyAllocationPct', e.target.value)}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-ny-wd">
                  NY Workdays (optional)
                </label>
                <input
                  id="new-grant-ny-wd"
                  type="number"
                  min="0"
                  step="1"
                  className="text-input"
                  placeholder="e.g. 60"
                  value={newGrant.nyWorkdays}
                  onChange={(e) => setNewGrant((p) => ({ ...p, nyWorkdays: e.target.value }))}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-ca-wd">
                  CA Workdays (optional)
                </label>
                <input
                  id="new-grant-ca-wd"
                  type="number"
                  min="0"
                  step="1"
                  className="text-input"
                  placeholder="e.g. 180"
                  value={newGrant.caWorkdays}
                  onChange={(e) => setNewGrant((p) => ({ ...p, caWorkdays: e.target.value }))}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-grant-tot-wd">
                  Total Workdays (optional)
                </label>
                <input
                  id="new-grant-tot-wd"
                  type="number"
                  min="1"
                  step="1"
                  className="text-input"
                  placeholder="e.g. 240"
                  value={newGrant.totalWorkdays}
                  onChange={(e) => setNewGrant((p) => ({ ...p, totalWorkdays: e.target.value }))}
                />
              </div>
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="new-grant-notes">
                Notes
              </label>
              <input
                id="new-grant-notes"
                type="text"
                className="text-input"
                placeholder="Grant date, vesting cadence, or NY relocation sourcing notes"
                value={newGrant.notes}
                onChange={(e) => setNewGrant((p) => ({ ...p, notes: e.target.value }))}
              />
            </div>

            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowAddGrant(false)}
                disabled={creatingGrant}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={creatingGrant}>
                {creatingGrant ? 'Saving Grant...' : 'Save RSU Grant'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {loading && grants.length === 0 ? (
        <div className="empty-state">
          <h3 className="empty-state-title">Loading RSU grants...</h3>
        </div>
      ) : grants.length === 0 ? (
        <div className="empty-state">
          <h3 className="empty-state-title">No RSU grants yet</h3>
          <p>
            Click &ldquo;+ Add RSU Grant&rdquo; above or parse a Shareworks RSU statement to
            populate grants and vests.
          </p>
        </div>
      ) : (
        <div className="tables-stack">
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
            const newVestDraft = getNewVestDraft(grant);

            return (
              <article key={grant.id} className="table-card">
                <div className="table-card-header section-header-row">
                  <div className="toolbar-group">
                    <strong>{grantLabel}</strong>
                    <span className="badge">{getOwnerLabel(grant.owner)}</span>
                    <span className="badge">
                      {companyLabel}
                      {grant.ticker ? ` (${grant.ticker})` : ''}
                    </span>
                    <span className="badge badge-extracted">CA: {formatPercent(caPct)}</span>
                    <span className={nyPct > 0 ? 'badge badge-scanned' : 'badge'}>
                      NY: {formatPercent(nyPct)}
                    </span>
                    {hasWorkdays ? (
                      <span className="badge">
                        Workdays: {grant.ny_workdays} NY / {caWorkdays} CA ({grant.total_workdays}{' '}
                        total)
                      </span>
                    ) : null}
                    <span className="badge">
                      Default Price:{' '}
                      {defaultPriceCents !== null ? formatCurrency(defaultPriceCents) : 'Not set'}
                    </span>
                  </div>

                  <div className="toolbar-group">
                    <button
                      type="button"
                      data-testid={`toggle-add-vest-${grant.id}`}
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        setAddVestOpenGrantId((prev) => (prev === grant.id ? null : grant.id))
                      }
                    >
                      {addVestOpenGrantId === grant.id ? 'Close Add Vest' : '+ Add Vest'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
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
                    </button>
                  </div>
                </div>

                {grant.notes && !isEditing ? (
                  <div className="sync-summary">
                    <span className="sync-meta-line">{grant.notes}</span>
                  </div>
                ) : null}

                {isEditing && grantEditDraft ? (
                  <form
                    className="inspector-pane"
                    onSubmit={(e) => handleSaveGrantEdit(e, grant.id)}
                  >
                    <div className="meta-grid">
                      <div className="field-group">
                        <label className="field-label" htmlFor={`edit-ca-pct-${grant.id}`}>
                          CA Allocation (%)
                        </label>
                        <input
                          id={`edit-ca-pct-${grant.id}`}
                          type="number"
                          step="0.01"
                          min="0"
                          max="100"
                          className="text-input"
                          value={grantEditDraft.caAllocationPct}
                          onChange={(e) =>
                            handleEditGrantPctChange('caAllocationPct', e.target.value)
                          }
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor={`edit-ny-pct-${grant.id}`}>
                          NY Allocation (%)
                        </label>
                        <input
                          id={`edit-ny-pct-${grant.id}`}
                          type="number"
                          step="0.01"
                          min="0"
                          max="100"
                          className="text-input"
                          value={grantEditDraft.nyAllocationPct}
                          onChange={(e) =>
                            handleEditGrantPctChange('nyAllocationPct', e.target.value)
                          }
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor={`edit-ny-wd-${grant.id}`}>
                          NY Workdays
                        </label>
                        <input
                          id={`edit-ny-wd-${grant.id}`}
                          type="number"
                          min="0"
                          step="1"
                          className="text-input"
                          placeholder="Clear for % mode"
                          value={grantEditDraft.nyWorkdays}
                          onChange={(e) =>
                            setGrantEditDraft((p) => (p ? { ...p, nyWorkdays: e.target.value } : p))
                          }
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor={`edit-ca-wd-${grant.id}`}>
                          CA Workdays
                        </label>
                        <input
                          id={`edit-ca-wd-${grant.id}`}
                          type="number"
                          min="0"
                          step="1"
                          className="text-input"
                          placeholder="Optional"
                          value={grantEditDraft.caWorkdays}
                          onChange={(e) =>
                            setGrantEditDraft((p) => (p ? { ...p, caWorkdays: e.target.value } : p))
                          }
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor={`edit-tot-wd-${grant.id}`}>
                          Total Workdays
                        </label>
                        <input
                          id={`edit-tot-wd-${grant.id}`}
                          type="number"
                          min="1"
                          step="1"
                          className="text-input"
                          placeholder="Clear for % mode"
                          value={grantEditDraft.totalWorkdays}
                          onChange={(e) =>
                            setGrantEditDraft((p) =>
                              p ? { ...p, totalWorkdays: e.target.value } : p,
                            )
                          }
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor={`edit-price-${grant.id}`}>
                          Default Share Price ($)
                        </label>
                        <input
                          id={`edit-price-${grant.id}`}
                          type="text"
                          className="text-input"
                          value={grantEditDraft.defaultSharePrice}
                          onChange={(e) =>
                            setGrantEditDraft((p) =>
                              p
                                ? {
                                    ...p,
                                    defaultSharePrice: e.target.value,
                                  }
                                : p,
                            )
                          }
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor={`edit-ticker-${grant.id}`}>
                          Ticker
                        </label>
                        <input
                          id={`edit-ticker-${grant.id}`}
                          type="text"
                          className="text-input"
                          value={grantEditDraft.ticker}
                          onChange={(e) =>
                            setGrantEditDraft((p) => (p ? { ...p, ticker: e.target.value } : p))
                          }
                        />
                      </div>

                      <div className="field-group">
                        <label className="field-label" htmlFor={`edit-notes-${grant.id}`}>
                          Notes
                        </label>
                        <input
                          id={`edit-notes-${grant.id}`}
                          type="text"
                          className="text-input"
                          value={grantEditDraft.notes}
                          onChange={(e) =>
                            setGrantEditDraft((p) => (p ? { ...p, notes: e.target.value } : p))
                          }
                        />
                      </div>
                    </div>

                    <div className="modal-actions">
                      <button
                        type="submit"
                        className="btn btn-primary btn-sm"
                        disabled={savingGrantId === grant.id}
                      >
                        {savingGrantId === grant.id ? 'Saving...' : 'Save Grant Allocation'}
                      </button>
                    </div>
                  </form>
                ) : null}

                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Vest Date</th>
                        <th className="text-right">Shares</th>
                        <th className="text-right">FMV</th>
                        <th>Status</th>
                        <th>Source</th>
                        <th className="text-right">Est. Gross</th>
                        <th className="text-right">NY Sourced</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedVests.length === 0 ? (
                        <tr>
                          <td colSpan={8}>
                            {filterByTaxYear && activeTaxYearNum !== null
                              ? `No vests in ${activeTaxYearNum} for this grant.`
                              : 'No vest events recorded for this grant yet.'}
                          </td>
                        </tr>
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
                            overridePrice !== null ? overridePrice : getVestPriceCents(vest, grant);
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
                              <tr>
                                <td>
                                  <div className="mono-value">
                                    {vest.vest_date}
                                    {isTargetYear ? ' *' : ''}
                                  </div>
                                  <div className="field-hint">
                                    {vYear ? `Tax ${vYear}` : '—'}
                                    {soldShares !== null || netShares !== null
                                      ? ` · Sold ${soldShares ?? 0} / Net ${netShares ?? '—'}`
                                      : ''}
                                  </div>
                                </td>
                                <td className="text-right mono-value">{shares}</td>
                                <td className="text-right mono-value">
                                  {formatCurrency(displayPriceCents)}
                                </td>
                                <td>
                                  <span
                                    className={
                                      draft.status === 'vested'
                                        ? 'badge badge-extracted'
                                        : 'badge badge-info'
                                    }
                                  >
                                    {draft.status === 'vested' ? 'Vested' : 'Scheduled'}
                                  </span>
                                </td>
                                <td>
                                  <span
                                    className={
                                      vest.reconciled_document_id
                                        ? 'badge badge-extracted'
                                        : 'badge'
                                    }
                                  >
                                    {vestSource}
                                  </span>
                                </td>
                                <td className="text-right mono-value">
                                  {formatCurrency(estGrossCents)}
                                </td>
                                <td className="text-right mono-value">
                                  {formatCurrency(nySourcedCents)}
                                </td>
                                <td>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={() => {
                                      setConfirmDeleteVestId(null);
                                      setEditingVestId(isRowEditing ? null : vest.id);
                                    }}
                                  >
                                    {isRowEditing ? 'Done' : 'Edit'}
                                  </button>
                                </td>
                              </tr>
                              {isRowEditing ? (
                                <tr className="edit-tray-row">
                                  <td colSpan={8}>
                                    <div className="edit-tray-grid">
                                      <div className="field-group">
                                        <label
                                          className="field-label"
                                          htmlFor={`vest-price-${vest.id}`}
                                        >
                                          Vest Price ($)
                                        </label>
                                        <input
                                          id={`vest-price-${vest.id}`}
                                          type="text"
                                          className="text-input"
                                          placeholder={
                                            defaultPriceCents !== null
                                              ? formatDollarsInput(defaultPriceCents)
                                              : '0.00'
                                          }
                                          value={draft.vestPrice}
                                          onChange={(e) =>
                                            updateVestDraftField(vest, 'vestPrice', e.target.value)
                                          }
                                        />
                                      </div>

                                      <div className="field-group">
                                        <label
                                          className="field-label"
                                          htmlFor={`vest-taxes-${vest.id}`}
                                        >
                                          Actual Taxes ($)
                                        </label>
                                        <input
                                          id={`vest-taxes-${vest.id}`}
                                          type="text"
                                          className="text-input"
                                          placeholder="0.00"
                                          value={draft.actualTaxes}
                                          onChange={(e) =>
                                            updateVestDraftField(
                                              vest,
                                              'actualTaxes',
                                              e.target.value,
                                            )
                                          }
                                        />
                                      </div>

                                      <div className="field-group">
                                        <label
                                          className="field-label"
                                          htmlFor={`vest-status-${vest.id}`}
                                        >
                                          Status
                                        </label>
                                        <select
                                          id={`vest-status-${vest.id}`}
                                          className="select-input"
                                          value={draft.status}
                                          onChange={(e) =>
                                            updateVestDraftField(
                                              vest,
                                              'status',
                                              normalizeVestStatus(e.target.value),
                                            )
                                          }
                                        >
                                          <option value="vested">Vested</option>
                                          <option value="projected">Scheduled / Projected</option>
                                        </select>
                                      </div>

                                      <div className="toolbar-group">
                                        <button
                                          type="button"
                                          className="btn btn-primary btn-sm"
                                          disabled={savingVestId === vest.id}
                                          onClick={() => handleSaveVestRow(vest)}
                                        >
                                          {savingVestId === vest.id ? 'Saving...' : 'Save Row'}
                                        </button>
                                        {confirmDeleteVestId === vest.id ? (
                                          <>
                                            <button
                                              type="button"
                                              className="btn btn-secondary btn-sm"
                                              disabled={deletingVestId === vest.id}
                                              onClick={() => handleConfirmDeleteVest(vest.id)}
                                            >
                                              {deletingVestId === vest.id
                                                ? 'Deleting...'
                                                : 'Confirm Delete'}
                                            </button>
                                            <button
                                              type="button"
                                              className="btn btn-ghost btn-sm"
                                              disabled={deletingVestId === vest.id}
                                              onClick={() => setConfirmDeleteVestId(null)}
                                            >
                                              Cancel
                                            </button>
                                          </>
                                        ) : (
                                          <button
                                            type="button"
                                            className="btn btn-ghost btn-sm"
                                            onClick={() => setConfirmDeleteVestId(vest.id)}
                                          >
                                            Delete
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  </td>
                                </tr>
                              ) : null}
                            </React.Fragment>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {addVestOpenGrantId === grant.id ? (
                  <form
                    className="inspector-toolbar"
                    data-testid={`add-vest-form-${grant.id}`}
                    onSubmit={(e) => handleAddVest(e, grant)}
                  >
                    <div className="toolbar-group">
                      <span className="section-kicker">Add Vest Event</span>
                      <input
                        type="date"
                        className="text-input tax-year-select"
                        aria-label={`New vest date for ${grantLabel}`}
                        value={newVestDraft.vestDate}
                        onChange={(e) => updateNewVestField(grant, 'vestDate', e.target.value)}
                        required
                      />
                      <input
                        type="number"
                        step="0.0001"
                        min="0"
                        className="text-input tax-year-select"
                        placeholder="Gross shares"
                        aria-label={`New vest gross shares for ${grantLabel}`}
                        value={newVestDraft.grossShares}
                        onChange={(e) => updateNewVestField(grant, 'grossShares', e.target.value)}
                        required
                      />
                      <input
                        type="text"
                        className="text-input tax-year-select"
                        placeholder="Price ($)"
                        aria-label={`New vest price for ${grantLabel}`}
                        value={newVestDraft.vestPrice}
                        onChange={(e) => updateNewVestField(grant, 'vestPrice', e.target.value)}
                      />
                      <select
                        className="select-input tax-year-select"
                        aria-label={`New vest status for ${grantLabel}`}
                        value={newVestDraft.status}
                        onChange={(e) =>
                          updateNewVestField(grant, 'status', normalizeVestStatus(e.target.value))
                        }
                      >
                        <option value="projected">Scheduled / Projected</option>
                        <option value="vested">Vested</option>
                      </select>
                    </div>
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm"
                      disabled={addingVestGrantId === grant.id}
                    >
                      {addingVestGrantId === grant.id ? 'Adding...' : 'Save Vest'}
                    </button>
                  </form>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
