import UploadFileIcon from '@mui/icons-material/UploadFile';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { AccountRecord } from '@w2fu/shared';
import React, { useMemo, useRef, useState } from 'react';
import {
  getErrorMessage,
  importWealthAccountHistory,
  isUnauthorizedError,
  recordWealthAccountBalance,
} from '../../api/client';
import { formatDollarsInput, parseDollarsToCents } from '../../shared/formatters';
import { formatNativeOrUsd, parseBalanceHistoryCsv, todayIsoDate } from './wealth-helpers';

export type AccountModalTab = 'balance' | 'history';

export interface AccountBalanceHistoryModalProps {
  open: boolean;
  initialTab: AccountModalTab;
  account: AccountRecord | null;
  currentBalanceCents: number;
  onClose: () => void;
  onSaved: (message: string) => void | Promise<void>;
  onUnauthorized?: () => void;
}

export default function AccountBalanceHistoryModal({
  open,
  initialTab,
  account,
  currentBalanceCents,
  onClose,
  onSaved,
  onUnauthorized,
}: AccountBalanceHistoryModalProps) {
  const [activeTab, setActiveTab] = useState<AccountModalTab>(initialTab);
  const [prevOpenKey, setPrevOpenKey] = useState('');
  const [balanceInput, setBalanceInput] = useState('');
  const [snapshotDate, setSnapshotDate] = useState(() => todayIsoDate());
  const [csvText, setCsvText] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const openKey = open && account ? `${account.id}:${initialTab}` : '';
  if (openKey !== prevOpenKey) {
    setPrevOpenKey(openKey);
    if (open && account) {
      setActiveTab(initialTab);
      setBalanceInput(formatDollarsInput(currentBalanceCents));
      setSnapshotDate(todayIsoDate());
      setCsvText('');
      setError(null);
    }
  }

  const isLiability = account ? (account.account_kind ?? 'asset') === 'liability' : false;
  const csvPreview = useMemo(
    () => parseBalanceHistoryCsv(csvText, { isLiability }),
    [csvText, isLiability],
  );

  if (!account) {
    return null;
  }

  const currency = (account.currency || 'USD').toUpperCase();

  const handleClose = () => {
    if (submitting) return;
    setError(null);
    onClose();
  };

  const handleCsvFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError('CSV file must be 2 MB or smaller.');
      return;
    }
    try {
      const content = await file.text();
      setError(null);
      setCsvText(content);
    } catch {
      setError('Could not read the selected CSV file.');
    }
  };

  const handleSaveBalance = async () => {
    setError(null);
    const cleaned = balanceInput.replaceAll('$', '').replaceAll(',', '').trim();
    const numeric = Number(cleaned);
    if (!cleaned || !Number.isFinite(numeric)) {
      setError('Enter a valid balance amount.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshotDate)) {
      setError('Select a valid snapshot date (YYYY-MM-DD).');
      return;
    }

    const rawCents = parseDollarsToCents(cleaned);
    const balanceCents = isLiability && rawCents > 0 ? -rawCents : rawCents;

    setSubmitting(true);
    try {
      await recordWealthAccountBalance(account.id, {
        balance_cents: balanceCents,
        snapshot_date: snapshotDate,
      });
      await onSaved(`Updated balance for "${account.account_label}" as of ${snapshotDate}.`);
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to update balance.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleImportHistory = async () => {
    setError(null);
    if (csvPreview.points.length === 0) {
      setError('Paste or upload at least one valid "YYYY-MM-DD,amount" row.');
      return;
    }
    if (csvPreview.errors.length > 0) {
      setError(`Fix CSV errors before importing: ${csvPreview.errors[0]}`);
      return;
    }
    setSubmitting(true);
    try {
      const res = await importWealthAccountHistory(account.id, {
        points: csvPreview.points,
      });
      await onSaved(
        `Imported ${res.imported_count} historical balance point(s) for "${account.account_label}".`,
      );
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to import balance history.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (activeTab === 'balance') {
      void handleSaveBalance();
    } else {
      void handleImportHistory();
    }
  };

  return (
    <Dialog open={open} onClose={handleClose} fullWidth maxWidth="sm">
      <form onSubmit={handleSubmit}>
        <DialogTitle>
          {account.account_label}
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            {account.institution}
            {account.account_last4 ? ` · ••••${account.account_last4}` : ''} · {currency}
          </Typography>
        </DialogTitle>
        <Box sx={{ borderBottom: 1, borderColor: 'divider', px: 2 }}>
          <Tabs
            value={activeTab}
            onChange={(_e, next: AccountModalTab) => {
              setError(null);
              setActiveTab(next);
            }}
            variant="scrollable"
            scrollButtons="auto"
            aria-label="Account wealth actions"
          >
            <Tab value="balance" label="Update Balance" />
            <Tab value="history" label="Import History" />
          </Tabs>
        </Box>
        <DialogContent dividers>
          <Stack spacing={2} sx={{ pt: 0.5 }}>
            {error ? <Alert severity="error">{error}</Alert> : null}

            {activeTab === 'balance' ? (
              <>
                <TextField
                  label={`Balance Valuation (${currency})`}
                  value={balanceInput}
                  onChange={(e) => setBalanceInput(e.target.value)}
                  helperText={
                    (account.account_kind ?? 'asset') === 'liability'
                      ? 'Positive amounts entered for liabilities are stored as negative debt balances.'
                      : 'Writes a manual daily valuation snapshot for the selected date.'
                  }
                  fullWidth
                />
                <TextField
                  label="Snapshot Date"
                  type="date"
                  value={snapshotDate}
                  onChange={(e) => setSnapshotDate(e.target.value)}
                  slotProps={{ inputLabel: { shrink: true } }}
                  fullWidth
                />
              </>
            ) : (
              <>
                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  spacing={1}
                  sx={{ justifyContent: 'space-between', alignItems: { sm: 'center' } }}
                >
                  <Typography variant="body2" color="text.secondary">
                    Paste rows as{' '}
                    <Box component="span" className="mono-value">
                      YYYY-MM-DD,amount
                    </Box>{' '}
                    (up to 1,500 points).
                  </Typography>
                  <Box>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".csv,text/csv,text/plain"
                      hidden
                      aria-label="Upload CSV balance history"
                      onChange={handleCsvFile}
                    />
                    <Button
                      type="button"
                      variant="outlined"
                      size="small"
                      startIcon={<UploadFileIcon />}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      Upload CSV
                    </Button>
                  </Box>
                </Stack>
                <TextField
                  label="CSV Balance History"
                  placeholder={
                    isLiability
                      ? 'date,balance\n2026-01-01,450000\n2026-06-01,445000\n2026-12-01,440000'
                      : 'date,balance\n2026-01-01,850000\n2026-06-01,865000\n2026-12-01,872500'
                  }
                  value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  helperText={
                    isLiability
                      ? 'Positive amounts entered for liabilities are automatically normalized to negative debt balances before import.'
                      : undefined
                  }
                  multiline
                  minRows={6}
                  fullWidth
                  slotProps={{ htmlInput: { className: 'mono-value' } }}
                />
                {csvText.trim() ? (
                  <Alert severity={csvPreview.errors.length > 0 ? 'warning' : 'info'}>
                    {csvPreview.points.length > 0 ? (
                      <Typography variant="caption" sx={{ display: 'block' }}>
                        Parsed {csvPreview.points.length} valid point(s):{' '}
                        {csvPreview.points[0]!.date} (
                        {formatNativeOrUsd(csvPreview.points[0]!.balance_cents, currency)}) →{' '}
                        {csvPreview.points[csvPreview.points.length - 1]!.date} (
                        {formatNativeOrUsd(
                          csvPreview.points[csvPreview.points.length - 1]!.balance_cents,
                          currency,
                        )}
                        )
                      </Typography>
                    ) : (
                      <Typography variant="caption" sx={{ display: 'block' }}>
                        No valid rows parsed yet.
                      </Typography>
                    )}
                    {csvPreview.errors.slice(0, 3).map((errLine) => (
                      <Typography
                        key={errLine}
                        variant="caption"
                        color="error"
                        sx={{ display: 'block' }}
                      >
                        {errLine}
                      </Typography>
                    ))}
                    {csvPreview.errors.length > 3 ? (
                      <Typography variant="caption" color="error" sx={{ display: 'block' }}>
                        ...and {csvPreview.errors.length - 3} more error(s).
                      </Typography>
                    ) : null}
                  </Alert>
                ) : null}
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button type="button" onClick={handleClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" variant="contained" disabled={submitting}>
            {submitting ? 'Saving...' : activeTab === 'balance' ? 'Save Balance' : 'Import History'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
