import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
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
import Typography from '@mui/material/Typography';
import type {
  AccountKind,
  AccountRecord,
  AccountSubtype,
  OwnerRole,
  RsuBalanceMode,
  TaxWrapper,
} from '@w2fu/shared';
import React, { useState } from 'react';
import {
  createAccount,
  getErrorMessage,
  isUnauthorizedError,
  type OwnerLabels,
} from '../../api/client';
import { parseDollarsToCents } from '../../shared/formatters';
import {
  ACCOUNT_SUBTYPE_OPTIONS,
  buildDefaultSubtypeForWrapper,
  inferAccountKindForWrapper,
  isEquityPlanLikeAccount,
  RSU_BALANCE_MODE_OPTIONS,
  TAX_WRAPPER_OPTIONS,
  todayIsoDate,
} from '../wealth/wealth-helpers';

export interface AddAccountModalProps {
  open: boolean;
  ownerLabels: OwnerLabels;
  defaultTaxWrapper?: TaxWrapper;
  onClose: () => void;
  onCreated: (account: AccountRecord) => void | Promise<void>;
  onUnauthorized?: () => void;
}

export default function AddAccountModal({
  open,
  ownerLabels,
  defaultTaxWrapper = 'taxable',
  onClose,
  onCreated,
  onUnauthorized,
}: AddAccountModalProps) {
  const [institution, setInstitution] = useState('');
  const [accountLabel, setAccountLabel] = useState('');
  const [accountLast4, setAccountLast4] = useState('');
  const [owner, setOwner] = useState<OwnerRole>('joint');
  const [taxWrapper, setTaxWrapper] = useState<TaxWrapper>(defaultTaxWrapper);
  const [accountKind, setAccountKind] = useState<AccountKind>(() =>
    inferAccountKindForWrapper(defaultTaxWrapper),
  );
  const [accountSubtype, setAccountSubtype] = useState<AccountSubtype>(() =>
    buildDefaultSubtypeForWrapper(defaultTaxWrapper),
  );
  const [rsuBalanceMode, setRsuBalanceMode] = useState<RsuBalanceMode>('full_balance');
  const [currency, setCurrency] = useState('USD');
  const [initialBalance, setInitialBalance] = useState('');
  const [balanceDate, setBalanceDate] = useState(() => todayIsoDate());
  const [includeInNetWorth, setIncludeInNetWorth] = useState(true);
  const [planNumber, setPlanNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resetForm = () => {
    setInstitution('');
    setAccountLabel('');
    setAccountLast4('');
    setOwner('joint');
    setTaxWrapper(defaultTaxWrapper);
    setAccountKind(inferAccountKindForWrapper(defaultTaxWrapper));
    setAccountSubtype(buildDefaultSubtypeForWrapper(defaultTaxWrapper));
    setRsuBalanceMode('full_balance');
    setCurrency('USD');
    setInitialBalance('');
    setBalanceDate(todayIsoDate());
    setIncludeInNetWorth(true);
    setPlanNumber('');
    setNotes('');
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
    setRsuBalanceMode('full_balance');
  };

  const handleSubtypeChange = (nextSubtype: AccountSubtype) => {
    setAccountSubtype(nextSubtype);
    if (nextSubtype === 'rsu_vesting') {
      setRsuBalanceMode('exclude_unvested');
      setIncludeInNetWorth(false);
    } else if (nextSubtype === 'equity_plan') {
      setRsuBalanceMode('available_only');
    } else {
      setRsuBalanceMode('full_balance');
    }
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
        setError('Enter a valid numeric starting balance.');
        return;
      }
      const rawCents = parseDollarsToCents(cleaned);
      balanceCents = accountKind === 'liability' && rawCents > 0 ? -rawCents : rawCents;
    }

    setSubmitting(true);
    try {
      const trimmedNotes = notes.trim();
      const result = await createAccount({
        institution: trimmedInst,
        account_label: trimmedLabel,
        account_last4: trimmedLast4,
        owner,
        tax_wrapper: taxWrapper,
        plan_number: planNumber.trim(),
        assumptions_json: trimmedNotes ? { notes: trimmedNotes } : {},
        source_kind: 'manual',
        account_kind: accountKind,
        account_subtype: accountSubtype,
        rsu_balance_mode: rsuBalanceMode,
        currency: trimmedCurrency,
        include_in_net_worth: includeInNetWorth,
        initial_balance_cents: balanceCents,
        balance_date: balanceCents !== null ? balanceDate || todayIsoDate() : null,
      });
      resetForm();
      await onCreated(result.account);
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to create account.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      fullWidth
      maxWidth="sm"
      data-testid="add-account-modal"
    >
      <form onSubmit={handleSubmit}>
        <DialogTitle>Add Account</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2} sx={{ pt: 0.5 }}>
            {error ? <Alert severity="error">{error}</Alert> : null}

            <TextField
              id="add-acct-institution"
              label="Institution / Description"
              placeholder="e.g., Fidelity, Chase Mortgage, Zillow Estimate"
              value={institution}
              onChange={(e) => setInstitution(e.target.value)}
              required
              fullWidth
            />
            <TextField
              id="add-acct-label"
              label="Account Name"
              placeholder="e.g., Individual Brokerage, Primary Home"
              value={accountLabel}
              onChange={(e) => setAccountLabel(e.target.value)}
              required
              fullWidth
            />

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <FormControl fullWidth>
                <InputLabel id="add-acct-owner-label">Owner</InputLabel>
                <Select<OwnerRole>
                  labelId="add-acct-owner-label"
                  id="add-acct-owner"
                  label="Owner"
                  value={owner}
                  onChange={(e) => setOwner(e.target.value)}
                >
                  <MenuItem value="user">{ownerLabels.user || 'Primary'}</MenuItem>
                  <MenuItem value="spouse">{ownerLabels.spouse || 'Spouse'}</MenuItem>
                  <MenuItem value="joint">{ownerLabels.joint || 'Joint'}</MenuItem>
                </Select>
              </FormControl>

              <FormControl fullWidth>
                <InputLabel id="add-acct-wrapper-label">Tax Wrapper</InputLabel>
                <Select<TaxWrapper>
                  labelId="add-acct-wrapper-label"
                  id="add-acct-wrapper"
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
                <InputLabel id="add-acct-kind-label">Account Kind</InputLabel>
                <Select<AccountKind>
                  labelId="add-acct-kind-label"
                  id="add-acct-kind"
                  label="Account Kind"
                  value={accountKind}
                  onChange={(e) => setAccountKind(e.target.value)}
                >
                  <MenuItem value="asset">Asset</MenuItem>
                  <MenuItem value="liability">Liability</MenuItem>
                </Select>
              </FormControl>

              <FormControl fullWidth>
                <InputLabel id="add-acct-subtype-label">Subtype</InputLabel>
                <Select<AccountSubtype>
                  labelId="add-acct-subtype-label"
                  id="add-acct-subtype"
                  label="Subtype"
                  value={accountSubtype}
                  onChange={(e) => handleSubtypeChange(e.target.value)}
                >
                  {ACCOUNT_SUBTYPE_OPTIONS.map((opt) => (
                    <MenuItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Stack>

            {isEquityPlanLikeAccount({
              institution,
              account_subtype: accountSubtype,
            }) ? (
              <FormControl fullWidth>
                <InputLabel id="manual-acct-rsu-mode-label">RSU Balance Mode</InputLabel>
                <Select<RsuBalanceMode>
                  labelId="manual-acct-rsu-mode-label"
                  label="RSU Balance Mode"
                  value={rsuBalanceMode}
                  onChange={(e) => {
                    const next = e.target.value;
                    setRsuBalanceMode(next);
                    if (next === 'exclude_unvested') {
                      setIncludeInNetWorth(false);
                    }
                  }}
                >
                  {RSU_BALANCE_MODE_OPTIONS.map((opt) => (
                    <MenuItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            ) : null}

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField
                id="add-acct-last4"
                label="Last 4 Digits (Optional)"
                value={accountLast4}
                onChange={(e) => setAccountLast4(e.target.value)}
                slotProps={{ htmlInput: { maxLength: 6 } }}
                fullWidth
              />
              <TextField
                id="add-acct-currency"
                label="Currency"
                value={currency}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                slotProps={{ htmlInput: { maxLength: 3 } }}
                fullWidth
              />
            </Stack>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField
                id="add-acct-balance"
                label="Starting Balance (Optional)"
                placeholder={
                  accountKind === 'liability' ? 'e.g., 450000 or -450000' : 'e.g., 850000'
                }
                value={initialBalance}
                onChange={(e) => setInitialBalance(e.target.value)}
                helperText={
                  accountKind === 'liability'
                    ? 'Liabilities are stored as negative balances. Leave blank if syncing later.'
                    : 'Leave blank if you plan to link a SimpleFIN or SnapTrade feed later.'
                }
                fullWidth
              />
              <TextField
                id="add-acct-balance-date"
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

            <Accordion variant="outlined" disableGutters>
              <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  Plan # &amp; Notes (Optional)
                </Typography>
              </AccordionSummary>
              <AccordionDetails>
                <Stack spacing={2}>
                  <TextField
                    id="add-acct-plan"
                    label="Plan Number"
                    placeholder="e.g., PLAN-001"
                    value={planNumber}
                    onChange={(e) => setPlanNumber(e.target.value)}
                    slotProps={{ htmlInput: { maxLength: 24 } }}
                    fullWidth
                  />
                  <TextField
                    id="add-acct-notes"
                    label="Notes"
                    placeholder="Optional tax treatment or valuation notes"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    multiline
                    minRows={2}
                    fullWidth
                  />
                </Stack>
              </AccordionDetails>
            </Accordion>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button type="button" onClick={handleClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="contained"
            disabled={submitting}
            data-testid="add-account-submit-btn"
          >
            {submitting ? 'Creating...' : 'Create Account'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
