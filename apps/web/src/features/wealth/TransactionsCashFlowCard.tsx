import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import SearchIcon from '@mui/icons-material/Search';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type {
  WealthPeriod,
  WealthTransactionItem,
  WealthTransactionsResponse,
  WealthTxType,
} from '@w2fu/shared';
import React, { useState } from 'react';
import { getErrorMessage, isUnauthorizedError, updateWealthTransaction } from '../../api/client';
import { KpiCard, ResponsiveTableBox } from '../../shared/components/UiPrimitives';
import { formatNativeOrUsd } from './wealth-helpers';

export interface TransactionsCashFlowCardProps {
  data: WealthTransactionsResponse | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  period: WealthPeriod;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  includeTradesAndTransfers: boolean;
  onToggleTradesAndTransfers: (checked: boolean) => void;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  showAccountColumn: boolean;
  currency?: string;
  onTransactionUpdated: () => void | Promise<void>;
  onUnauthorized?: () => void;
}

const TX_TYPE_OPTIONS: { value: WealthTxType; label: string }[] = [
  { value: 'income', label: 'Income' },
  { value: 'expense', label: 'Expense' },
  { value: 'dividend', label: 'Dividend' },
  { value: 'interest', label: 'Interest' },
  { value: 'trade', label: 'Trade' },
  { value: 'tax', label: 'Tax' },
  { value: 'transfer', label: 'Transfer' },
  { value: 'other', label: 'Other' },
];

export default function TransactionsCashFlowCard({
  data,
  loading,
  error,
  onRetry,
  period,
  searchQuery,
  onSearchChange,
  includeTradesAndTransfers,
  onToggleTradesAndTransfers,
  page,
  pageSize,
  onPageChange,
  showAccountColumn,
  currency = 'USD',
  onTransactionUpdated,
  onUnauthorized,
}: TransactionsCashFlowCardProps) {
  const [mutatingId, setMutatingId] = useState<number | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);

  const [editTx, setEditTx] = useState<WealthTransactionItem | null>(null);
  const [editTag, setEditTag] = useState('');
  const [editType, setEditType] = useState<WealthTxType>('other');
  const [editIsTransfer, setEditIsTransfer] = useState(false);
  const [editIgnoreAddonDuplicate, setEditIgnoreAddonDuplicate] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const openEditDialog = (tx: WealthTransactionItem) => {
    setEditTx(tx);
    setEditTag(tx.tag || '');
    setEditType(tx.tx_type);
    setEditIsTransfer(tx.is_transfer);
    setEditIgnoreAddonDuplicate(tx.duplicate_of_tx_id != null);
    setEditError(null);
  };

  const handleToggleTransfer = async (tx: WealthTransactionItem) => {
    setMutatingId(tx.id);
    setRowError(null);
    try {
      await updateWealthTransaction(tx.id, { is_transfer: !tx.is_transfer });
      await onTransactionUpdated();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setRowError(getErrorMessage(err, 'Failed to update transfer flag.'));
    } finally {
      setMutatingId(null);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTx) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      await updateWealthTransaction(editTx.id, {
        tag: editTag.trim(),
        tx_type: editType,
        is_transfer: editIsTransfer,
        ...(editTx.duplicate_of_tx_id != null || editTx.addon_dedup_overridden
          ? { ignore_addon_duplicate: editIgnoreAddonDuplicate }
          : {}),
      });
      setEditTx(null);
      await onTransactionUpdated();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setEditError(getErrorMessage(err, 'Failed to save transaction update.'));
    } finally {
      setSavingEdit(false);
    }
  };

  const rows = data?.transactions ?? [];
  const totalCount = data?.total_count ?? 0;
  const startIdx = totalCount === 0 ? 0 : page * pageSize + 1;
  const endIdx = Math.min(totalCount, page * pageSize + rows.length);
  const hasPrev = page > 0;
  const hasNext = (page + 1) * pageSize < totalCount;

  return (
    <Card data-testid="wealth-transactions-card" sx={{ minWidth: 0 }}>
      <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
        <Stack spacing={2}>
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              Transactions &amp; Cash Flow ({period})
            </Typography>
            <Typography variant="caption" color="text.secondary">
              Inflows, outflows, and net cash flow exclude transfers and investment trades.
            </Typography>
          </Box>

          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: {
                xs: 'minmax(0, 1fr)',
                sm: 'repeat(3, minmax(0, 1fr))',
              },
              gap: 1.5,
            }}
          >
            <KpiCard
              label={`Inflows (${period})`}
              value={formatNativeOrUsd(data?.inflows_cents ?? 0, currency)}
              valueColor="success"
            />
            <KpiCard
              label={`Outflows (${period})`}
              value={formatNativeOrUsd(data?.outflows_cents ?? 0, currency)}
              valueColor="error"
            />
            <KpiCard
              label={`Net Cash Flow (${period})`}
              value={formatNativeOrUsd(data?.net_cash_flow_cents ?? 0, currency, {
                showSign: true,
              })}
              valueColor={
                (data?.net_cash_flow_cents ?? 0) > 0
                  ? 'success'
                  : (data?.net_cash_flow_cents ?? 0) < 0
                    ? 'error'
                    : 'default'
              }
              highlight
            />
          </Box>

          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1.5}
            sx={{ justifyContent: 'space-between', alignItems: { sm: 'center' } }}
          >
            <TextField
              placeholder="Search payee, description, or tag..."
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              aria-label="Search transactions"
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <SearchIcon fontSize="small" color="action" />
                    </InputAdornment>
                  ),
                },
              }}
              sx={{ minWidth: { sm: 280 }, maxWidth: { sm: 400 } }}
            />
            <FormControlLabel
              control={
                <Switch
                  checked={includeTradesAndTransfers}
                  onChange={(e) => onToggleTradesAndTransfers(e.target.checked)}
                />
              }
              label="Show Excluded, Trades & Transfers"
            />
          </Stack>

          {error ? (
            <Alert
              severity="error"
              action={
                <Button color="inherit" size="small" onClick={onRetry}>
                  Retry
                </Button>
              }
            >
              {error}
            </Alert>
          ) : null}

          {rowError ? (
            <Alert severity="error" onClose={() => setRowError(null)}>
              {rowError}
            </Alert>
          ) : null}

          {loading && !data ? (
            <Stack sx={{ alignItems: 'center', py: 3 }}>
              <CircularProgress size={24} />
            </Stack>
          ) : rows.length === 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ py: 2, textAlign: 'center' }}>
              No transactions found for this timeframe and filter.
            </Typography>
          ) : (
            <ResponsiveTableBox>
              <Table size="small" aria-label="Transactions ledger table">
                <TableHead>
                  <TableRow>
                    <TableCell>Date</TableCell>
                    <TableCell>Payee / Description</TableCell>
                    {showAccountColumn ? <TableCell>Account</TableCell> : null}
                    <TableCell align="right">Amount</TableCell>
                    <TableCell align="center">Transfer</TableCell>
                    <TableCell align="right">Edit</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {rows.map((tx) => {
                    const isPositive = tx.amount_cents > 0;
                    const isNegative = tx.amount_cents < 0;
                    return (
                      <TableRow key={tx.id} hover>
                        <TableCell sx={{ whiteSpace: 'nowrap' }} className="mono-value">
                          {tx.posted_date}
                        </TableCell>
                        <TableCell sx={{ minWidth: 200 }}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {tx.payee || tx.description || 'Transaction'}
                          </Typography>
                          {tx.payee && tx.description && tx.description !== tx.payee ? (
                            <Typography
                              variant="caption"
                              color="text.secondary"
                              sx={{ display: 'block' }}
                            >
                              {tx.description}
                            </Typography>
                          ) : null}
                          <Stack
                            direction="row"
                            spacing={0.5}
                            useFlexGap
                            sx={{ mt: 0.5, flexWrap: 'wrap' }}
                          >
                            <Chip
                              label={tx.tx_type}
                              variant="outlined"
                              sx={{ height: 18, fontSize: '0.68rem' }}
                            />
                            {tx.tag ? (
                              <Chip
                                label={tx.tag}
                                color="primary"
                                variant="outlined"
                                sx={{ height: 18, fontSize: '0.68rem' }}
                              />
                            ) : null}
                            {tx.is_pending ? (
                              <Chip
                                label="Pending"
                                color="warning"
                                variant="outlined"
                                sx={{ height: 18, fontSize: '0.68rem' }}
                              />
                            ) : null}
                            {tx.is_transfer ? (
                              <Chip
                                label="Excluded"
                                color="default"
                                variant="outlined"
                                sx={{ height: 18, fontSize: '0.68rem' }}
                              />
                            ) : null}
                            {tx.duplicate_of_tx_id != null ? (
                              <Tooltip
                                title={`Matched on ${tx.duplicate_of_account_label || 'add-on card'} — ignored from cash flow and spends`}
                              >
                                <Chip
                                  label="Add-on duplicate"
                                  color="default"
                                  variant="outlined"
                                  sx={{ height: 18, fontSize: '0.68rem' }}
                                />
                              </Tooltip>
                            ) : null}
                          </Stack>
                        </TableCell>
                        {showAccountColumn ? (
                          <TableCell sx={{ whiteSpace: 'nowrap' }}>{tx.account_label}</TableCell>
                        ) : null}
                        <TableCell
                          align="right"
                          className="mono-value"
                          sx={{
                            whiteSpace: 'nowrap',
                            fontWeight: 700,
                            color:
                              tx.is_transfer || tx.duplicate_of_tx_id != null
                                ? 'text.secondary'
                                : isPositive
                                  ? 'success.main'
                                  : isNegative
                                    ? 'text.primary'
                                    : 'text.secondary',
                          }}
                        >
                          {formatNativeOrUsd(tx.amount_cents, tx.currency, {
                            showSign: isPositive,
                          })}
                        </TableCell>
                        <TableCell align="center">
                          <Tooltip
                            title={
                              tx.is_transfer
                                ? 'Marked as transfer (excluded from cash flow)'
                                : 'Mark as transfer'
                            }
                          >
                            <span>
                              <Switch
                                size="small"
                                checked={tx.is_transfer}
                                disabled={mutatingId === tx.id}
                                onChange={() => {
                                  void handleToggleTransfer(tx);
                                }}
                                slotProps={{
                                  input: {
                                    'aria-label': `Toggle transfer status for ${tx.payee || tx.description || tx.id}`,
                                  },
                                }}
                              />
                            </span>
                          </Tooltip>
                        </TableCell>
                        <TableCell align="right">
                          <IconButton
                            size="small"
                            aria-label={`Edit tag for ${tx.payee || tx.description || tx.id}`}
                            onClick={() => openEditDialog(tx)}
                          >
                            <EditOutlinedIcon fontSize="small" />
                          </IconButton>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </ResponsiveTableBox>
          )}

          {totalCount > 0 ? (
            <Stack
              direction="row"
              spacing={1.5}
              sx={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}
            >
              <Typography variant="caption" color="text.secondary">
                Showing {startIdx}–{endIdx} of {totalCount}
              </Typography>
              <Stack direction="row" spacing={1}>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={!hasPrev}
                  onClick={() => onPageChange(page - 1)}
                >
                  Previous
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={!hasNext}
                  onClick={() => onPageChange(page + 1)}
                >
                  Next
                </Button>
              </Stack>
            </Stack>
          ) : null}
        </Stack>
      </CardContent>

      <Dialog
        open={Boolean(editTx)}
        onClose={() => !savingEdit && setEditTx(null)}
        fullWidth
        maxWidth="xs"
      >
        <form onSubmit={handleSaveEdit}>
          <DialogTitle>
            Edit Transaction
            {editTx ? (
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                {editTx.posted_date} · {editTx.payee || editTx.description}
              </Typography>
            ) : null}
          </DialogTitle>
          <DialogContent dividers>
            <Stack spacing={2} sx={{ pt: 0.5 }}>
              {editError ? <Alert severity="error">{editError}</Alert> : null}
              <TextField
                label="Tag"
                placeholder="e.g., Salary, Rent, Tax Payment"
                value={editTag}
                onChange={(e) => setEditTag(e.target.value)}
                fullWidth
              />
              <FormControl fullWidth>
                <InputLabel id="tx-edit-type-label">Type</InputLabel>
                <Select<WealthTxType>
                  labelId="tx-edit-type-label"
                  label="Type"
                  value={editType}
                  onChange={(e) => setEditType(e.target.value)}
                >
                  {TX_TYPE_OPTIONS.map((opt) => (
                    <MenuItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
              <FormControlLabel
                control={
                  <Checkbox
                    checked={editIsTransfer}
                    onChange={(e) => setEditIsTransfer(e.target.checked)}
                  />
                }
                label="Exclude from cash flow (internal transfer)"
              />
              {editTx && (editTx.duplicate_of_tx_id != null || editTx.addon_dedup_overridden) ? (
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={editIgnoreAddonDuplicate}
                      onChange={(e) => setEditIgnoreAddonDuplicate(e.target.checked)}
                    />
                  }
                  label="Ignore as add-on card duplicate"
                />
              ) : null}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setEditTx(null)} disabled={savingEdit}>
              Cancel
            </Button>
            <Button type="submit" variant="contained" disabled={savingEdit}>
              {savingEdit ? 'Saving...' : 'Save'}
            </Button>
          </DialogActions>
        </form>
      </Dialog>
    </Card>
  );
}
