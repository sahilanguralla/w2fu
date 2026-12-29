import AddIcon from '@mui/icons-material/Add';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControl from '@mui/material/FormControl';
import IconButton from '@mui/material/IconButton';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TableSortLabel from '@mui/material/TableSortLabel';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type {
  CostBasisMode,
  WealthAccountTreeItem,
  WealthHoldingDetail,
  WealthHoldingsResponse,
  WealthPeriod,
} from '@w2fu/shared';
import React, { useState } from 'react';
import {
  createManualWealthHolding,
  deleteManualWealthHolding,
  getErrorMessage,
  isUnauthorizedError,
  updateWealthHolding,
  type WealthHoldingsSort,
} from '../../api/client';
import { ResponsiveTableBox } from '../../shared/components/UiPrimitives';
import { formatCurrency, formatDollarsInput, parseDollarsToCents } from '../../shared/formatters';
import { formatDeltaPercent, formatNativeOrUsd, isUsdCurrency } from './wealth-helpers';

export interface HoldingsTableCardProps {
  holdings: WealthHoldingsResponse | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  period: WealthPeriod;
  sort: WealthHoldingsSort;
  onSortChange: (sort: WealthHoldingsSort) => void;
  accounts: WealthAccountTreeItem[];
  selectedAccountId: number | null;
  onChanged: () => void | Promise<void>;
  onUnauthorized?: () => void;
}

const ASSET_TYPE_OPTIONS = [
  { value: 'equity', label: 'Equity / Stock' },
  { value: 'etf', label: 'ETF' },
  { value: 'mutual_fund', label: 'Mutual Fund' },
  { value: 'cash', label: 'Cash / Money Market' },
  { value: 'bond', label: 'Bond / Fixed Income' },
  { value: 'crypto', label: 'Crypto' },
  { value: 'other', label: 'Other' },
];

const COST_BASIS_MODE_OPTIONS: { value: CostBasisMode; label: string }[] = [
  { value: 'auto', label: 'Auto (provider heuristic)' },
  { value: 'per_share', label: 'Per share' },
  { value: 'total', label: 'Total position cost' },
  { value: 'manual', label: 'Manual total cost basis' },
];

function formatShares(raw: string): string {
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  return num.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  });
}

function getDeltaColor(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return 'text.secondary';
  if (cents > 0) return 'success.main';
  if (cents < 0) return 'error.main';
  return 'text.secondary';
}

export default function HoldingsTableCard({
  holdings,
  loading,
  error,
  onRetry,
  period,
  sort,
  onSortChange,
  accounts,
  selectedAccountId,
  onChanged,
  onUnauthorized,
}: HoldingsTableCardProps) {
  // Cost-basis / holding edit modal
  const [editTarget, setEditTarget] = useState<WealthHoldingDetail | null>(null);
  const [editMode, setEditMode] = useState<CostBasisMode>('auto');
  const [editManualBasis, setEditManualBasis] = useState('');
  const [editSymbol, setEditSymbol] = useState('');
  const [editName, setEditName] = useState('');
  const [editShares, setEditShares] = useState('');
  const [editMarketValue, setEditMarketValue] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Add manual holding modal
  const [showAddModal, setShowAddModal] = useState(false);
  const [addAccountId, setAddAccountId] = useState<number | ''>('');
  const [addSymbol, setAddSymbol] = useState('');
  const [addName, setAddName] = useState('');
  const [addAssetType, setAddAssetType] = useState('etf');
  const [addCurrency, setAddCurrency] = useState('USD');
  const [addShares, setAddShares] = useState('');
  const [addPrice, setAddPrice] = useState('');
  const [addValue, setAddValue] = useState('');
  const [addBasis, setAddBasis] = useState('');
  const [savingAdd, setSavingAdd] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // Delete manual holding confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<WealthHoldingDetail | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const openEditModal = (holding: WealthHoldingDetail) => {
    setEditTarget(holding);
    setEditMode(holding.cost_basis_mode === 'unavailable' ? 'manual' : holding.cost_basis_mode);
    setEditManualBasis(
      holding.cost_basis_total_cents !== null
        ? formatDollarsInput(holding.cost_basis_total_cents)
        : '',
    );
    setEditSymbol(holding.symbol);
    setEditName(holding.security_name);
    setEditShares(holding.shares);
    setEditMarketValue(formatDollarsInput(holding.market_value_cents));
    setEditError(null);
  };

  const openAddModal = () => {
    setAddAccountId(selectedAccountId ?? accounts[0]?.account.id ?? '');
    setAddSymbol('');
    setAddName('');
    setAddAssetType('etf');
    setAddCurrency('USD');
    setAddShares('');
    setAddPrice('');
    setAddValue('');
    setAddBasis('');
    setAddError(null);
    setShowAddModal(true);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    setEditError(null);

    const payload: Parameters<typeof updateWealthHolding>[1] = {
      cost_basis_mode: editMode,
    };

    if (editMode === 'manual') {
      const cleaned = editManualBasis.replaceAll('$', '').replaceAll(',', '').trim();
      if (!cleaned || !Number.isFinite(Number(cleaned))) {
        setEditError('Enter a valid total cost basis amount.');
        return;
      }
      payload.cost_basis_total_cents = parseDollarsToCents(cleaned);
    }

    if (editTarget.source === 'manual') {
      const sharesNum = Number(editShares.trim());
      if (!Number.isFinite(sharesNum) || sharesNum < 0) {
        setEditError('Enter a valid non-negative share count.');
        return;
      }
      const cleanedVal = editMarketValue.replaceAll('$', '').replaceAll(',', '').trim();
      if (!cleanedVal || !Number.isFinite(Number(cleanedVal))) {
        setEditError('Enter a valid market value.');
        return;
      }
      payload.symbol = editSymbol.trim().toUpperCase();
      payload.security_name = editName.trim();
      payload.shares = editShares.trim();
      payload.market_value_cents = parseDollarsToCents(cleanedVal);
    }

    setSavingEdit(true);
    try {
      await updateWealthHolding(editTarget.id, payload);
      setEditTarget(null);
      await onChanged();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setEditError(getErrorMessage(err, 'Failed to update holding.'));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleSaveAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddError(null);

    if (!addAccountId || typeof addAccountId !== 'number') {
      setAddError('Select an account for this holding.');
      return;
    }
    const sharesTrimmed = addShares.trim();
    const sharesNum = Number(sharesTrimmed);
    if (!sharesTrimmed || !Number.isFinite(sharesNum) || sharesNum <= 0) {
      setAddError('Enter a positive number of shares.');
      return;
    }

    const cleanedCurrency = addCurrency.trim().toUpperCase() || 'USD';
    if (!/^[A-Z]{3}$/.test(cleanedCurrency)) {
      setAddError('Currency must be a 3-letter ISO code.');
      return;
    }

    const hasPrice = addPrice.trim().length > 0;
    const hasValue = addValue.trim().length > 0;
    if (!hasPrice && !hasValue) {
      setAddError('Provide either a Market Price per share or a Total Market Value.');
      return;
    }

    let marketPriceCents: number | null = null;
    if (hasPrice) {
      const cleaned = addPrice.replaceAll('$', '').replaceAll(',', '').trim();
      if (!Number.isFinite(Number(cleaned)) || Number(cleaned) < 0) {
        setAddError('Enter a valid market price.');
        return;
      }
      marketPriceCents = parseDollarsToCents(cleaned);
    }

    let marketValueCents: number | null = null;
    if (hasValue) {
      const cleaned = addValue.replaceAll('$', '').replaceAll(',', '').trim();
      if (!Number.isFinite(Number(cleaned)) || Number(cleaned) < 0) {
        setAddError('Enter a valid total market value.');
        return;
      }
      marketValueCents = parseDollarsToCents(cleaned);
    }

    let costBasisTotalCents: number | null = null;
    if (addBasis.trim()) {
      const cleaned = addBasis.replaceAll('$', '').replaceAll(',', '').trim();
      if (!Number.isFinite(Number(cleaned)) || Number(cleaned) < 0) {
        setAddError('Enter a valid total cost basis.');
        return;
      }
      costBasisTotalCents = parseDollarsToCents(cleaned);
    }

    setSavingAdd(true);
    try {
      await createManualWealthHolding({
        account_id: addAccountId,
        symbol: addSymbol.trim().toUpperCase(),
        security_name: addName.trim(),
        asset_type: addAssetType,
        currency: cleanedCurrency,
        shares: sharesTrimmed,
        market_price_cents: marketPriceCents,
        market_value_cents: marketValueCents,
        cost_basis_total_cents: costBasisTotalCents,
      });
      setShowAddModal(false);
      await onChanged();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setAddError(getErrorMessage(err, 'Failed to add manual holding.'));
    } finally {
      setSavingAdd(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteManualWealthHolding(deleteTarget.id);
      setDeleteTarget(null);
      await onChanged();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setDeleteError(getErrorMessage(err, 'Failed to delete manual holding.'));
    } finally {
      setDeleting(false);
    }
  };

  const rows = holdings?.holdings ?? [];

  return (
    <Card data-testid="wealth-holdings-card" sx={{ minWidth: 0 }}>
      <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1.5}
          sx={{
            justifyContent: 'space-between',
            alignItems: { xs: 'flex-start', sm: 'center' },
            mb: 1.5,
          }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              Holdings Performance
            </Typography>
            {holdings ? (
              <Stack direction="row" spacing={1.5} useFlexGap sx={{ flexWrap: 'wrap', mt: 0.25 }}>
                <Typography variant="caption" color="text.secondary">
                  Total:{' '}
                  <Box
                    component="span"
                    className="mono-value"
                    sx={{ fontWeight: 700, color: 'text.primary' }}
                  >
                    {formatCurrency(holdings.total_market_value_cents)}
                  </Box>
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {period}:{' '}
                  <Box
                    component="span"
                    className="mono-value"
                    sx={{ fontWeight: 700, color: getDeltaColor(holdings.period_delta_cents) }}
                  >
                    {holdings.period_delta_cents !== null
                      ? `${formatCurrency(holdings.period_delta_cents, { showSign: true })} (${formatDeltaPercent(holdings.period_delta_pct)})`
                      : '—'}
                  </Box>
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  Unrealized:{' '}
                  <Box
                    component="span"
                    className="mono-value"
                    sx={{
                      fontWeight: 700,
                      color: getDeltaColor(holdings.total_unrealized_gain_cents),
                    }}
                  >
                    {holdings.total_unrealized_gain_cents !== null
                      ? `${formatCurrency(holdings.total_unrealized_gain_cents, { showSign: true })} (${formatDeltaPercent(holdings.total_unrealized_gain_pct)})`
                      : '—'}
                  </Box>
                </Typography>
              </Stack>
            ) : null}
          </Box>
          <Button
            variant="outlined"
            size="small"
            startIcon={<AddIcon />}
            onClick={openAddModal}
            disabled={accounts.length === 0}
            data-testid="wealth-add-manual-holding-btn"
          >
            Add Manual Holding
          </Button>
        </Stack>

        {error ? (
          <Alert
            severity="error"
            sx={{ mb: 1.5 }}
            action={
              <Button color="inherit" size="small" onClick={onRetry}>
                Retry
              </Button>
            }
          >
            {error}
          </Alert>
        ) : null}

        {holdings && holdings.needs_review_count > 0 ? (
          <Alert severity="warning" icon={<WarningAmberIcon fontSize="small" />} sx={{ mb: 1.5 }}>
            {holdings.needs_review_count} position{holdings.needs_review_count === 1 ? '' : 's'}{' '}
            flagged for cost-basis review. Click the review icon on any row to confirm per-share vs.
            total cost basis.
          </Alert>
        ) : null}

        {holdings && holdings.non_usd_excluded_count > 0 ? (
          <Alert severity="info" sx={{ mb: 1.5 }}>
            {holdings.non_usd_excluded_count} non-USD holding
            {holdings.non_usd_excluded_count === 1 ? '' : 's'} shown with native currency and
            excluded from USD totals.
          </Alert>
        ) : null}

        {loading && !holdings ? (
          <Stack sx={{ alignItems: 'center', py: 3 }}>
            <CircularProgress size={24} />
          </Stack>
        ) : rows.length === 0 ? (
          <Typography variant="body2" color="text.secondary" sx={{ py: 2, textAlign: 'center' }}>
            No investment positions recorded for this view yet.
          </Typography>
        ) : (
          <ResponsiveTableBox>
            <Table size="small" aria-label="Holdings performance table">
              <TableHead>
                <TableRow>
                  <TableCell>Security</TableCell>
                  <TableCell align="right">Shares</TableCell>
                  <TableCell align="right">
                    <TableSortLabel
                      active={sort === 'value'}
                      direction="desc"
                      onClick={() => onSortChange('value')}
                    >
                      Value
                    </TableSortLabel>
                  </TableCell>
                  <TableCell align="right">
                    <TableSortLabel
                      active={sort === 'period'}
                      direction="desc"
                      onClick={() => onSortChange('period')}
                    >
                      {period} Δ
                    </TableSortLabel>
                  </TableCell>
                  <TableCell align="right">
                    <TableSortLabel
                      active={sort === 'gain'}
                      direction="desc"
                      onClick={() => onSortChange('gain')}
                    >
                      Total Gain
                    </TableSortLabel>
                  </TableCell>
                  <TableCell align="right">Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((row) => {
                  const nonUsd = !isUsdCurrency(row.currency);
                  return (
                    <TableRow key={row.id} hover>
                      <TableCell sx={{ minWidth: 180 }}>
                        <Stack
                          direction="row"
                          spacing={0.75}
                          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                        >
                          <Typography variant="body2" sx={{ fontWeight: 700 }}>
                            {row.symbol || 'CASH'}
                          </Typography>
                          {row.source === 'manual' ? (
                            <Chip
                              label="Manual"
                              variant="outlined"
                              sx={{ height: 18, fontSize: '0.68rem' }}
                            />
                          ) : null}
                          {nonUsd ? (
                            <Chip
                              label={row.currency.toUpperCase()}
                              color="warning"
                              variant="outlined"
                              sx={{ height: 18, fontSize: '0.68rem' }}
                            />
                          ) : null}
                          {row.cost_basis_needs_review ? (
                            <Chip
                              icon={<WarningAmberIcon />}
                              label="Review basis"
                              color="warning"
                              variant="outlined"
                              clickable
                              onClick={() => openEditModal(row)}
                              data-testid={`holding-review-chip-${row.id}`}
                              sx={{ height: 20, fontSize: '0.68rem' }}
                            />
                          ) : null}
                        </Stack>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ display: 'block' }}
                          noWrap
                        >
                          {row.security_name || row.asset_type}
                        </Typography>
                        {selectedAccountId === null ? (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ display: 'block' }}
                            noWrap
                          >
                            {row.account_label}
                            {row.ownership_multiplier === 0.5 ? ' · 50% share' : ''}
                          </Typography>
                        ) : null}
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        {formatShares(row.effective_shares)}
                      </TableCell>
                      <TableCell align="right" className="mono-value" sx={{ fontWeight: 700 }}>
                        {formatNativeOrUsd(row.effective_market_value_cents, row.currency)}
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        <Tooltip title={`Price source: ${row.price_source}`}>
                          <Box
                            component="span"
                            sx={{ color: getDeltaColor(row.period_delta_cents) }}
                          >
                            {row.period_delta_cents !== null
                              ? formatNativeOrUsd(row.period_delta_cents, row.currency, {
                                  showSign: true,
                                })
                              : '—'}
                          </Box>
                        </Tooltip>
                        {row.period_delta_pct !== null ? (
                          <Typography
                            variant="caption"
                            className="mono-value"
                            sx={{
                              display: 'block',
                              color: getDeltaColor(row.period_delta_cents),
                            }}
                          >
                            {formatDeltaPercent(row.period_delta_pct)}
                          </Typography>
                        ) : null}
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        <Box
                          component="span"
                          sx={{ color: getDeltaColor(row.unrealized_gain_cents) }}
                        >
                          {row.unrealized_gain_cents !== null
                            ? formatNativeOrUsd(row.unrealized_gain_cents, row.currency, {
                                showSign: true,
                              })
                            : '—'}
                        </Box>
                        {row.effective_cost_basis_total_cents !== null ? (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ display: 'block' }}
                          >
                            Basis{' '}
                            {formatNativeOrUsd(row.effective_cost_basis_total_cents, row.currency)}
                          </Typography>
                        ) : null}
                      </TableCell>
                      <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                        <Tooltip
                          title={row.source === 'manual' ? 'Edit holding' : 'Edit cost basis'}
                        >
                          <IconButton
                            size="small"
                            aria-label={`Edit cost basis for ${row.symbol || row.security_name}`}
                            onClick={() => openEditModal(row)}
                          >
                            <EditOutlinedIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        {row.source === 'manual' ? (
                          <Tooltip title="Delete manual holding">
                            <IconButton
                              size="small"
                              color="error"
                              aria-label={`Delete manual holding ${row.symbol || row.security_name}`}
                              onClick={() => {
                                setDeleteError(null);
                                setDeleteTarget(row);
                              }}
                            >
                              <DeleteOutlinedIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </ResponsiveTableBox>
        )}
      </CardContent>

      {/* Edit holding / cost-basis review dialog */}
      <Dialog
        open={Boolean(editTarget)}
        onClose={() => !savingEdit && setEditTarget(null)}
        fullWidth
        maxWidth="xs"
      >
        <form onSubmit={handleSaveEdit}>
          <DialogTitle>
            {editTarget?.source === 'manual' ? 'Edit Manual Holding' : 'Cost Basis Review'}
            {editTarget ? (
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                {editTarget.symbol || 'Position'} · {editTarget.account_label}
              </Typography>
            ) : null}
          </DialogTitle>
          <DialogContent dividers>
            <Stack spacing={2} sx={{ pt: 0.5 }}>
              {editError ? <Alert severity="error">{editError}</Alert> : null}

              {editTarget?.source === 'manual' ? (
                <>
                  <Stack direction="row" spacing={1.5}>
                    <TextField
                      label="Symbol"
                      value={editSymbol}
                      onChange={(e) => setEditSymbol(e.target.value.toUpperCase())}
                      fullWidth
                    />
                    <TextField
                      label="Shares"
                      value={editShares}
                      onChange={(e) => setEditShares(e.target.value)}
                      fullWidth
                    />
                  </Stack>
                  <TextField
                    label="Security Name"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    fullWidth
                  />
                  <TextField
                    label={`Market Value (${editTarget.currency})`}
                    value={editMarketValue}
                    onChange={(e) => setEditMarketValue(e.target.value)}
                    fullWidth
                  />
                </>
              ) : null}

              <FormControl fullWidth>
                <InputLabel id="edit-holding-basis-mode">Cost Basis Mode</InputLabel>
                <Select<CostBasisMode>
                  labelId="edit-holding-basis-mode"
                  label="Cost Basis Mode"
                  value={editMode}
                  onChange={(e) => setEditMode(e.target.value)}
                >
                  {COST_BASIS_MODE_OPTIONS.map((opt) => (
                    <MenuItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>

              {editMode === 'manual' ? (
                <TextField
                  label={`Total Cost Basis (${editTarget?.currency || 'USD'})`}
                  value={editManualBasis}
                  onChange={(e) => setEditManualBasis(e.target.value)}
                  fullWidth
                />
              ) : null}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setEditTarget(null)} disabled={savingEdit}>
              Cancel
            </Button>
            <Button type="submit" variant="contained" disabled={savingEdit}>
              {savingEdit ? 'Saving...' : 'Save'}
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* Add Manual Holding dialog */}
      <Dialog
        open={showAddModal}
        onClose={() => !savingAdd && setShowAddModal(false)}
        fullWidth
        maxWidth="sm"
      >
        <form onSubmit={handleSaveAdd}>
          <DialogTitle>Add Manual Holding</DialogTitle>
          <DialogContent dividers>
            <Stack spacing={2} sx={{ pt: 0.5 }}>
              {addError ? <Alert severity="error">{addError}</Alert> : null}

              <FormControl fullWidth required>
                <InputLabel id="add-holding-acct-label">Account</InputLabel>
                <Select<number | ''>
                  labelId="add-holding-acct-label"
                  label="Account"
                  value={addAccountId}
                  onChange={(e) => setAddAccountId(Number(e.target.value))}
                >
                  {accounts.map((item) => (
                    <MenuItem key={item.account.id} value={item.account.id}>
                      {item.account.account_label} ({item.account.institution})
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>

              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                <TextField
                  label="Ticker / Symbol"
                  placeholder="e.g., VTI, AAPL, SPAXX"
                  value={addSymbol}
                  onChange={(e) => setAddSymbol(e.target.value.toUpperCase())}
                  fullWidth
                />
                <FormControl fullWidth>
                  <InputLabel id="add-holding-type-label">Asset Type</InputLabel>
                  <Select
                    labelId="add-holding-type-label"
                    label="Asset Type"
                    value={addAssetType}
                    onChange={(e) => setAddAssetType(e.target.value)}
                  >
                    {ASSET_TYPE_OPTIONS.map((opt) => (
                      <MenuItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
              </Stack>

              <TextField
                label="Security Name"
                placeholder="e.g., Vanguard Total Stock Market ETF"
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                fullWidth
              />

              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                <TextField
                  label="Shares"
                  value={addShares}
                  onChange={(e) => setAddShares(e.target.value)}
                  required
                  fullWidth
                />
                <TextField
                  label="Currency"
                  value={addCurrency}
                  onChange={(e) => setAddCurrency(e.target.value.toUpperCase())}
                  slotProps={{ htmlInput: { maxLength: 3 } }}
                  fullWidth
                />
              </Stack>

              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                <TextField
                  label="Price per Share (Optional)"
                  placeholder="e.g., 285.50"
                  value={addPrice}
                  onChange={(e) => setAddPrice(e.target.value)}
                  fullWidth
                />
                <TextField
                  label="Total Market Value (Optional)"
                  placeholder="e.g., 28550.00"
                  value={addValue}
                  onChange={(e) => setAddValue(e.target.value)}
                  fullWidth
                />
              </Stack>

              <TextField
                label="Total Cost Basis (Optional)"
                placeholder="e.g., 20000.00"
                value={addBasis}
                onChange={(e) => setAddBasis(e.target.value)}
                fullWidth
              />
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setShowAddModal(false)} disabled={savingAdd}>
              Cancel
            </Button>
            <Button type="submit" variant="contained" disabled={savingAdd}>
              {savingAdd ? 'Adding...' : 'Add Holding'}
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      {/* Delete manual holding confirmation dialog */}
      <Dialog
        open={Boolean(deleteTarget)}
        onClose={() => !deleting && setDeleteTarget(null)}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>Delete Manual Holding?</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={1.5}>
            {deleteError ? <Alert severity="error">{deleteError}</Alert> : null}
            <Typography variant="body2">
              Remove{' '}
              <strong>
                {deleteTarget?.symbol || deleteTarget?.security_name || 'this holding'}
              </strong>{' '}
              from {deleteTarget?.account_label}? This cannot be undone.
            </Typography>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleteTarget(null)} disabled={deleting}>
            Cancel
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={handleConfirmDelete}
            disabled={deleting}
          >
            {deleting ? 'Deleting...' : 'Delete'}
          </Button>
        </DialogActions>
      </Dialog>
    </Card>
  );
}
