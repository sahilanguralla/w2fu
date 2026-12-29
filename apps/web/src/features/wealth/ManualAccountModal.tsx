import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import type {
  AccountKind,
  AccountRecord,
  AccountSubtype,
  OwnerRole,
  TaxWrapper,
} from '@w2fu/shared';
import React, { useState } from 'react';
import {
  createManualWealthAccount,
  getErrorMessage,
  isUnauthorizedError,
  type OwnerLabels,
} from '../../api/client';
import { parseDollarsToCents } from '../../shared/formatters';
import {
  ACCOUNT_SUBTYPE_OPTIONS,
  buildDefaultSubtypeForWrapper,
  inferAccountKindForWrapper,
  TAX_WRAPPER_OPTIONS,
  todayIsoDate,
} from './wealth-helpers';

export interface ManualAccountModalProps {
  open: boolean;
  ownerLabels: OwnerLabels;
  onClose: () => void;
  onCreated: (account: AccountRecord) => void | Promise<void>;
  onUnauthorized?: () => void;
}

export default function ManualAccountModal({
  open,
  ownerLabels,
  onClose,
  onCreated,
  onUnauthorized,
}: ManualAccountModalProps) {
  const [institution, setInstitution] = useState('');
  const [accountLabel, setAccountLabel] = useState('');
  const [accountLast4, setAccountLast4] = useState('');
  const [owner, setOwner] = useState<OwnerRole>('joint');
  const [taxWrapper, setTaxWrapper] = useState<TaxWrapper>('real_estate');
  const [accountKind, setAccountKind] = useState<AccountKind>('asset');
  const [accountSubtype, setAccountSubtype] = useState<AccountSubtype>('real_estate');
  const [currency, setCurrency] = useState('USD');
  const [initialBalance, setInitialBalance] = useState('');
  const [balanceDate, setBalanceDate] = useState(() => todayIsoDate());
  const [includeInNetWorth, setIncludeInNetWorth] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resetForm = () => {
    setInstitution('');
    setAccountLabel('');
    setAccountLast4('');
    setOwner('joint');
    setTaxWrapper('real_estate');
    setAccountKind('asset');
    setAccountSubtype('real_estate');
    setCurrency('USD');
    setInitialBalance('');
    setBalanceDate(todayIsoDate());
    setIncludeInNetWorth(true);
    setError(null);
  };

  const handleClose = () => {
    if (submitting) return;
    resetForm();
    onClose();
  };

  const handleWrapperChange = (nextWrapper: TaxWrapper) => {
    setTaxWrapper(nextWrapper);
    setAccountKind(inferAccountKindForWrapper(nextWrapper));
    setAccountSubtype(buildDefaultSubtypeForWrapper(nextWrapper));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedInst = institution.trim();
    const trimmedLabel = accountLabel.trim();
    if (!trimmedInst || !trimmedLabel) {
      setError('Institution and account name are required.');
      return;
    }

    const trimmedLast4 = accountLast4.trim();
    if (trimmedLast4 && !/^\d{1,6}$/.test(trimmedLast4)) {
      setError('Last 4 digits must contain numbers only.');
      return;
    }

    const trimmedCurrency = currency.trim().toUpperCase() || 'USD';
    if (!/^[A-Z]{3}$/.test(trimmedCurrency)) {
      setError('Currency must be a 3-letter ISO code (for example, USD or CAD).');
      return;
    }

    let balanceCents: number | null = null;
    if (initialBalance.trim()) {
      const cleaned = initialBalance.replaceAll('$', '').replaceAll(',', '').trim();
      const parsedNum = Number(cleaned);
      if (!Number.isFinite(parsedNum)) {
        setError('Enter a valid numeric initial balance.');
        return;
      }
      const rawCents = parseDollarsToCents(cleaned);
      balanceCents = accountKind === 'liability' && rawCents > 0 ? -rawCents : rawCents;
    }

    setSubmitting(true);
    try {
      const result = await createManualWealthAccount({
        institution: trimmedInst,
        account_label: trimmedLabel,
        account_last4: trimmedLast4,
        owner,
        tax_wrapper: taxWrapper,
        account_kind: accountKind,
        account_subtype: accountSubtype,
        currency: trimmedCurrency,
        include_in_net_worth: includeInNetWorth,
        balance_source_priority: 'manual_only',
        holdings_source_priority: 'manual_only',
        transactions_source_priority: 'manual_only',
        initial_balance_cents: balanceCents,
        balance_date: balanceDate || todayIsoDate(),
      });
      resetForm();
      await onCreated(result.account);
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to create manual account.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onClose={handleClose} fullWidth maxWidth="sm">
      <form onSubmit={handleSubmit}>
        <DialogTitle>Add Manual Asset / Liability</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2} sx={{ pt: 0.5 }}>
            {error ? <Alert severity="error">{error}</Alert> : null}

            <TextField
              label="Institution / Description"
              placeholder="e.g., Zillow Estimate, Chase Mortgage, TreasuryDirect"
              value={institution}
              onChange={(e) => setInstitution(e.target.value)}
              required
              fullWidth
            />
            <TextField
              label="Account Name"
              placeholder="e.g., Primary Home, Home Mortgage"
              value={accountLabel}
              onChange={(e) => setAccountLabel(e.target.value)}
              required
              fullWidth
            />

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <FormControl fullWidth>
                <InputLabel id="manual-acct-owner-label">Owner</InputLabel>
                <Select<OwnerRole>
                  labelId="manual-acct-owner-label"
                  label="Owner"
                  value={owner}
                  onChange={(e) => setOwner(e.target.value)}
                >
                  <MenuItem value="user">{ownerLabels.user}</MenuItem>
                  <MenuItem value="spouse">{ownerLabels.spouse}</MenuItem>
                  <MenuItem value="joint">{ownerLabels.joint}</MenuItem>
                </Select>
              </FormControl>

              <FormControl fullWidth>
                <InputLabel id="manual-acct-wrapper-label">Tax Wrapper</InputLabel>
                <Select<TaxWrapper>
                  labelId="manual-acct-wrapper-label"
                  label="Tax Wrapper"
                  value={taxWrapper}
                  onChange={(e) => handleWrapperChange(e.target.value)}
                >
                  {TAX_WRAPPER_OPTIONS.map((opt) => (
                    <MenuItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Stack>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <FormControl fullWidth>
                <InputLabel id="manual-acct-kind-label">Account Kind</InputLabel>
                <Select<AccountKind>
                  labelId="manual-acct-kind-label"
                  label="Account Kind"
                  value={accountKind}
                  onChange={(e) => setAccountKind(e.target.value)}
                >
                  <MenuItem value="asset">Asset</MenuItem>
                  <MenuItem value="liability">Liability</MenuItem>
                </Select>
              </FormControl>

              <FormControl fullWidth>
                <InputLabel id="manual-acct-subtype-label">Subtype</InputLabel>
                <Select<AccountSubtype>
                  labelId="manual-acct-subtype-label"
                  label="Subtype"
                  value={accountSubtype}
                  onChange={(e) => setAccountSubtype(e.target.value)}
                >
                  {ACCOUNT_SUBTYPE_OPTIONS.map((opt) => (
                    <MenuItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Stack>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField
                label="Last 4 Digits (Optional)"
                value={accountLast4}
                onChange={(e) => setAccountLast4(e.target.value)}
                slotProps={{ htmlInput: { maxLength: 6 } }}
                fullWidth
              />
              <TextField
                label="Currency"
                value={currency}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                slotProps={{ htmlInput: { maxLength: 3 } }}
                fullWidth
              />
            </Stack>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField
                label="Initial Balance"
                placeholder={
                  accountKind === 'liability' ? 'e.g., 450000 or -450000' : 'e.g., 850000'
                }
                value={initialBalance}
                onChange={(e) => setInitialBalance(e.target.value)}
                helperText={
                  accountKind === 'liability'
                    ? 'Liabilities are stored as negative balances.'
                    : 'Optional starting valuation in dollars.'
                }
                fullWidth
              />
              <TextField
                label="Balance Date"
                type="date"
                value={balanceDate}
                onChange={(e) => setBalanceDate(e.target.value)}
                slotProps={{ inputLabel: { shrink: true } }}
                fullWidth
              />
            </Stack>

            <FormControlLabel
              control={
                <Checkbox
                  checked={includeInNetWorth}
                  onChange={(e) => setIncludeInNetWorth(e.target.checked)}
                />
              }
              label="Include in Net Worth totals"
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={handleClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" variant="contained" disabled={submitting}>
            {submitting ? 'Creating...' : 'Create Account'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
